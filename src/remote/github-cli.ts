import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { errorCode, RemoteError } from '../errors.js';
import { helperEnvironment, runHelper, type HelperRunner } from '../subprocess.js';

/**
 * GitHub CLI discovery and invocation. gh is located at runtime in absolute PATH entries and well-known install
 * directories (desktop MCP hosts often start servers with a reduced PATH), never in the working directory or in a
 * directory that MCP tools may write. Only a genuinely absent gh allows the HTTP API transport to be used instead.
 */
export interface GithubCliPolicy {
  /** Operator-configured absolute path to gh; when set, no search takes place. */
  readonly configuredPath?: string;
  /** Approved roots, project directories and the Remote MCP home: a gh found inside them is never run. */
  readonly untrustedDirectories: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Test seams; production uses the real helper runner and well-known directories. */
  readonly run?: HelperRunner;
  readonly searchDirectories?: readonly string[];
}

export type GithubCliLocation =
  | { readonly state: 'absent'; readonly searched: number }
  | { readonly state: 'found'; readonly executable: string; readonly source: 'configured' | 'search' };

export const MINIMUM_GH_VERSION = '2.40.0';
const VERSION_TIMEOUT_MS = 10_000;
const AUTH_TIMEOUT_MS = 30_000;

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function wellKnownDirectories(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  switch (platform) {
    case 'darwin': return ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin'];
    case 'win32': {
      const join = path.win32.join;
      return [
        env.ProgramFiles && join(env.ProgramFiles, 'GitHub CLI'), env['ProgramFiles(x86)'] && join(env['ProgramFiles(x86)'], 'GitHub CLI'),
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'GitHub CLI'), env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
        env.ProgramData && join(env.ProgramData, 'chocolatey', 'bin'), env.USERPROFILE && join(env.USERPROFILE, 'scoop', 'shims'),
      ].filter((item): item is string => typeof item === 'string');
    }
    default: return ['/usr/bin', '/usr/local/bin', '/snap/bin', '/home/linuxbrew/.linuxbrew/bin', path.join(home, '.local', 'bin')];
  }
}

function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const key = platform === 'win32' ? Object.keys(env).find(name => name.toUpperCase() === 'PATH') : 'PATH';
  const value = key === undefined ? undefined : env[key];
  if (!value) return [];
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  // Relative entries (including empty ones, which mean the working directory) are never searched.
  return value.split(platform === 'win32' ? ';' : ':').map(entry => entry.replace(/^"(.*)"$/u, '$1')).filter(entry => entry.length > 0 && pathApi.isAbsolute(entry) && !entry.includes('\0'));
}

type Verdict =
  | { readonly state: 'missing' }
  | { readonly state: 'broken'; readonly reason: string }
  | { readonly state: 'untrusted'; readonly reason: string }
  | { readonly state: 'ok'; readonly resolved: string };

/** Install locations whose default ACLs let only administrators, SYSTEM or the current user change programs. */
function windowsTrustedRoots(env: NodeJS.ProcessEnv): string[] {
  const join = path.win32.join;
  return [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.SystemRoot, env.LOCALAPPDATA, env.USERPROFILE,
    env.ProgramData && join(env.ProgramData, 'chocolatey')]
    .filter((item): item is string => typeof item === 'string' && path.win32.isAbsolute(item) && !item.startsWith('\\\\'));
}

/**
 * Safe-path rule for POSIX, after OpenSSH: a file or directory, and every directory above it, belongs to root or this
 * user, and only trusted principals can modify it. Group write is accepted for root's group, macOS's admin group
 * (whose members can already become root; Homebrew's default) and this user's own primary group. A sticky directory
 * such as /tmp is accepted, because other users cannot rename or remove entries they do not own there.
 */
