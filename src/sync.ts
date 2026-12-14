import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { RuntimeConfig } from './config.js';
import { checkCancelled, publicError, RemoteError, SyncError } from './errors.js';
import { serializeMutation } from './mutations.js';
import { PathPolicy } from './path-policy.js';
import { CredentialStore, readPrivateJson, validateProfileName, withPrivateLock, writePrivateJson } from './profile-store.js';
import { connectRemote, type RemoteConnector } from './remote/factory.js';
import { validateRemotePath } from './remote/paths.js';
import type { KeyProtector } from './secure-store.js';
import type { Credential, ProjectDefinition, RemoteDefinition, RemoteFileSystem, RemoteLimits, RemoteWrite } from './remote/types.js';
import { LocalWorkspace, privateKeyContent, ProjectFilter, sha256, type FileSnapshot, type Snapshot } from './workspace.js';

type Direction = 'push' | 'pull';
type FileStatus = 'synced' | 'local_only' | 'remote_only' | 'local_modified' | 'remote_modified' | 'local_deleted' | 'remote_deleted' | 'conflict' | 'private_key';
type Json = Record<string, unknown>;
interface Comparison {
  readonly path: string;
  readonly status: FileStatus;
  readonly local?: FileSnapshot;
  readonly remote?: FileSnapshot;
}
interface State {
  readonly files: Map<string, string>;
  readonly fingerprint: string;
  readonly reset: boolean;
}
interface Context {
  readonly name: string;
  readonly project: ProjectDefinition;
  readonly definition: RemoteDefinition;
  readonly local: LocalWorkspace;
  readonly limits: RemoteLimits;
  readonly stateDirectory: string;
  /** Private lock shared by every project that writes the same remote destination. */
  readonly destinationLock: string;
  readonly binding: string;
}
interface Inspected {
  readonly filter: ProjectFilter;
  readonly local: Snapshot;
  readonly remote: Snapshot;
  readonly state: State;
  readonly comparisons: Comparison[];
}
interface Change {
  readonly path: string;
  readonly action: 'create' | 'update';
  readonly bytes: number;
  readonly source_hash: string;
  readonly target_hash: string | null;
  readonly resolves_conflict: boolean;
}
interface Plan {
  readonly id: string;
  readonly context: Context;
  readonly direction: Direction;
  readonly expiresAt: number;
  readonly fingerprint: string;
  readonly changes: readonly Change[];
  readonly conflicts: readonly string[];
  readonly skipped: readonly { path: string; status: FileStatus }[];
  readonly capabilities: RemoteFileSystem['capabilities'];
  /** Transport and authenticated identity that produced the preview; never returned to clients. */
  readonly identity: string;
  readonly message: string;
  readonly baselineReset: boolean;
}

const STATE_MAX_BYTES = 16_777_216;
const PLAN_TTL_MS = 10 * 60_000;
const MAX_PLANS = 16;
/** Remote reads overlap a little: each GitHub CLI read is a process, each HTTP read a round trip. */
const READ_CONCURRENCY = 4;
/** Authentication settings: changing them does not move the remote location a baseline describes. */
const AUTH_FIELDS = new Set(['credential', 'auth', 'agentSocket', 'privateKeyPath', 'transport', 'awsProfile']);

/**
 * One lock per server, bucket, branch or release, so projects that share a remote cannot interleave applies across
 * processes. Roots and prefixes are left out on purpose: nested roots on one server would otherwise race.
 */
function destinationKey(definition: RemoteDefinition): unknown[] {
  switch (definition.type) {
    case 'ftp': return ['ftp', definition.host.toLowerCase(), definition.port ?? (definition.secure === 'implicit' ? 990 : 21)];
    case 'sftp': return ['sftp', definition.host.toLowerCase(), definition.port ?? 22];
    case 's3': return ['s3', definition.endpoint ?? `aws:${definition.region}`, definition.bucket];
    case 'github': {
      const repository = ['github', definition.apiUrl ?? 'https://api.github.com/', definition.owner.toLowerCase(), definition.repo.toLowerCase()];
      return definition.deploy === 'release' ? [...repository, 'release', definition.tag] : [...repository, definition.branch];
    }
  }
}

