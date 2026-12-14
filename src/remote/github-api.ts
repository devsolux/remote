import metadata from '../../package.json' with { type: 'json' };
import { abortError, checkCancelled, RemoteError } from '../errors.js';
import { githubCliAuthStatus, githubCliRequest, githubCliVersion, type GithubCliPolicy, type GithubHost } from './github-cli.js';
import { identityDigest } from './identity.js';
import type { GithubCredential, RemoteLimits } from './types.js';

/**
 * GitHub REST plumbing shared by the branch deployer (github.ts) and the release deployer (github-release.ts): the
 * two transports, deadlines and cancellation, bounded rate-limit retries and sanitized status errors.
 */
export const API_VERSION = '2026-03-10';
export const MAX_METADATA_BYTES = 8 * 1_024 * 1_024;
const MAX_RATE_LIMIT_WAIT_MS = 30_000;
const MAX_RATE_LIMIT_RETRIES = 2;
export type JsonObject = Record<string, unknown>;

export interface GithubRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path relative to the configured API root (or, with upload, the release-upload root), without a leading slash. */
  readonly path: string;
  /** application/octet-stream downloads release assets; GitHub answers with a redirect to its storage host. */
  readonly accept: 'application/vnd.github+json' | 'application/vnd.github.raw+json' | 'application/octet-stream';
  readonly body?: Buffer;
  /** Defaults to application/json when a body is present. */
  readonly contentType?: 'application/json' | 'application/octet-stream';
  /** Address the release-upload root (uploads.github.com, uploads.TENANT.ghe.com or /api/uploads/ on GHES). */
  readonly upload?: boolean;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
}

export interface GithubResponse {
  readonly status: number;
  readonly headers: ReadonlyMap<string, string>;
  /** Successful bodies only; error bodies are discarded unread or never interpreted. */
  readonly body: Buffer;
}

/**
 * The only difference between GitHub CLI and HTTP API operation. Repository snapshots, blob verification, commit
 * construction, branch publication and release assets stay in the deployers and are identical for both transports.
 */
export interface GithubTransport {
  readonly kind: 'cli' | 'api';
  readonly identity: string;
  request(request: GithubRequest): Promise<GithubResponse>;
}

export function object(value: unknown): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RemoteError('IO_ERROR', 'GitHub returned invalid metadata.');
  return value as JsonObject;
}

export function parseJson(body: Buffer): unknown {
  try { return JSON.parse(body.toString('utf8')); } catch { throw new RemoteError('IO_ERROR', 'GitHub returned invalid JSON metadata.'); }
}

