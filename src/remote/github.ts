import { createHash } from 'node:crypto';
import { RemoteError } from '../errors.js';
import {
  cliTransport, gitRefName, githubUploadsRoot, GithubSession, httpTransport, MAX_METADATA_BYTES, object, parseJson, safeError, statusError,
  type GithubTransport, type JsonObject,
} from './github-api.js';
import { githubCliHost, locateGithubCli, type GithubCliLocation, type GithubCliPolicy, type GithubHost } from './github-cli.js';
import { connectGithubRelease } from './github-release.js';
import { joinRemotePrefix, normalizeRemotePrefix, validateRemotePath } from './paths.js';
import type { GithubBranchDefinition, GithubCredential, GithubDefinition, RemoteFileSystem, RemoteLimits, RemoteWrite } from './types.js';

export type { GithubRequest, GithubResponse, GithubTransport } from './github-api.js';
interface GitFile { path: string; size: number; revision: string; mode: '100644' | '100755' }
interface Snapshot { head: string; tree: string; files: Map<string, GitFile>; directories: Set<string> }

function sha(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/i.test(value)) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid Git object revision.');
  return value.toLowerCase();
}

function blobHash(data: Buffer): string {
  return createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

/** REST Git commits are atomic batches, but fast-forward checks are not exact head CAS. */
class GithubFileSystem implements RemoteFileSystem {
  readonly kind = 'github' as const;
  readonly capabilities = Object.freeze({ conditionalWrites: false, atomicBatch: true });
  readonly identity: string;
  private readonly prefix: string;
  private readonly repositoryPath: string;
  private readonly branchPath: string;
  private readonly session: GithubSession;
  private snapshot: Snapshot | undefined;

  constructor(
    private readonly definition: GithubBranchDefinition,
    private readonly limits: RemoteLimits,
    private readonly transport: GithubTransport,
  ) {
    this.prefix = normalizeRemotePrefix(definition.prefix);
    this.repositoryPath = `repos/${encodeURIComponent(definition.owner)}/${encodeURIComponent(definition.repo)}/git/`;
    this.branchPath = `heads/${encodeURIComponent(definition.branch)}`;
    this.identity = `github:${transport.identity}`;
    this.session = new GithubSession(transport, limits);
  }

  get transportKind(): 'cli' | 'api' { return this.transport.kind; }

  private run<T>(external: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.session.run(external, operation);
  }

  /**
   * Rate limits are retried a bounded number of times, only for reads and content-addressed object creation, and
   * never for the branch update, whose outcome must instead be reconciled by a fresh preview.
   */
  private async request(route: string, signal: AbortSignal, options: {
    method?: 'GET' | 'POST' | 'PATCH'; body?: JsonObject; raw?: boolean; existingBranch?: boolean;
  } = {}): Promise<Buffer | JsonObject> {
    const method = options.method ?? 'GET';
    const response = await this.session.send({
      method, path: this.repositoryPath + route, accept: options.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      ...(options.body === undefined ? {} : { body: Buffer.from(JSON.stringify(options.body), 'utf8') }),
      maxBytes: options.raw ? this.limits.maxFileBytes : MAX_METADATA_BYTES,
    }, signal, {
      retryable: method === 'GET' || (method === 'POST' && ['blobs', 'trees', 'commits'].includes(route)),
      failure: status => statusError(status, options.existingBranch === true), notRetried: 'No branch update was retried.',
    });
    return options.raw ? response.body : object(parseJson(response.body));
  }

  private async json(route: string, signal: AbortSignal, options: Parameters<GithubFileSystem['request']>[2] = {}): Promise<JsonObject> {
    return await this.request(route, signal, options) as JsonObject;
  }

  private async head(signal: AbortSignal): Promise<string> {
    const data = await this.json(`ref/${this.branchPath}`, signal, { existingBranch: true });
    const reference = object(data.object);
    if (data.ref !== `refs/heads/${this.definition.branch}` || reference.type !== 'commit') throw new RemoteError('IO_ERROR', 'GitHub returned a different branch or a non-commit reference.');
    return sha(reference.sha);
  }

  private treeEntries(data: JsonObject): JsonObject[] {
    if (data.truncated === true) throw new RemoteError('LIMIT_EXCEEDED', 'GitHub returned a truncated tree. Narrow the configured repository prefix.');
    if (data.truncated !== false || !Array.isArray(data.tree) || data.tree.length > 100_000) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid tree listing.');
    return data.tree.map(object);
  }

  private async takeSnapshot(signal: AbortSignal): Promise<Snapshot> {
    const head = await this.head(signal);
    const commit = await this.json(`commits/${head}`, signal);
    if (sha(commit.sha) !== head) throw new RemoteError('IO_ERROR', 'GitHub returned an inconsistent commit revision.');
    const tree = sha(object(commit.tree).sha);
    let scopedTree = tree;
    const files = new Map<string, GitFile>();
    const directories = new Set<string>();
    if (this.prefix) {
      const components = this.prefix.split('/');
      if (components.length > 128) throw new RemoteError('LIMIT_EXCEEDED', 'The repository prefix exceeds the supported directory depth.');
      for (const component of components) {
        const data = await this.json(`trees/${scopedTree}`, signal);
        if (sha(data.sha) !== scopedTree) throw new RemoteError('IO_ERROR', 'GitHub returned an inconsistent tree revision.');
        const entry = this.treeEntries(data).find(candidate => candidate.path === component);
        if (!entry) return { head, tree, files, directories };
        if (entry.type !== 'tree' || entry.mode !== '040000') throw new RemoteError('NOT_SUPPORTED', 'The repository prefix must contain ordinary directories, not links, submodules, or files.');
        scopedTree = sha(entry.sha);
      }
    }
    const data = await this.json(`trees/${scopedTree}?recursive=1`, signal);
    if (sha(data.sha) !== scopedTree) throw new RemoteError('IO_ERROR', 'GitHub returned an inconsistent tree revision.');
    let total = 0;
    const allPaths = new Set<string>();
    for (const entry of this.treeEntries(data)) {
      if (typeof entry.path !== 'string') throw new RemoteError('IO_ERROR', 'GitHub returned a file without a path.');
      const file = validateRemotePath(entry.path);
      if (allPaths.has(file)) throw new RemoteError('IO_ERROR', 'GitHub returned duplicate tree paths.');
      allPaths.add(file);
      if (entry.type === 'tree' && entry.mode === '040000') { directories.add(file); continue; }
      if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) throw new RemoteError('NOT_SUPPORTED', 'Repository symlinks, submodules, and non-regular entries are unsupported.');
      if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid blob size.');
      total += entry.size;
      if (files.size >= this.limits.maxFiles || entry.size > this.limits.maxFileBytes || total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The repository snapshot exceeds the configured file or byte limit. Narrow its prefix.');
      files.set(file, { path: file, size: entry.size, revision: sha(entry.sha), mode: entry.mode });
    }
    return { head, tree, files, directories };
  }

  async list(external?: AbortSignal): ReturnType<RemoteFileSystem['list']> {
    return this.run(external, async signal => {
      const snapshot = await this.takeSnapshot(signal);
      this.snapshot = snapshot;
      return {
        files: [...snapshot.files.values()].map(({ path, size, revision }) => ({ path, size, revision })).sort((a, b) => a.path.localeCompare(b.path, 'en')),
        directories: [...snapshot.directories].sort(),
        revision: snapshot.head,
      };
    });
  }

  async read(file: string, external?: AbortSignal): ReturnType<RemoteFileSystem['read']> {
    validateRemotePath(file);
    return this.run(external, async signal => {
      const snapshot = this.snapshot ?? await this.takeSnapshot(signal);
      this.snapshot ??= snapshot;
      const entry = snapshot.files.get(file);
      if (!entry) throw new RemoteError('NOT_FOUND', 'The path is absent from the pinned repository snapshot.');
      const data = await this.request(`blobs/${entry.revision}`, signal, { raw: true }) as Buffer;
      if (data.length !== entry.size || blobHash(data) !== entry.revision) throw new RemoteError('IO_ERROR', 'GitHub returned blob content that does not match the pinned Git revision.');
      return { data, revision: entry.revision };
    });
  }

  private prepareChanges(changes: readonly RemoteWrite[], snapshot: Snapshot): RemoteWrite[] {
    if (!Array.isArray(changes) || changes.length > this.limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'The remote change count exceeds the configured limit.');
    const seen = new Set<string>();
    let total = 0;
    const prepared = changes.map(change => {
      const file = validateRemotePath(change.path);
      if (seen.has(file)) throw new RemoteError('INVALID_ARGUMENT', 'A remote batch cannot contain duplicate paths.');
      seen.add(file);
      if (!Buffer.isBuffer(change.data)) throw new RemoteError('INVALID_ARGUMENT', 'Remote file content must be bytes.');
      total += change.data.length;
      if (change.data.length > this.limits.maxFileBytes || total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'Remote file content exceeds the configured byte limit.');
      const existing = snapshot.files.get(file);
      if ((existing?.revision ?? null) !== change.expectedRevision) throw new RemoteError('CONFLICT', 'A change does not match the pinned repository file revision.');
      if (snapshot.directories.has(file)) throw new RemoteError('CONFLICT', 'A file would replace an existing repository directory.');
      const parts = file.split('/');
      for (let index = 1; index < parts.length; index++) {
        if (snapshot.files.has(parts.slice(0, index).join('/'))) throw new RemoteError('CONFLICT', 'A parent path is already a repository file.');
      }
      return { path: file, data: Buffer.from(change.data), expectedRevision: change.expectedRevision };
    });
    for (const file of seen) {
      const parts = file.split('/');
      for (let index = 1; index < parts.length; index++) if (seen.has(parts.slice(0, index).join('/'))) throw new RemoteError('CONFLICT', 'The batch contains conflicting file and directory paths.');
    }
    return prepared;
  }

  async commit(changes: Parameters<RemoteFileSystem['commit']>[0], options: Parameters<RemoteFileSystem['commit']>[1]): ReturnType<RemoteFileSystem['commit']> {
    const message = options.message ?? 'Update files with Remote MCP';
    if (typeof message !== 'string' || message.trim().length === 0 || Buffer.byteLength(message) > 4_096 || message.includes('\0')) throw new RemoteError('INVALID_ARGUMENT', 'The Git commit message must contain 1 to 4096 bytes without NUL characters.');
    let updatingBranch = false;
    let prepared: RemoteWrite[] = [];
    try {
      return await this.run(options.signal, async signal => {
        const snapshot = this.snapshot ?? await this.takeSnapshot(signal);
        this.snapshot ??= snapshot;
        if (options.expectedRevision !== undefined && options.expectedRevision !== snapshot.head) throw new RemoteError('CONFLICT', 'The expected branch revision differs from the pinned snapshot.');
        prepared = this.prepareChanges(changes, snapshot);
        if (await this.head(signal) !== snapshot.head) throw new RemoteError('CONFLICT', 'The repository branch changed. Refresh before committing.');
        if (prepared.length === 0) return { writtenPaths: [], revision: snapshot.head };
        const treeChanges: JsonObject[] = [];
        for (const change of prepared) {
          const blob = await this.json('blobs', signal, { method: 'POST', body: { content: change.data.toString('base64'), encoding: 'base64' } });
          const blobSha = sha(blob.sha);
          if (blobSha !== blobHash(change.data)) throw new RemoteError('IO_ERROR', 'GitHub created a blob with an unexpected revision.');
          treeChanges.push({ path: joinRemotePrefix(this.prefix, change.path), mode: snapshot.files.get(change.path)?.mode ?? '100644', type: 'blob', sha: blobSha });
        }
        const tree = await this.json('trees', signal, { method: 'POST', body: { base_tree: snapshot.tree, tree: treeChanges } });
        const commit = await this.json('commits', signal, { method: 'POST', body: { message, tree: sha(tree.sha), parents: [snapshot.head] } });
        const commitSha = sha(commit.sha);
        // A non-force update rejects concurrent forward commits. REST has no exact
        // expected-head CAS, so an administrator's force-rewind remains a documented race.
        if (await this.head(signal) !== snapshot.head) throw new RemoteError('CONFLICT', 'The repository branch changed before the update. Refresh before committing.');
        updatingBranch = true;
        const result = await this.json(`refs/${this.branchPath}`, signal, { method: 'PATCH', body: { sha: commitSha, force: false } });
        const ref = object(result.object);
        if (result.ref !== `refs/heads/${this.definition.branch}` || ref.type !== 'commit' || sha(ref.sha) !== commitSha) throw new RemoteError('IO_ERROR', 'GitHub returned an inconsistent branch update result.');
        updatingBranch = false;
        this.snapshot = undefined;
        return { writtenPaths: prepared.map(change => change.path), revision: commitSha };
      });
    } catch (error) {
      const mapped = safeError(error);
      const uncertain = updatingBranch && (mapped.code === 'IO_ERROR' || mapped.code === 'CANCELLED');
      const failure = new RemoteError(mapped.code, `${mapped.message}${uncertain ? ' The whole atomic branch update may have applied; refresh remote state before retrying.' : ''}`);
      Object.assign(failure, { writtenPaths: [], ...(uncertain && prepared[0] ? { uncertainPath: prepared[0].path } : {}) });
      throw failure;
    }
  }

  async close(): Promise<void> {
    this.session.close();
  }
}

export interface GithubConnectOptions {
  /** HTTP transport seam for tests. */
  readonly fetch?: typeof fetch;
  /** GitHub CLI discovery policy; defaults to searching this process's environment. */
  readonly cli?: GithubCliPolicy;
  readonly signal?: AbortSignal;
}

function validateDefinition(definition: GithubDefinition): URL {
  if (definition.type !== 'github'
    || !/^[A-Za-z0-9_.-]+$/.test(definition.owner) || !/^[A-Za-z0-9_.-]+$/.test(definition.repo)
    || definition.owner.length > 100 || definition.repo.length > 100) throw new RemoteError('INVALID_CONFIG', 'Invalid GitHub repository configuration.');
  if (definition.deploy === 'release') {
    // Tags are limited to characters that need no escaping beyond "/" and "+", so REST paths stay predictable.
    if (!gitRefName(definition.tag) || !/^[A-Za-z0-9][A-Za-z0-9._/+-]*$/u.test(definition.tag)) throw new RemoteError('INVALID_CONFIG', 'Configure a valid release tag such as v1.2.3.');
    if (definition.target !== undefined && !gitRefName(definition.target)) throw new RemoteError('INVALID_CONFIG', 'The release target must be a branch name or commit SHA.');
  } else {
    if (definition.deploy !== undefined && definition.deploy !== 'branch') throw new RemoteError('INVALID_CONFIG', 'GitHub deploy must be branch or release.');
    if (!gitRefName(definition.branch)) throw new RemoteError('INVALID_CONFIG', 'Configure a valid existing GitHub branch name.');
    normalizeRemotePrefix(definition.prefix);
  }
  if (definition.transport !== undefined && !['auto', 'cli', 'api'].includes(definition.transport)) throw new RemoteError('INVALID_CONFIG', 'GitHub transport must be auto, cli or api.');
  let api: URL;
  try { api = new URL(definition.apiUrl ?? 'https://api.github.com'); } catch { throw new RemoteError('INVALID_CONFIG', 'The GitHub API endpoint must be an absolute URL.'); }
  if (api.username || api.password || api.search || api.hash || (api.protocol !== 'https:' && !(definition.allowInsecure && api.protocol === 'http:'))) throw new RemoteError('INVALID_CONFIG', 'GitHub requires HTTPS without embedded credentials; HTTP requires explicit operator opt-in.');
  if (!api.pathname.endsWith('/')) api.pathname += '/';
  return api;
}

function validateToken(credential: GithubCredential | undefined): void {
  if (credential === undefined) return;
  if (credential.type !== 'github' || typeof credential.token !== 'string' || credential.token.length === 0 || credential.token.length > 8_192 || /[\x00-\x20\x7f]/.test(credential.token)) {
    throw new RemoteError('INVALID_CONFIG', 'The GitHub credential must contain a valid token.');
  }
}

export interface GithubTransportPlan {
  readonly transport: 'cli' | 'api';
  readonly reason: string;
  readonly host?: GithubHost;
  readonly location?: GithubCliLocation;
}

/**
 * Deterministic selection: gh whenever it is installed and can address the endpoint; the HTTP API only when gh is
 * genuinely absent (or the endpoint is one gh cannot address, or the operator chose api). Never a runtime fallback.
 */
export async function selectGithubTransport(definition: GithubDefinition, hasCredential: boolean, policy: GithubCliPolicy): Promise<GithubTransportPlan> {
  const api = validateDefinition(definition);
  const mode = definition.transport ?? 'auto';
  const host = githubCliHost(api);
  if (mode === 'api') {
    if (!hasCredential) throw new RemoteError('INVALID_CONFIG', 'The GitHub HTTP API transport requires a credential reference with a token.');
    return { transport: 'api', reason: 'configured transport api' };
  }
  if (host === undefined) {
    if (mode === 'cli') throw new RemoteError('INVALID_CONFIG', 'GitHub CLI can address github.com, GHE.com tenants and GitHub Enterprise Server HTTPS endpoints ending in /api/v3 only.');
    if (!hasCredential) throw new RemoteError('INVALID_CONFIG', 'This GitHub endpoint is not addressable through GitHub CLI, so it requires a credential reference for the HTTP API.');
    return { transport: 'api', reason: 'endpoint not addressable through GitHub CLI' };
  }
  const location = await locateGithubCli(policy);
  if (location.state === 'found') return { transport: 'cli', reason: location.source === 'configured' ? 'configured githubCliPath' : 'GitHub CLI installed', host, location };
  if (mode === 'cli') throw new RemoteError('NOT_SUPPORTED', 'GitHub CLI is required by this remote but was not found. Install it from https://cli.github.com/ or set githubCliPath.');
  if (!hasCredential) throw new RemoteError('INVALID_CONFIG', 'GitHub CLI is not installed and this remote has no credential for the HTTP API. Install GitHub CLI (https://cli.github.com/) and run gh auth login, or add a token credential.');
  return { transport: 'api', reason: 'GitHub CLI not installed', host, location };
}

export async function connectGithub(definition: GithubDefinition, credential: GithubCredential | undefined, limits: RemoteLimits, options: GithubConnectOptions = {}): Promise<RemoteFileSystem> {
  const api = validateDefinition(definition);
  validateToken(credential);
  const policy = options.cli ?? { untrustedDirectories: [] };
  const plan = await selectGithubTransport(definition, credential !== undefined, policy);
  let transport: GithubTransport;
  if (plan.transport === 'cli' && plan.location?.state === 'found' && plan.host) {
    transport = await cliTransport(plan.location.executable, policy, plan.host, credential, limits, options.signal);
  } else {
    if (credential === undefined) throw new RemoteError('INVALID_CONFIG', 'The GitHub HTTP API transport requires a credential reference with a token.');
    transport = httpTransport(api, credential, options.fetch ?? fetch);
  }
  if (definition.deploy === 'release') {
    if (transport.kind === 'api' && githubUploadsRoot(api) === undefined) throw new RemoteError('INVALID_CONFIG', 'Release deployment needs a GitHub endpoint with a known upload address: github.com, a GHE.com tenant, or GitHub Enterprise Server at /api/v3/.');
    return connectGithubRelease(definition, limits, transport);
  }
  return new GithubFileSystem(definition, limits, transport);
}
