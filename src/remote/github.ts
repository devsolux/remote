import { createHash } from 'node:crypto';
import metadata from '../../package.json' with { type: 'json' };
import { abortError, checkCancelled, RemoteError } from '../errors.js';
import { joinRemotePrefix, normalizeRemotePrefix, validateRemotePath } from './paths.js';
import type { GithubCredential, GithubDefinition, RemoteFileSystem, RemoteLimits, RemoteWrite } from './types.js';

const API_VERSION = '2026-03-10';
const MAX_METADATA_BYTES = 8 * 1_024 * 1_024;
type JsonObject = Record<string, unknown>;
interface GitFile { path: string; size: number; revision: string; mode: '100644' | '100755' }
interface Snapshot { head: string; tree: string; files: Map<string, GitFile>; directories: Set<string> }

function object(value: unknown): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RemoteError('IO_ERROR', 'GitHub returned invalid metadata.');
  return value as JsonObject;
}

function sha(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/i.test(value)) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid Git object revision.');
  return value.toLowerCase();
}

function safeError(error: unknown): RemoteError {
  return error instanceof RemoteError ? error : new RemoteError('IO_ERROR', 'The GitHub request failed. Provider details and credentials are not exposed.');
}

function blobHash(data: Buffer): string {
  return createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

/** REST Git commits are atomic batches, but fast-forward checks are not exact head CAS. */
class GithubFileSystem implements RemoteFileSystem {
  readonly kind = 'github' as const;
  readonly capabilities = Object.freeze({ conditionalWrites: false, atomicBatch: true });
  private readonly prefix: string;
  private readonly repositoryPath: string;
  private readonly branchPath: string;
  private readonly shutdown = new AbortController();
  private snapshot: Snapshot | undefined;
  private closed = false;

  constructor(
    private readonly definition: GithubDefinition,
    private readonly credential: GithubCredential,
    private readonly limits: RemoteLimits,
    private readonly api: URL,
    private readonly fetcher: typeof fetch,
  ) {
    this.prefix = normalizeRemotePrefix(definition.prefix);
    this.repositoryPath = `repos/${encodeURIComponent(definition.owner)}/${encodeURIComponent(definition.repo)}/git/`;
    this.branchPath = `heads/${encodeURIComponent(definition.branch)}`;
  }

  private async run<T>(external: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed) throw new RemoteError('IO_ERROR', 'The remote connection is closed.');
    checkCancelled(external);
    const deadline = new AbortController();
    const signal = AbortSignal.any([deadline.signal, this.shutdown.signal, ...(external ? [external] : [])]);
    const timer = setTimeout(() => deadline.abort(), this.limits.timeoutMs);
    let listener: (() => void) | undefined;
    try {
      return await Promise.race([
        operation(signal),
        new Promise<never>((_, reject) => {
          listener = () => reject(external?.aborted ? abortError(external, 'The remote operation was cancelled.') : new RemoteError('IO_ERROR', 'The GitHub operation timed out or the connection closed.'));
          signal.addEventListener('abort', listener, { once: true });
          if (signal.aborted) listener();
        }),
      ]);
    } catch (error) {
      if (signal.aborted) throw external?.aborted ? abortError(external, 'The remote operation was cancelled.') : new RemoteError('IO_ERROR', 'The GitHub operation timed out or the connection closed.');
      throw safeError(error);
    } finally {
      clearTimeout(timer);
      if (listener) signal.removeEventListener('abort', listener);
    }
  }

  private async responseBytes(response: Response, maximum: number, signal: AbortSignal): Promise<Buffer> {
    const advertised = response.headers.get('content-length');
    if (advertised !== null && (!/^\d+$/.test(advertised) || Number(advertised) > maximum)) {
      void response.body?.cancel().catch(() => {});
      throw new RemoteError('LIMIT_EXCEEDED', 'The GitHub response exceeds the configured byte limit.');
    }
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for (;;) {
        checkCancelled(signal);
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > maximum) throw new RemoteError('LIMIT_EXCEEDED', 'The GitHub response exceeds the configured byte limit.');
        chunks.push(Buffer.from(chunk.value));
      }
      checkCancelled(signal);
      return Buffer.concat(chunks, length);
    } finally {
      signal.removeEventListener('abort', cancel);
      cancel();
    }
  }

  private async request(route: string, signal: AbortSignal, options: {
    method?: 'GET' | 'POST' | 'PATCH'; body?: JsonObject; raw?: boolean; existingBranch?: boolean;
  } = {}): Promise<Buffer | JsonObject> {
    checkCancelled(signal);
    const url = new URL(this.repositoryPath + route, this.api);
    if (url.origin !== this.api.origin || !url.pathname.startsWith(this.api.pathname)) {
      throw new RemoteError('ACCESS_DENIED', 'The GitHub request escaped the configured API endpoint.');
    }
    const response = await this.fetcher(url, {
      method: options.method ?? 'GET',
      headers: {
        Accept: options.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        Authorization: `Bearer ${this.credential.token}`,
        'X-GitHub-Api-Version': API_VERSION,
        'User-Agent': `Remote-MCP/${metadata.version}`,
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      redirect: 'error', signal,
    });
    if (response.url && new URL(response.url).origin !== this.api.origin) {
      void response.body?.cancel().catch(() => {});
      throw new RemoteError('ACCESS_DENIED', 'A GitHub response changed the configured API origin.');
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new RemoteError('ACCESS_DENIED', 'GitHub denied the configured token or repository permission.');
      if (options.existingBranch && (response.status === 404 || response.status === 409)) throw new RemoteError('NOT_SUPPORTED', 'GitHub requires an existing repository branch with an initial commit.');
      if (response.status === 404) throw new RemoteError('NOT_FOUND', 'The GitHub repository or Git object was not found.');
      if (response.status === 409 || response.status === 412 || response.status === 422) throw new RemoteError('CONFLICT', 'GitHub rejected the change or the branch moved. Refresh before retrying.');
      if (response.status >= 300 && response.status < 400) throw new RemoteError('NOT_SUPPORTED', 'GitHub API redirects are refused. Configure the final API endpoint.');
      throw new RemoteError('IO_ERROR', 'The GitHub request failed. Provider response details are not exposed.');
    }
    const bytes = await this.responseBytes(response, options.raw ? this.limits.maxFileBytes : MAX_METADATA_BYTES, signal);
    if (options.raw) return bytes;
    let data: unknown;
    try { data = JSON.parse(bytes.toString('utf8')); } catch { throw new RemoteError('IO_ERROR', 'GitHub returned invalid JSON metadata.'); }
    return object(data);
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
    this.closed = true;
    this.shutdown.abort();
  }
}