async function unsafePosixPath(target: string, platform: NodeJS.Platform): Promise<string | undefined> {
  const uid = process.getuid?.();
  const trustedGroups = new Set([0, process.getgid?.(), ...(platform === 'darwin' ? [80] : [])]);
  for (let current = target; ; current = path.dirname(current)) {
    const entry = await stat(current);
    const sticky = entry.isDirectory() && (entry.mode & 0o1000) !== 0;
    if (entry.uid !== 0 && entry.uid !== uid) return `${current} belongs to another user`;
    if (!sticky && ((entry.mode & 0o002) !== 0 || ((entry.mode & 0o020) !== 0 && !trustedGroups.has(entry.gid)))) {
      return `other users can modify ${current}`;
    }
    if (path.dirname(current) === current) return undefined;
  }
}

async function trustedExecutable(candidate: string, policy: GithubCliPolicy, platform: NodeJS.Platform): Promise<Verdict> {
  // Only a name that does not exist means "not installed here"; anything present but unusable is reported.
  try { await lstat(candidate); }
  catch (error) {
    // An unreadable directory cannot provide a program either, exactly as when a shell searches PATH.
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(errorCode(error) ?? '')) return { state: 'missing' };
    throw error;
  }
  let resolved: string;
  try { resolved = await realpath(candidate); }
  catch { return { state: 'broken', reason: 'it is a dangling or looping symbolic link' }; }
  const info = await stat(resolved);
  if (!info.isFile()) return { state: 'broken', reason: 'it is not a regular file' };
  for (const directory of policy.untrustedDirectories) {
    if (contains(directory, resolved) || contains(directory, path.resolve(candidate))) {
      return { state: 'untrusted', reason: 'it lies inside an approved root, project or the Remote MCP home' };
    }
  }
  if (platform === 'win32') {
    const roots = windowsTrustedRoots(policy.env ?? process.env).map(root => root.toLowerCase());
    const lower = resolved.toLowerCase();
    if (!roots.some(root => contains(root, lower))) {
      return { state: 'untrusted', reason: 'it is outside Program Files, the Windows directory, the user profile and Chocolatey, where Remote MCP cannot verify who may replace it' };
    }
    return { state: 'ok', resolved };
  }
  try { await access(resolved, constants.X_OK); } catch { return { state: 'broken', reason: 'it is not executable' }; }
  // Both the program and the directory holding the name found (where a link could be re-pointed) must be safe.
  const problem = await unsafePosixPath(resolved, platform) ?? await unsafePosixPath(await realpath(path.dirname(candidate)), platform);
  if (problem) return { state: 'untrusted', reason: problem };
  return { state: 'ok', resolved };
}

/**
 * Runtime discovery. Throws when gh exists but must not or cannot be run; returns absent only when no gh exists.
 * The executable returned is the resolved file, so a link re-pointed after the checks is never followed later.
 */
export async function locateGithubCli(policy: GithubCliPolicy): Promise<GithubCliLocation> {
  const platform = policy.platform ?? process.platform;
  const env = policy.env ?? process.env;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (policy.configuredPath !== undefined) {
    if (!pathApi.isAbsolute(policy.configuredPath)) throw new RemoteError('INVALID_CONFIG', 'githubCliPath must be an absolute path to the gh executable.');
    const verdict = await trustedExecutable(policy.configuredPath, policy, platform);
    if (verdict.state === 'missing') throw new RemoteError('INVALID_CONFIG', 'The configured githubCliPath does not name an existing executable file. Correct it or remove the setting; Remote MCP does not fall back to the HTTP API for a configured GitHub CLI.');
    if (verdict.state === 'broken') throw new RemoteError('NOT_SUPPORTED', `The configured githubCliPath cannot be run: ${verdict.reason}. Reinstall GitHub CLI or correct the setting.`);
    if (verdict.state === 'untrusted') throw new RemoteError('ACCESS_DENIED', `The configured githubCliPath is not run because ${verdict.reason}. Install GitHub CLI in a location only you or administrators can change.`);
    return { state: 'found', executable: verdict.resolved, source: 'configured' };
  }
  const name = platform === 'win32' ? 'gh.exe' : 'gh';
  const directories = [...new Set([...pathEntries(env, platform), ...(policy.searchDirectories ?? wellKnownDirectories(platform, env))])];
  let refusal: { readonly state: 'broken' | 'untrusted'; readonly reason: string; readonly candidate: string } | undefined;
  for (const directory of directories) {
    const candidate = pathApi.join(directory, name);
    const verdict = await trustedExecutable(candidate, policy, platform);
    // Like a shell, the first usable gh wins; one that exists but is unusable is reported if nothing else is found.
    if (verdict.state === 'ok') return { state: 'found', executable: verdict.resolved, source: 'search' };
    if (verdict.state !== 'missing') refusal ??= { ...verdict, candidate };
  }
  if (refusal?.state === 'untrusted') {
    throw new RemoteError('ACCESS_DENIED', `GitHub CLI was found at ${refusal.candidate}, but it is not run because ${refusal.reason}. Install GitHub CLI in a location only you or administrators can change, or set githubCliPath to such an executable.`);
  }
  if (refusal?.state === 'broken') {
    throw new RemoteError('NOT_SUPPORTED', `GitHub CLI was found at ${refusal.candidate}, but it cannot be run: ${refusal.reason}. Reinstall or repair GitHub CLI; Remote MCP does not switch to the HTTP API while a gh installation is present.`);
  }
  return { state: 'absent', searched: directories.length };
}