async function boundedMap<T, R>(items: readonly T[], limit: number, signal: AbortSignal, operation: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (failure === undefined && next < items.length) {
      const index = next++;
      try { checkCancelled(signal); results[index] = await operation(items[index]!); }
      catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

/** A file cannot also be a parent, and all names must have one portable spelling. */
export function assertPortableTree(paths: Iterable<string>, crossSide = false, directories: Iterable<string> = []): void {
  const spellings = new Map<string, string>();
  const files = new Set(paths);
  const dirs = new Set(directories);
  for (const directory of dirs) if (files.has(directory)) throw new RemoteError(crossSide ? 'CONFLICT' : 'NOT_SUPPORTED', 'A file path is also a directory on one side. Resolve the file/directory conflict before syncing.');
  for (const file of [...files, ...dirs]) {
    validateRemotePath(file);
    const segments = file.split('/');
    for (let length = 1; length <= segments.length; length++) {
      const partial = segments.slice(0, length).join('/');
      const portable = partial.normalize('NFC').toLowerCase();
      const prior = spellings.get(portable);
      if (prior !== undefined && prior !== partial) throw new RemoteError('NOT_SUPPORTED', 'Case or Unicode filename collisions cannot be synchronized across operating systems.');
      spellings.set(portable, partial);
      if (length < segments.length && files.has(partial)) {
        throw new RemoteError(crossSide ? 'CONFLICT' : 'NOT_SUPPORTED', 'A file path is also a directory on one side. Resolve the file/directory conflict before syncing.');
      }
    }
  }
}

function fingerprint(snapshot: Snapshot): unknown {
  return [snapshot.revision ?? null, [...(snapshot.directories ?? [])].sort(), [...(snapshot.privateKeys ?? [])].sort(), [...snapshot.files.entries()].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, file]) => [name, file.hash, file.size, file.revision ?? null])];
}

function inspectedFingerprint(value: Inspected): string {
  return sha256(JSON.stringify([value.filter.fingerprint, value.state.fingerprint, fingerprint(value.local), fingerprint(value.remote)]));
}

function compare(local: Snapshot, remote: Snapshot, baseline: State): Comparison[] {
  // A private key on either side keeps that path out of the comparison on both sides; it is only reported.
  const keys = new Set([...(local.privateKeys ?? []), ...(remote.privateKeys ?? [])]);
  const names = [...new Set([...local.files.keys(), ...remote.files.keys(), ...keys])].sort();
  assertPortableTree(names, true, [...(local.directories ?? []), ...(remote.directories ?? [])]);
  return names.map(name => {
    if (keys.has(name)) return { path: name, status: 'private_key' as const };
    const left = local.files.get(name);
    const right = remote.files.get(name);
    const base = baseline.files.get(name);
    let status: FileStatus;
    if (left?.hash === right?.hash) status = 'synced';
    else if (base === undefined) status = left && right ? 'conflict' : left ? 'local_only' : 'remote_only';
    else if (!left) status = right?.hash === base ? 'local_deleted' : 'conflict';
    else if (!right) status = left.hash === base ? 'remote_deleted' : 'conflict';
    else if (left.hash === base) status = 'remote_modified';
    else if (right.hash === base) status = 'local_modified';
    else status = 'conflict';
    return { path: name, status, ...(left ? { local: left } : {}), ...(right ? { remote: right } : {}) };
  });
}

function pagination(args: { offset?: number; limit?: number }): { offset: number; limit: number } {
  const { offset = 0, limit = 200 } = args;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new RemoteError('INVALID_ARGUMENT', 'offset must be nonnegative and limit must be between 1 and 1000.');
  }
  return { offset, limit };
}