export async function connectGithub(definition: GithubDefinition, credential: GithubCredential, limits: RemoteLimits, options: { fetch?: typeof fetch } = {}): Promise<RemoteFileSystem> {
  if (definition.type !== 'github' || credential.type !== 'github'
    || !/^[A-Za-z0-9_.-]+$/.test(definition.owner) || !/^[A-Za-z0-9_.-]+$/.test(definition.repo)
    || definition.owner.length > 100 || definition.repo.length > 100) throw new RemoteError('INVALID_CONFIG', 'Invalid GitHub repository configuration.');
  const branch = definition.branch;
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 1_024 || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.')
    || /(^|\/)\.|\.lock($|\/)|\.\.|[~^:?*\[\]\\\x00-\x20\x7f]|@\{|\/\//.test(branch)) throw new RemoteError('INVALID_CONFIG', 'Configure a valid existing GitHub branch name.');
  normalizeRemotePrefix(definition.prefix);
  if (typeof credential.token !== 'string' || credential.token.length === 0 || credential.token.length > 8_192 || /[\x00-\x20\x7f]/.test(credential.token)) throw new RemoteError('INVALID_CONFIG', 'The GitHub credential must contain a valid token.');
  let api: URL;
  try { api = new URL(definition.apiUrl ?? 'https://api.github.com'); } catch { throw new RemoteError('INVALID_CONFIG', 'The GitHub API endpoint must be an absolute URL.'); }
  if (api.username || api.password || api.search || api.hash || (api.protocol !== 'https:' && !(definition.allowInsecure && api.protocol === 'http:'))) throw new RemoteError('INVALID_CONFIG', 'GitHub requires HTTPS without embedded credentials; HTTP requires explicit operator opt-in.');
  if (!api.pathname.endsWith('/')) api.pathname += '/';
  return new GithubFileSystem(definition, credential, limits, api, options.fetch ?? fetch);
}