/** GitHub CLI's documented hosts: github.com and GHE.com use GH_TOKEN; GitHub Enterprise Server uses GH_ENTERPRISE_TOKEN. */
export interface GithubHost { readonly hostname: string; readonly enterpriseServer: boolean }

/** Maps the configured REST endpoint to a gh hostname; undefined when gh cannot address that endpoint. */
export function githubCliHost(api: URL): GithubHost | undefined {
  if (api.protocol !== 'https:' || api.port !== '' || api.username || api.password || api.search || api.hash) return undefined;
  const hostname = api.hostname.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u.test(hostname) || hostname.includes('..')) return undefined;
  if (hostname === 'api.github.com' && api.pathname === '/') return { hostname: 'github.com', enterpriseServer: false };
  const tenant = /^api\.([a-z0-9-]+)\.ghe\.com$/u.exec(hostname);
  if (tenant && api.pathname === '/') return { hostname: `${tenant[1]}.ghe.com`, enterpriseServer: false };
  if (api.pathname === '/api/v3/' && hostname !== 'github.com' && hostname !== 'api.github.com') return { hostname, enterpriseServer: true };
  return undefined;
}

/** gh runs with a constructed environment: inherited tokens, hosts, debugging, pagers and editors never reach it. */
export function githubCliEnvironment(policy: GithubCliPolicy, host: GithubHost, token?: string): Record<string, string> {
  const platform = policy.platform ?? process.platform;
  const source = policy.env ?? process.env;
  const systemRoot = source.SystemRoot ?? source.SYSTEMROOT ?? 'C:\\Windows';
  const env = helperEnvironment(source, [
    'HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'SystemRoot', 'WINDIR',
    'TEMP', 'TMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS', 'GH_CONFIG_DIR', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy',
    'ALL_PROXY', 'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  ], {
    PATH: platform === 'win32' ? `${systemRoot}\\System32;${systemRoot}` : '/usr/bin:/bin:/usr/sbin:/sbin',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1',
    NO_COLOR: '1', CLICOLOR: '0', TERM: 'dumb', LC_ALL: 'C',
  });
  if (token !== undefined) env[host.enterpriseServer ? 'GH_ENTERPRISE_TOKEN' : 'GH_TOKEN'] = token;
  return env;
}

const versionCache = new Map<string, string>();

function parseVersion(text: string): [number, number, number] | undefined {
  const match = /^gh version (\d+)\.(\d+)\.(\d+)/mu.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function atLeast(version: readonly number[], minimum: string): boolean {
  const bound = minimum.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if ((version[index] ?? 0) !== (bound[index] ?? 0)) return (version[index] ?? 0) > (bound[index] ?? 0);
  }
  return true;
}