function page<T>(items: readonly T[], { offset, limit }: ReturnType<typeof pagination>, maxBytes: number): { items: T[]; total: number; offset: number; next_offset?: number } {
  const result: T[] = [];
  let bytes = 2;
  for (const item of items.slice(offset, offset + limit)) {
    const length = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes + length > maxBytes) {
      if (result.length === 0) throw new RemoteError('LIMIT_EXCEEDED', 'One result exceeds maxOutputBytes. Raise the output limit to inspect it.');
      break;
    }
    bytes += length;
    result.push(item);
  }
  const next = offset + result.length;
  return { items: result, total: items.length, offset, ...(next < items.length ? { next_offset: next } : {}) };
}

/** Keeps an apply result within the output limit; files_changed still counts every written path. */
function boundedPaths(paths: readonly string[], maxBytes: number): { paths: string[]; truncated: boolean } {
  const kept: string[] = [];
  let bytes = 2;
  for (const item of paths) {
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > maxBytes) return { paths: kept, truncated: true };
    kept.push(item);
  }
  return { paths: kept, truncated: false };
}

export class SyncService {
  private readonly plans = new Map<string, Plan>();
  private readonly closing = new AbortController();
  private readonly connector: RemoteConnector;
  private readonly readCredential: (name: string, type: Credential['type']) => Promise<Credential>;

  constructor(private readonly config: RuntimeConfig, private readonly policy: PathPolicy, options: {
    connector?: RemoteConnector;
    readCredential?: (name: string, type: Credential['type']) => Promise<Credential>;
    /** In-process seam for tests; production uses the platform's OS credential store. */
    protector?: KeyProtector;
  } = {}) {
    this.connector = options.connector ?? connectRemote;
    const store = new CredentialStore(config.dataDirectory, options.protector ? { protector: options.protector } : {});
    this.readCredential = options.readCredential ?? ((name, type) => store.read(name, type));
  }

  close(): void { this.closing.abort(); this.plans.clear(); }