/** git check-ref-format rules for one branch or tag name, as GitHub accepts it in REST paths. */
export function gitRefName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && value !== '@' && !value.startsWith('-')
    && !/[\x00-\x20\x7f~^:?*[\]\\]|\.\.|@\{|\/\/|^\/|\/$|\.$/u.test(value)
    && value.split('/').every(segment => segment !== '' && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

export function safeError(error: unknown): RemoteError {
  return error instanceof RemoteError ? error : new RemoteError('IO_ERROR', 'The GitHub request failed. Provider details and credentials are not exposed.');
}

/**
 * The release-upload root for a REST endpoint, derived from the endpoint and never taken from a response:
 * api.github.com → uploads.github.com, api.TENANT.ghe.com → uploads.TENANT.ghe.com, HOST/api/v3/ → HOST/api/uploads/.
 */
export function githubUploadsRoot(api: URL): URL | undefined {
  const hostname = api.hostname.toLowerCase();
  if (hostname === 'api.github.com' && api.pathname === '/') return new URL(`${api.protocol}//uploads.github.com/`);
  const tenant = /^api\.([a-z0-9-]+)\.ghe\.com$/u.exec(hostname);
  if (tenant && api.pathname === '/') return new URL(`${api.protocol}//uploads.${tenant[1]}.ghe.com/`);
  if (api.pathname === '/api/v3/') return new URL('/api/uploads/', api);
  return undefined;
}

/** Deadlines, cancellation and bounded rate-limit retries for one connection, shared by both deployers. */
export class GithubSession {
  private readonly shutdown = new AbortController();
  private closed = false;

  constructor(readonly transport: GithubTransport, readonly limits: RemoteLimits) {}

  async run<T>(external: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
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

  /**
   * One request. Rate limits are retried a bounded number of times, and only when the caller marks the request
   * retryable (reads and content-addressed object creation); writes whose outcome is uncertain never are.
   * Returns 2xx responses and the statuses listed in tolerate; any other status becomes failure(status).
   */
  async send(request: Omit<GithubRequest, 'signal' | 'maxBytes'> & { readonly maxBytes?: number }, signal: AbortSignal, options: {
    readonly retryable: boolean; readonly failure: (status: number) => RemoteError; readonly tolerate?: readonly number[]; readonly notRetried: string;
  }): Promise<GithubResponse> {
    for (let attempt = 0; ; attempt++) {
      checkCancelled(signal);
      const response = await this.transport.request({ ...request, maxBytes: request.maxBytes ?? MAX_METADATA_BYTES, signal });
      if ((response.status >= 200 && response.status < 300) || options.tolerate?.includes(response.status)) return response;
      const wait = rateLimitWait(response);
      if (wait !== undefined) {
        if (!options.retryable || attempt >= MAX_RATE_LIMIT_RETRIES || wait > MAX_RATE_LIMIT_WAIT_MS) {
          throw new RemoteError('IO_ERROR', `GitHub rate limiting refused the request${wait === Infinity ? '' : `; retry in about ${Math.max(1, Math.ceil(wait / 1_000))} seconds`}. ${options.notRetried}`);
        }
        await delay(wait, signal);
        continue;
      }
      throw options.failure(response.status);
    }
  }

  close(): void {
    this.closed = true;
    this.shutdown.abort();
  }
}

export function header(response: GithubResponse, name: string): string | undefined { return response.headers.get(name); }

/** Milliseconds to wait for a rate limit, Infinity when the reset is unknown, or undefined for other failures. */
export function rateLimitWait(response: GithubResponse): number | undefined {
  if (response.status !== 403 && response.status !== 429) return undefined;
  const retryAfter = header(response, 'retry-after');
  const remaining = header(response, 'x-ratelimit-remaining');
  if (retryAfter !== undefined && /^\d{1,6}$/u.test(retryAfter)) return Number(retryAfter) * 1_000;
  if (remaining === '0') {
    const reset = header(response, 'x-ratelimit-reset');
    return reset !== undefined && /^\d{1,12}$/u.test(reset) ? Math.max(0, Number(reset) * 1_000 - Date.now()) : Infinity;
  }
  // A 429 is always a rate limit; a 403 without rate-limit headers is a permission failure.
  return response.status === 429 ? Infinity : undefined;
}

export function statusError(status: number, existingBranch: boolean): RemoteError {
  if (status === 401) return new RemoteError('ACCESS_DENIED', 'GitHub rejected the authentication. Check gh auth status or replace the configured credential.');
  if (status === 403) return new RemoteError('ACCESS_DENIED', 'GitHub denied repository permission, or a branch protection or repository rule refused the change.');
  if (existingBranch && (status === 404 || status === 409)) return new RemoteError('NOT_SUPPORTED', 'GitHub requires an existing repository branch with an initial commit.');
  if (status === 404) return new RemoteError('NOT_FOUND', 'The GitHub repository or Git object was not found, or the identity cannot see it.');
  if (status === 409 || status === 412 || status === 422) return new RemoteError('CONFLICT', 'GitHub rejected the change or the branch moved. Refresh before retrying.');
  if (status >= 300 && status < 400) return new RemoteError('NOT_SUPPORTED', 'GitHub API redirects are refused. Configure the final API endpoint.');
  return new RemoteError('IO_ERROR', 'The GitHub request failed. Provider response details are not exposed.');
}

export async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  checkCancelled(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, milliseconds);
    const abort = () => { clearTimeout(timer); reject(abortError(signal, 'The remote operation was cancelled.')); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function boundedBody(response: Response, maximum: number, signal: AbortSignal): Promise<Buffer> {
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

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * The original HTTP implementation: a bearer token sent only to the configured API origin (and, for release uploads,
 * to the upload root derived from it), never redirected. Release asset downloads are the one redirect followed: GitHub
 * answers with a signed storage URL, which is fetched once, over HTTPS, without the token.
 */
export function httpTransport(api: URL, credential: GithubCredential, fetcher: typeof fetch = fetch): GithubTransport {
  const uploads = githubUploadsRoot(api);
  const userAgent = `Remote-MCP/${metadata.version}`;
  const headersOf = (response: Response) => {
    const headers = new Map<string, string>();
    response.headers.forEach((value, name) => headers.set(name.toLowerCase(), value));
    return headers;
  };
  const finish = async (response: Response, request: GithubRequest): Promise<GithubResponse> => {
    const headers = headersOf(response);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { status: response.status, headers, body: Buffer.alloc(0) };
    }
    return { status: response.status, headers, body: await boundedBody(response, request.maxBytes, request.signal) };
  };
  return {
    kind: 'api',
    identity: `api:${api.origin}${api.pathname}:${identityDigest('github-token', credential.token)}`,
    async request(request) {
      checkCancelled(request.signal);
      const root = request.upload ? uploads : api;
      if (root === undefined) throw new RemoteError('NOT_SUPPORTED', 'This GitHub endpoint has no known release-upload address. Use github.com, a GHE.com tenant or a GitHub Enterprise Server /api/v3/ endpoint.');
      const url = new URL(request.path, root);
      if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) throw new RemoteError('ACCESS_DENIED', 'The GitHub request escaped the configured API endpoint.');
      const download = request.method === 'GET' && request.accept === 'application/octet-stream';
      const response = await fetcher(url, {
        method: request.method,
        headers: {
          Accept: request.accept, Authorization: `Bearer ${credential.token}`, 'X-GitHub-Api-Version': API_VERSION, 'User-Agent': userAgent,
          ...(request.body === undefined ? {} : { 'Content-Type': request.contentType ?? 'application/json' }),
        },
        ...(request.body === undefined ? {} : { body: request.contentType === 'application/octet-stream' ? new Uint8Array(request.body) : request.body.toString('utf8') }),
        redirect: download ? 'manual' : 'error', signal: request.signal,
      });
      if (response.url && new URL(response.url).origin !== root.origin) {
        void response.body?.cancel().catch(() => {});
        throw new RemoteError('ACCESS_DENIED', 'A GitHub response changed the configured API origin.');
      }
      if (!download || !REDIRECTS.has(response.status)) return finish(response, request);
      void response.body?.cancel().catch(() => {});
      let target: URL;
      try { target = new URL(response.headers.get('location') ?? '', url); } catch { throw new RemoteError('IO_ERROR', 'GitHub returned an invalid asset download location.'); }
      if ((target.protocol !== 'https:' && !(api.protocol === 'http:' && target.protocol === 'http:')) || target.username || target.password) {
        throw new RemoteError('ACCESS_DENIED', 'GitHub redirected an asset download to a non-HTTPS or credential-bearing address.');
      }
      // The storage URL is pre-signed: the token is never sent to it, and further redirects are refused.
      const stored = await fetcher(target, { method: 'GET', headers: { Accept: 'application/octet-stream', 'User-Agent': userAgent }, redirect: 'error', signal: request.signal });
      return finish(stored, request);
    },
  };
}

/** GitHub CLI transport: gh's own login (or an explicitly configured token, passed only to the gh child) and gh api. */
export async function cliTransport(executable: string, policy: GithubCliPolicy, host: GithubHost, credential: GithubCredential | undefined, limits: RemoteLimits, signal?: AbortSignal): Promise<GithubTransport> {
  await githubCliVersion(executable, policy, signal);
  const token = credential?.token;
  await githubCliAuthStatus(executable, policy, host, token, signal);
  const request: GithubTransport['request'] = async input => githubCliRequest(executable, policy, host, token, {
    method: input.method, path: input.path, accept: input.accept, apiVersion: API_VERSION, maxBytes: input.maxBytes,
    timeoutMs: limits.timeoutMs, signal: input.signal, ...(input.body === undefined ? {} : { body: input.body }),
    ...(input.contentType === undefined ? {} : { contentType: input.contentType }), ...(input.upload ? { upload: true } : {}),
  });
  let identity: string;
  if (token !== undefined) identity = `cli:${host.hostname}:token:${identityDigest('github-token', token)}`;
  else {
    // The account gh will act as. A change between preview and apply (gh auth switch) invalidates the plan.
    const controller = signal ?? AbortSignal.timeout(limits.timeoutMs);
    const user = await request({ method: 'GET', path: 'user', accept: 'application/vnd.github+json', maxBytes: 1_048_576, signal: controller });
    if (user.status !== 200) throw user.status === 401 ? new RemoteError('ACCESS_DENIED', `GitHub CLI's login for ${host.hostname} was rejected. Run: gh auth login --hostname ${host.hostname}`) : statusError(user.status, false);
    let account: JsonObject;
    try { account = object(JSON.parse(user.body.toString('utf8'))); } catch { throw new RemoteError('IO_ERROR', 'GitHub CLI returned an invalid account description.'); }
    if (typeof account.login !== 'string' || !/^[A-Za-z0-9-]{1,100}(?:\[bot\])?$/u.test(account.login) || typeof account.id !== 'number') throw new RemoteError('IO_ERROR', 'GitHub CLI returned an invalid account description.');
    identity = `cli:${host.hostname}:user:${account.id}:${account.login}`;
  }
  return { kind: 'cli', identity, request };
}