/** gh --version, cached per executable identity. Broken or old installations fail instead of falling back. */
export async function githubCliVersion(executable: string, policy: GithubCliPolicy, signal?: AbortSignal): Promise<string> {
  const info = await stat(executable).catch(() => undefined);
  const cacheKey = `${executable}\0${info?.size ?? ''}\0${info?.mtimeMs ?? ''}`;
  const cached = versionCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const env = githubCliEnvironment(policy, { hostname: 'github.com', enterpriseServer: false });
  const result = await (policy.run ?? runHelper)(executable, ['--version'], { env, timeoutMs: VERSION_TIMEOUT_MS, maxStdout: 4_096, ...(signal ? { signal } : {}) })
    .catch((error: unknown) => { throw error instanceof RemoteError && error.code === 'CANCELLED' ? error : new RemoteError('NOT_SUPPORTED', 'The installed GitHub CLI could not be run. Repair or reinstall it, or set githubCliPath; Remote MCP does not switch transports for a broken gh.'); });
  const version = result.code === 0 ? parseVersion(result.stdout.toString('utf8')) : undefined;
  if (!version) throw new RemoteError('NOT_SUPPORTED', 'The installed GitHub CLI did not report a usable version. Repair or reinstall it; Remote MCP does not switch transports for a broken gh.');
  if (!atLeast(version, MINIMUM_GH_VERSION)) throw new RemoteError('NOT_SUPPORTED', `GitHub CLI ${version.join('.')} is too old; Remote MCP requires ${MINIMUM_GH_VERSION} or newer. Upgrade gh.`);
  const text = version.join('.');
  if (versionCache.size > 16) versionCache.clear();
  versionCache.set(cacheKey, text);
  return text;
}

export interface GithubCliResponse { readonly status: number; readonly headers: ReadonlyMap<string, string>; readonly body: Buffer }

/** Parses `gh api --include` output: an HTTP status line, header lines and a blank line, then the raw body bytes. */
export function parseIncludedResponse(output: Buffer): GithubCliResponse | undefined {
  let offset = 0;
  const line = (): string | undefined => {
    const end = output.indexOf(0x0a, offset);
    if (end < 0 || end - offset > 65_536) return undefined;
    const text = output.subarray(offset, end).toString('latin1').replace(/\r$/u, '');
    offset = end + 1;
    return text;
  };
  const statusLine = line();
  const status = statusLine === undefined ? undefined : /^HTTP\/\d(?:\.\d)? (\d{3})(?: |$)/u.exec(statusLine);
  if (!status) return undefined;
  const headers = new Map<string, string>();
  for (let count = 0; ; count++) {
    if (count > 512) return undefined;
    const header = line();
    if (header === undefined) return undefined;
    if (header === '') break;
    const separator = header.indexOf(':');
    if (separator <= 0) return undefined;
    headers.set(header.slice(0, separator).trim().toLowerCase(), header.slice(separator + 1).trim());
  }
  return { status: Number(status[1]), headers, body: output.subarray(offset) };
}

const REPOSITORY = 'repos\\/[A-Za-z0-9_.-]{1,100}\\/[A-Za-z0-9_.-]{1,100}\\/';
/** The Git database (branch deployer) and release (release deployer) endpoints Remote MCP calls, and nothing else. */
const API_PATH = new RegExp(`^(?:user|${REPOSITORY}(?:git\\/[A-Za-z0-9_.%/-]{1,2048}(?:\\?recursive=1)?`
  + '|releases(?:\\?per_page=100&page=\\d{1,4}|\\/tags\\/[A-Za-z0-9_.%-]{1,1024}|\\/\\d{1,20}\\/assets\\?per_page=100&page=\\d{1,4}|\\/assets\\/\\d{1,20})?))$', 'u');
const UPLOAD_PATH = new RegExp(`^${REPOSITORY}releases\\/\\d{1,20}\\/assets\\?name=[A-Za-z0-9._-]{1,255}$`, 'u');
const ACCEPT = new Set(['application/vnd.github+json', 'application/vnd.github.raw+json', 'application/octet-stream']);
const CONTENT_TYPES = new Set(['application/json', 'application/octet-stream']);

/** Where gh uploads release assets for a host; gh attaches that host's login to it and to nothing else. */
export function githubCliUploadsRoot(host: GithubHost): string {
  return host.enterpriseServer ? `https://${host.hostname}/api/uploads/` : `https://uploads.${host.hostname}/`;
}