  listProjects(): Json {
    return { projects: Object.entries(this.config.projects).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, project]) => ({
      name, local_path: project.localPath, remote: project.remote, provider: this.config.remotes[project.remote]!.type,
      pull_allowed: this.config.allowWrite && project.allowPull !== false, push_allowed: project.allowPush === true,
    })) };
  }

  private context(name: string): Context {
    validateProfileName(name);
    const project = Object.hasOwn(this.config.projects, name) ? this.config.projects[name] : undefined;
    if (!project) throw new RemoteError('NOT_FOUND', 'The named project is not configured. Add it with the operator CLI and restart the MCP host.');
    const definition = this.config.remotes[project.remote];
    if (!definition) throw new RemoteError('INVALID_CONFIG', 'The project references a missing remote.');
    const limits: RemoteLimits = {
      maxFiles: this.config.maxSyncFiles, maxFileBytes: this.config.maxFileBytes,
      maxTotalBytes: this.config.maxSyncBytes, timeoutMs: this.config.remoteTimeoutMs,
    };
    // The baseline describes one local tree, its exclusions and one remote location. Permission
    // flags and credential names can change without invalidating what was last synchronized.
    const location = Object.fromEntries(Object.entries(definition).filter(([key]) => !AUTH_FIELDS.has(key)));
    return {
      name, project, definition, limits, local: new LocalWorkspace(project.localPath, this.policy, limits),
      stateDirectory: path.join(this.config.dataDirectory, 'state', name),
      destinationLock: path.join(this.config.dataDirectory, 'state', '.destinations', sha256(JSON.stringify(destinationKey(definition))).slice(0, 32)),
      binding: sha256(JSON.stringify(['v2', project.localPath, project.exclude ?? [], location])),
    };
  }

  private async useRemote<T>(context: Context, signal: AbortSignal | undefined, operation: (remote: RemoteFileSystem, signal: AbortSignal) => Promise<T>): Promise<T> {
    const deadline = AbortSignal.any([this.closing.signal, AbortSignal.timeout(context.limits.timeoutMs), ...(signal ? [signal] : [])]);
    checkCancelled(deadline);
    // Untrusted locations for helper executables: anything file tools or sync may write, and private storage.
    const untrustedDirectories = [...new Set([...this.config.roots, ...Object.values(this.config.projects).map(project => project.localPath), this.config.dataDirectory])];
    const remote = await this.connector(context.definition, {
      limits: context.limits, signal: deadline,
      credential: async (name, type) => { checkCancelled(deadline); return await this.readCredential(name, type) as never; },
      githubCli: { untrustedDirectories, ...(this.config.githubCliPath ? { configuredPath: this.config.githubCliPath } : {}) },
    });
    try { checkCancelled(deadline); return await operation(remote, deadline); }
    finally { await remote.close().catch(() => undefined); }
  }

  private async state(context: Context): Promise<State> {
    const raw = await readPrivateJson(path.join(context.stateDirectory, 'baseline.json'), STATE_MAX_BYTES);
    const empty = { files: new Map<string, string>(), fingerprint: sha256(JSON.stringify(raw ?? null)), reset: false };
    if (raw === undefined) return empty;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new RemoteError('INVALID_CONFIG', 'Invalid project sync state. Restore a valid baseline before syncing.');
    const data = raw as Record<string, unknown>;
    if (data.version !== 1 || typeof data.binding !== 'string' || typeof data.updatedAt !== 'string' ||
      typeof data.files !== 'object' || data.files === null || Array.isArray(data.files) ||
      Object.keys(data).some(key => !['version', 'binding', 'updatedAt', 'files'].includes(key))) {
      throw new RemoteError('INVALID_CONFIG', 'Invalid project sync state. Restore a valid baseline before syncing.');
    }
    const entries = Object.entries(data.files as Record<string, unknown>);
    if (entries.length > 100_000) throw new RemoteError('LIMIT_EXCEEDED', 'The project sync baseline is too large.');
    for (const [name, digest] of entries) {
      validateRemotePath(name);
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) throw new RemoteError('INVALID_CONFIG', 'Invalid file digest in the project sync baseline.');
      empty.files.set(name, digest);
    }
    // A baseline for another tree, exclusion list or remote location never describes this one.
    return data.binding === context.binding ? empty : { ...empty, files: new Map(), reset: true };
  }

  private async remoteSnapshot(remote: RemoteFileSystem, filter: ProjectFilter, limits: RemoteLimits, signal: AbortSignal): Promise<Snapshot> {
    const listing = await remote.list(signal);
    if (listing.files.length > limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'The remote exceeds maxSyncFiles.');
    const files = new Map<string, FileSnapshot>();
    let total = 0;
    const allPaths = new Set<string>();
    const selected: typeof listing.files = [];
    // Every declared size and the total are checked before any content is read.
    for (const item of [...listing.files].sort((a, b) => a.path.localeCompare(b.path, 'en'))) {
      checkCancelled(signal);
      validateRemotePath(item.path);
      if (allPaths.has(item.path)) throw new RemoteError('CONFLICT', 'The remote returned duplicate file paths.');
      allPaths.add(item.path);
      if (filter.excludes(item.path)) continue;
      if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > limits.maxFileBytes) throw new RemoteError('LIMIT_EXCEEDED', 'A remote file exceeds maxFileBytes or has an invalid size.');
      if (total + item.size > limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The remote project exceeds maxSyncBytes.');
      total += item.size;
      selected.push(item);
    }
    const contents = await boundedMap(selected, READ_CONCURRENCY, signal, async item => {
      const content = await remote.read(item.path, signal);
      try {
        if (content.data.length !== item.size || (item.revision !== undefined && item.revision !== content.revision)) {
          throw new RemoteError('CONFLICT', 'The remote changed during comparison. Retry to obtain a fresh preview.');
        }
        if (!content.revision) throw new RemoteError('NOT_SUPPORTED', 'The provider did not return a usable file revision.');
        if (privateKeyContent(content.data)) return undefined;
        return { hash: sha256(content.data), size: content.data.length, revision: content.revision };
      } finally { content.data.fill(0); }
    });
    const privateKeys: string[] = [];
    for (const [index, item] of selected.entries()) {
      const file = contents[index];
      if (file === undefined) privateKeys.push(item.path); else files.set(item.path, file);
    }
    const directories = listing.directories ?? [];
    assertPortableTree(allPaths, false, directories);
    return { files, directories, privateKeys, ...(listing.revision !== undefined ? { revision: listing.revision } : {}) };
  }

  private async inspect(context: Context, remote: RemoteFileSystem, signal: AbortSignal): Promise<Inspected> {
    const filter = await context.local.filter(context.project.exclude ?? [], signal);
    const state = await this.state(context);
    const local = await context.local.snapshot(filter, signal);
    const remoteFiles = await this.remoteSnapshot(remote, filter, context.limits, signal);
    return { filter, state, local, remote: remoteFiles, comparisons: compare(local, remoteFiles, state) };
  }

  async status(args: { project: string; offset?: number; limit?: number }, signal?: AbortSignal): Promise<Json> {
    const context = this.context(args.project);
    const bounds = pagination(args);
    return this.useRemote(context, signal, async (remote, deadline) => {
      const view = await this.inspect(context, remote, deadline);
      const counts = Object.fromEntries(['synced', 'local_only', 'remote_only', 'local_modified', 'remote_modified', 'local_deleted', 'remote_deleted', 'conflict', 'private_key'].map(status => [status, 0])) as Record<FileStatus, number>;
      for (const file of view.comparisons) counts[file.status]++;
      return {
        project: context.name, provider: remote.kind, counts,
        baseline_reset: view.state.reset, deletions_propagated: false, capabilities: remote.capabilities,
        files: page(view.comparisons, bounds, Math.max(512, this.config.maxOutputBytes - 2048)),
      };
    });
  }

  async listRemote(args: { project: string; offset?: number; limit?: number }, signal?: AbortSignal): Promise<Json> {
    const context = this.context(args.project);
    const bounds = pagination(args);
    return this.useRemote(context, signal, async (remote, deadline) => {
      const filter = await context.local.filter(context.project.exclude ?? [], deadline);
      const listing = await remote.list(deadline);
      if (listing.files.length > context.limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'The remote exceeds maxSyncFiles.');
      assertPortableTree(listing.files.map(file => file.path), false, listing.directories);
      const files = listing.files.filter(file => !filter.excludes(file.path)).sort((a, b) => a.path.localeCompare(b.path, 'en'));
      return { project: context.name, provider: remote.kind, revision: listing.revision ?? null,
        files: page(files, bounds, Math.max(512, this.config.maxOutputBytes - 1024)) };
    });
  }

  async readRemote(args: { project: string; path: string; offset?: number; length?: number }, signal?: AbortSignal): Promise<Json> {
    const context = this.context(args.project);
    validateRemotePath(args.path);
    const offset = args.offset ?? 0; const length = args.length ?? 200;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 2000) throw new RemoteError('INVALID_ARGUMENT', 'Invalid line offset or length.');
    return this.useRemote(context, signal, async (remote, deadline) => {
      const filter = await context.local.filter(context.project.exclude ?? [], deadline);
      if (filter.excludes(args.path)) throw new RemoteError('ACCESS_DENIED', 'The requested remote file is excluded by the project policy.');
      const file = await remote.read(args.path, deadline);
      if (file.data.length > context.limits.maxFileBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The remote file exceeds maxFileBytes.');
      if (privateKeyContent(file.data)) {
        file.data.fill(0);
        throw new RemoteError('ACCESS_DENIED', 'The remote file holds a private key. Remote MCP never shows or transfers private keys.');
      }
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.data); }
      catch { throw new RemoteError('NOT_SUPPORTED', 'Remote file previews require UTF-8 text. Binary files can still be synchronized.'); }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) throw new RemoteError('NOT_SUPPORTED', 'Remote file previews require text without binary control characters.');
      const lines = text === '' ? [] : text.split('\n');
      const selected: string[] = [];
      let used = 0;
      for (const line of lines.slice(offset, offset + length)) {
        const bytes = Buffer.byteLength(JSON.stringify(line)) + 1;
        if (used + bytes > this.config.maxOutputBytes - 1024) {
          if (selected.length === 0) throw new RemoteError('LIMIT_EXCEEDED', 'One line exceeds maxOutputBytes. Raise the output limit to preview this file.');
          break;
        }
        used += bytes; selected.push(line);
      }
      const next = offset + selected.length;
      return { project: context.name, path: args.path, text: selected.join('\n'), bytes: file.data.length,
        sha256: sha256(file.data), revision: file.revision, offset, lines_returned: selected.length,
        total_lines: lines.length, truncated: next < lines.length, ...(next < lines.length ? { next_offset: next } : {}) };
    });
  }

  private permitted(context: Context, direction: Direction): void {
    if (direction === 'push' && context.project.allowPush !== true) throw new RemoteError('ACCESS_DENIED', 'Push is disabled for this project. Enable allowPush in the operator-owned configuration.');
    if (direction === 'pull' && (context.project.allowPull === false || !this.config.allowWrite)) throw new RemoteError('ACCESS_DENIED', 'Pull requires allowWrite and project allowPull permissions in the operator-owned configuration.');
  }

  async plan(args: { project: string; direction: Direction; overwrite_conflicts?: boolean; message?: string }, signal?: AbortSignal): Promise<Json> {
    if (args.direction !== 'push' && args.direction !== 'pull') throw new RemoteError('INVALID_ARGUMENT', 'direction must be push or pull.');
    // Providers reject blank commit messages; refuse them here, before a plan exists to be consumed.
    if (args.message !== undefined && (args.message.trim().length === 0 || Buffer.byteLength(args.message) > 4096 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(args.message))) throw new RemoteError('INVALID_ARGUMENT', 'A commit message must contain 1–4096 bytes of non-blank text.');
    const context = this.context(args.project);
    this.permitted(context, args.direction);
    return this.useRemote(context, signal, async (remote, deadline) => {
      const view = await this.inspect(context, remote, deadline);
      const changes: Change[] = []; const conflicts: string[] = []; const skipped: { path: string; status: FileStatus }[] = [];
      for (const file of view.comparisons) {
        if (file.status === 'synced') continue;
        const source = args.direction === 'push' ? file.local : file.remote;
        const target = args.direction === 'push' ? file.remote : file.local;
        const standard = args.direction === 'push'
          ? file.status === 'local_only' || file.status === 'local_modified'
          : file.status === 'remote_only' || file.status === 'remote_modified';
        if (file.status === 'conflict' && (!args.overwrite_conflicts || !source)) { conflicts.push(file.path); continue; }
        if (source && (standard || (file.status === 'conflict' && args.overwrite_conflicts))) {
          changes.push({ path: file.path, action: target ? 'update' : 'create', bytes: source.size,
            source_hash: source.hash, target_hash: target?.hash ?? null, resolves_conflict: file.status === 'conflict' });
        } else skipped.push({ path: file.path, status: file.status });
      }
      const target = args.direction === 'push' ? view.remote : view.local;
      let targetCount = target.files.size;
      let targetBytes = [...target.files.values()].reduce((sum, file) => sum + file.size, 0);
      for (const change of changes) {
        if (change.action === 'create') targetCount++;
        targetBytes += change.bytes - (target.files.get(change.path)?.size ?? 0);
        if (args.direction === 'pull') await context.local.assertWritable(change.path);
        else remote.assertWritable?.(change.path);
      }
      if (targetCount > context.limits.maxFiles || targetBytes > context.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The sync result would exceed maxSyncFiles or maxSyncBytes.');
      const plan: Plan = {
        id: randomUUID(), context, direction: args.direction, expiresAt: Date.now() + PLAN_TTL_MS,
        fingerprint: inspectedFingerprint(view), changes, conflicts, skipped, capabilities: { ...remote.capabilities }, identity: remote.identity,
        message: args.message ?? `Remote MCP: sync ${context.name}`, baselineReset: view.state.reset,
      };
      for (const [id, prior] of this.plans) if (prior.expiresAt <= Date.now()) this.plans.delete(id);
      if (this.plans.size >= MAX_PLANS) this.plans.delete(this.plans.keys().next().value!);
      this.plans.set(plan.id, plan);
      return this.planDetails({ plan_id: plan.id });
    });
  }

  private getPlan(id: string): Plan {
    const plan = this.plans.get(id);
    if (!plan || plan.expiresAt <= Date.now()) {
      this.plans.delete(id);
      throw new RemoteError('NOT_FOUND', 'This sync plan is missing, expired, or already consumed. Create a fresh preview in this server session.');
    }
    return plan;
  }

  planDetails(args: { plan_id: string; offset?: number; limit?: number }): Json {
    const plan = this.getPlan(args.plan_id);
    const bounds = pagination(args);
    const entries = [
      ...plan.changes.map(change => ({ ...change, kind: 'change' })),
      ...plan.conflicts.map(file => ({ path: file, kind: 'conflict' })),
      ...plan.skipped.map(file => ({ ...file, kind: 'skipped' })),
    ];
    return {
      plan_id: plan.id, project: plan.context.name, direction: plan.direction, expires_at: new Date(plan.expiresAt).toISOString(),
      can_apply: plan.conflicts.length === 0, change_count: plan.changes.length, conflict_count: plan.conflicts.length,
      overwrite_count: plan.changes.filter(change => change.resolves_conflict).length, skipped_count: plan.skipped.length,
      transfer_bytes: plan.changes.reduce((sum, change) => sum + change.bytes, 0),
      baseline_reset: plan.baselineReset, deletions_propagated: false, capabilities: plan.capabilities,
      entries: page(entries, bounds, Math.max(512, this.config.maxOutputBytes - 2048)),
      next_step: plan.conflicts.length > 0 ? 'Resolve the conflicting files and create a fresh preview.' : 'Review all pages, then call sync_apply with this plan_id. The plan is valid only in this server session.',
    };
  }

  private nextState(context: Context, view: Inspected, plan: Plan): object {
    const files = new Map(view.state.files);
    for (const [name] of files) if (view.filter.excludes(name) || (!view.local.files.has(name) && !view.remote.files.has(name))) files.delete(name);
    for (const file of view.comparisons) if (file.status === 'synced' && file.local) files.set(file.path, file.local.hash);
    for (const change of plan.changes) files.set(change.path, change.source_hash);
    const state = { version: 1, binding: context.binding, updatedAt: new Date().toISOString(), files: Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b, 'en'))) };
    if (Buffer.byteLength(JSON.stringify(state, null, 2)) + 1 > STATE_MAX_BYTES) throw new RemoteError('LIMIT_EXCEEDED', 'The resulting sync baseline would exceed its storage limit.');
    return state;
  }

  async apply(args: { plan_id: string }, signal?: AbortSignal): Promise<Json> {
    const plan = this.getPlan(args.plan_id);
    this.plans.delete(plan.id); // Single use, including errors; a retry always needs a new preview.
    this.permitted(plan.context, plan.direction);
    if (plan.conflicts.length > 0) throw new RemoteError('CONFLICT', 'This plan contains unresolved conflicts and cannot be applied.');
    const cancellation = signal ? AbortSignal.any([signal, this.closing.signal]) : this.closing.signal;
    // Another apply for this project may hold the lock for up to its whole remote deadline.
    const lockWait = this.config.remoteTimeoutMs + 5_000;
    return withPrivateLock(plan.context.stateDirectory, () => withPrivateLock(plan.context.destinationLock, () => serializeMutation(() => this.useRemote(plan.context, signal, async (remote, deadline) => {
      // The preview's guarantees hold only for the same transport, capabilities and authenticated identity.
      if (remote.identity !== plan.identity || remote.capabilities.conditionalWrites !== plan.capabilities.conditionalWrites
        || remote.capabilities.atomicBatch !== plan.capabilities.atomicBatch) {
        throw new RemoteError('CONFLICT', 'The remote transport, capabilities or authenticated identity changed after the preview (for example a credential, gh account or installation change). Create a fresh plan.');
      }
      const view = await this.inspect(plan.context, remote, deadline);
      if (inspectedFingerprint(view) !== plan.fingerprint) throw new RemoteError('CONFLICT', 'The local files, remote files, ignore rules, or baseline changed after the preview. Create a fresh plan.');
      const nextState = this.nextState(plan.context, view, plan);
      const transfers: RemoteWrite[] = [];
      let completed: string[] = [];
      let revision: string | undefined;
      let saved = false;
      let prepared = false;
      const allowed = new Set(plan.changes.map(change => change.path));
      const pathBudget = Math.max(512, this.config.maxOutputBytes - 2048);
      try {
        for (const change of plan.changes) {
          checkCancelled(deadline);
          const source = plan.direction === 'push'
            ? await plan.context.local.read(change.path, deadline)
            : await remote.read(change.path, deadline);
          transfers.push({ path: change.path, data: source.data, expectedRevision: view.remote.files.get(change.path)?.revision ?? null });
          if (sha256(source.data) !== change.source_hash) throw new RemoteError('CONFLICT', 'A sync source changed after comparison. Create a fresh plan.');
          if (plan.direction === 'pull') await plan.context.local.assertWritable(change.path);
        }
        checkCancelled(deadline);
        prepared = true;
        if (plan.direction === 'push' && transfers.length > 0) {
          const result = await remote.commit(transfers, { message: plan.message, signal: deadline,
            ...(view.remote.revision !== undefined ? { expectedRevision: view.remote.revision } : {}) });
          completed = [...new Set(result.writtenPaths.filter(name => allowed.has(name)))];
          revision = result.revision;
          if (completed.length !== transfers.length || result.writtenPaths.length !== transfers.length) throw new RemoteError('IO_ERROR', 'The remote did not confirm the complete sync batch.');
        } else if (plan.direction === 'pull') {
          for (const [index, transfer] of transfers.entries()) {
            await plan.context.local.write(transfer.path, transfer.data, plan.changes[index]!.target_hash, deadline);
            completed.push(transfer.path);
          }
        }
        await writePrivateJson(path.join(plan.context.stateDirectory, 'baseline.json'), nextState, STATE_MAX_BYTES);
        saved = true;
        const listed = boundedPaths(completed, pathBudget);
        return { project: plan.context.name, direction: plan.direction, completed_paths: listed.paths,
          ...(listed.truncated ? { completed_paths_truncated: true } : {}),
          files_changed: completed.length, baseline_saved: true, baseline_reset: plan.baselineReset, revision: revision ?? null,
          skipped_count: plan.skipped.length, deletions_propagated: false,
          atomic_batch: plan.direction === 'push' && plan.capabilities.atomicBatch };
      } catch (error) {
        if (!prepared) throw error;
        const safe = publicError(error);
        const progress = error as { writtenPaths?: unknown; uncertainPath?: unknown } | null;
        if (progress && Array.isArray(progress.writtenPaths)) completed = [...new Set([...completed, ...progress.writtenPaths.filter((item): item is string => typeof item === 'string' && allowed.has(item))])];
        const uncertain = progress && typeof progress.uncertainPath === 'string' && allowed.has(progress.uncertainPath) ? progress.uncertainPath : undefined;
        const listed = boundedPaths(completed, pathBudget);
        throw new SyncError(safe.code, `${safe.message} Recheck project status before retrying; completed transfers are not rolled back.`, {
          completed_paths: listed.paths, ...(listed.truncated ? { completed_paths_truncated: true, files_changed: completed.length } : {}),
          ...(uncertain ? { uncertain_path: uncertain } : {}), baseline_saved: saved,
        });
      } finally { for (const transfer of transfers) transfer.data.fill(0); }
    })), lockWait, cancellation), lockWait, cancellation);
  }
}