export interface GithubCliRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly accept: string;
  readonly contentType?: string;
  /** The path is relative to the host's release-upload root and is sent as an absolute URL built from the host. */
  readonly upload?: boolean;
  readonly apiVersion: string;
  readonly body?: Buffer;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/**
 * One gh api call. Arguments are fixed flags plus a validated API path after `--`; bodies travel through stdin.
 * Asset downloads follow GitHub's redirect to its storage host inside gh, which sends no login across hosts.
 */
export async function githubCliRequest(executable: string, policy: GithubCliPolicy, host: GithubHost, token: string | undefined, request: GithubCliRequest): Promise<GithubCliResponse> {
  const contentType = request.body === undefined ? undefined : request.contentType ?? 'application/json';
  if (!(request.upload ? UPLOAD_PATH : API_PATH).test(request.path) || request.path.includes('..') || !ACCEPT.has(request.accept)
    || (contentType !== undefined && !CONTENT_TYPES.has(contentType)) || !/^\d{4}-\d{2}-\d{2}$/u.test(request.apiVersion)) {
    throw new RemoteError('INVALID_ARGUMENT', 'Refusing an unexpected GitHub CLI request.');
  }
  const operand = request.upload ? githubCliUploadsRoot(host) + request.path : request.path;
  const args = ['api', '--hostname', host.hostname, '--method', request.method, '--include',
    '-H', `Accept: ${request.accept}`, '-H', `X-GitHub-Api-Version: ${request.apiVersion}`,
    ...(contentType === undefined ? [] : ['-H', `Content-Type: ${contentType}`, '--input', '-']), '--', operand];
  const result = await (policy.run ?? runHelper)(executable, args, {
    env: githubCliEnvironment(policy, host, token), timeoutMs: request.timeoutMs, maxStdout: request.maxBytes + 262_144,
    ...(request.body === undefined ? {} : { stdin: request.body }), ...(request.signal ? { signal: request.signal } : {}),
  });
  const response = parseIncludedResponse(result.stdout);
  if (response) return response;
  result.stdout.fill(0);
  if (result.code === 4) throw new RemoteError('ACCESS_DENIED', `GitHub CLI is not authenticated for ${host.hostname}. Run: gh auth login --hostname ${host.hostname}`);
  if (/could not resolve|no such host|dial tcp|connection refused|connection reset|i\/o timeout|timeout|tls|x509|certificate|network is unreachable|proxy/iu.test(result.stderr)) {
    throw new RemoteError('IO_ERROR', `GitHub CLI could not reach ${host.hostname}. Check the network connection, proxy settings and certificates, then retry.`);
  }
  throw new RemoteError('IO_ERROR', 'The GitHub CLI request failed without a usable HTTP response. Provider details are not exposed.');
}

/** `gh auth status --hostname HOST --active`: verifies the identity gh will use, without displaying any token. */
export async function githubCliAuthStatus(executable: string, policy: GithubCliPolicy, host: GithubHost, token: string | undefined, signal?: AbortSignal): Promise<void> {
  const result = await (policy.run ?? runHelper)(executable, ['auth', 'status', '--hostname', host.hostname, '--active'], {
    env: githubCliEnvironment(policy, host, token), timeoutMs: AUTH_TIMEOUT_MS, maxStdout: 65_536, ...(signal ? { signal } : {}),
  });
  result.stdout.fill(0);
  if (result.code === 0) return;
  if (result.code === 1) {
    throw new RemoteError('ACCESS_DENIED', token === undefined
      ? `GitHub CLI has no working login for ${host.hostname}. Run: gh auth login --hostname ${host.hostname} (Remote MCP never logs in, switches accounts or changes gh configuration).`
      : `GitHub CLI rejected the configured credential for ${host.hostname}. Replace it with remote-mcp credential set, or remove the credential reference to use gh's own login.`);
  }
  throw new RemoteError('NOT_SUPPORTED', 'GitHub CLI could not report its authentication status. Repair or upgrade gh; Remote MCP does not switch transports for a broken gh.');
}
