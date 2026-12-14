import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RemoteError, errorCode } from './errors.js';
import { readPrivateJson, resolveProfilePaths, validateProfileName } from './profile-store.js';
import { gitRefName, githubUploadsRoot } from './remote/github-api.js';
import { githubCliHost } from './remote/github-cli.js';
import { resolvePrivateKeyPath } from './remote/ssh-key-path.js';
import { normalizeRemotePrefix, validateRemoteRoot } from './remote/paths.js';
import type { ProjectDefinition, RemoteDefinition } from './remote/types.js';

export type { ProjectDefinition } from './remote/types.js';

/** Startup-only authority. Tool handlers never receive a mutable policy store. */
export interface RuntimeConfig {
  readonly roots: readonly string[];
  readonly allowWrite: boolean;
  readonly allowExec: boolean;
  readonly maxFileBytes: number;
  readonly maxOutputBytes: number;
  readonly maxProcesses: number;
  readonly maxProcessRuntimeMs: number;
  readonly maxSearchEntries: number;
  readonly maxSearchMs: number;
  readonly maxSyncFiles: number;
  readonly maxSyncBytes: number;
  readonly remoteTimeoutMs: number;
  readonly protectedPaths: readonly string[];
  readonly sensitivePaths: readonly string[];
  readonly configFile: string | null;
  readonly dataDirectory: string;
  /** Operator-configured absolute path to GitHub CLI; null searches PATH and well-known install directories. */
  readonly githubCliPath: string | null;
  readonly remotes: Readonly<Record<string, RemoteDefinition>>;
  readonly projects: Readonly<Record<string, ProjectDefinition>>;
}

/** Persisted operator configuration contains references to credentials, never secrets. */
export interface ConfigDocument {
  readonly roots?: readonly string[];
  readonly allowWrite?: boolean;
  readonly allowExec?: boolean;
  readonly maxFileBytes?: number;
  readonly maxOutputBytes?: number;
  readonly maxProcesses?: number;
  readonly maxProcessRuntimeMs?: number;
  readonly maxSyncFiles?: number;
  readonly maxSyncBytes?: number;
  readonly remoteTimeoutMs?: number;
  readonly githubCliPath?: string;
  readonly remotes?: Readonly<Record<string, RemoteDefinition>>;
  readonly projects?: Readonly<Record<string, ProjectDefinition>>;
}

const configFields: Readonly<Record<string, string>> = Object.freeze({
  roots: 'REMOTE_MCP_ROOTS', allowWrite: 'REMOTE_MCP_ALLOW_WRITE', allowExec: 'REMOTE_MCP_ALLOW_EXEC',
  maxFileBytes: 'REMOTE_MCP_MAX_FILE_BYTES', maxOutputBytes: 'REMOTE_MCP_MAX_OUTPUT_BYTES',
  maxProcesses: 'REMOTE_MCP_MAX_PROCESSES', maxProcessRuntimeMs: 'REMOTE_MCP_MAX_PROCESS_RUNTIME_MS',
  maxSyncFiles: 'REMOTE_MCP_MAX_SYNC_FILES', maxSyncBytes: 'REMOTE_MCP_MAX_SYNC_BYTES', remoteTimeoutMs: 'REMOTE_MCP_REMOTE_TIMEOUT_MS',
});

const keys = new Set([...Object.values(configFields), 'REMOTE_MCP_CONFIG', 'REMOTE_MCP_HOME']);
const controls = /[\u0000-\u001f\u007f]/u;

function booleanValue(env: NodeJS.ProcessEnv, key: string): boolean {
  const value = env[key];
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new RemoteError('INVALID_CONFIG', `${key} must be exactly true or false.`);
}

function integerValue(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const value = env[key];
  if (value === undefined) return fallback;
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    throw new RemoteError('INVALID_CONFIG', `${key} must be an integer between ${min} and ${max}.`);
  }
  return Number(value);
}

function validateEnvironment(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith('REMOTE_MCP_') && !keys.has(key)) {
      throw new RemoteError('INVALID_CONFIG', `Unknown setting ${key}; refusing to ignore a possible policy typo.`);
    }
  }
}

async function canonicalRoots(input: unknown, allowEmpty: boolean): Promise<string[]> {
  if (!Array.isArray(input) || (!allowEmpty && input.length === 0) || input.length > 16) {
    throw new RemoteError('INVALID_CONFIG', `Configure ${allowEmpty ? 'between 0 and 16' : 'between 1 and 16'} approved roots.`);
  }
  const roots: string[] = [];
  for (const root of input) {
    const canonical = await canonicalDirectory(root, 'Every approved root');
    if (!roots.includes(canonical)) roots.push(canonical);
  }
  return roots;
}

async function canonicalDirectory(input: unknown, label: string): Promise<string> {
  if (typeof input !== 'string' || input.includes('\0') || input.length > 4096 || !path.isAbsolute(input)) {
    throw new RemoteError('INVALID_CONFIG', `${label} must be an absolute directory path.`);
  }
  try {
    const canonical = await realpath(input);
    if (!(await stat(canonical)).isDirectory()) throw new Error('not a directory');
    return canonical;
  } catch { throw new RemoteError('INVALID_CONFIG', `${label} must exist and be an accessible directory.`); }
}

async function canonicalPotentialPath(input: string): Promise<string> {
  try { return await realpath(input); }
  catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    const parent = path.dirname(input);
    if (parent === input) throw error;
    return path.join(await canonicalPotentialPath(parent), path.basename(input));
  }
}

function scalarPolicy(env: NodeJS.ProcessEnv) {
  return {
    allowWrite: booleanValue(env, 'REMOTE_MCP_ALLOW_WRITE'),
    allowExec: booleanValue(env, 'REMOTE_MCP_ALLOW_EXEC'),
    maxFileBytes: integerValue(env, 'REMOTE_MCP_MAX_FILE_BYTES', 1_048_576, 1_024, 16_777_216),
    maxOutputBytes: integerValue(env, 'REMOTE_MCP_MAX_OUTPUT_BYTES', 65_536, 1_024, 1_048_576),
    maxProcesses: integerValue(env, 'REMOTE_MCP_MAX_PROCESSES', 8, 1, 32),
    maxProcessRuntimeMs: integerValue(env, 'REMOTE_MCP_MAX_PROCESS_RUNTIME_MS', 300_000, 1_000, 3_600_000),
    maxSyncFiles: integerValue(env, 'REMOTE_MCP_MAX_SYNC_FILES', 2_000, 1, 100_000),
    maxSyncBytes: integerValue(env, 'REMOTE_MCP_MAX_SYNC_BYTES', 67_108_864, 1_024, 536_870_912),
    remoteTimeoutMs: integerValue(env, 'REMOTE_MCP_REMOTE_TIMEOUT_MS', 60_000, 1_000, 600_000),
  };
}

/**
 * Well-known operating-system and provider credential locations. File tools and sync never read or write them, even
 * inside an approved root. This is best-effort location filtering, not secret detection.
 */
export function credentialLocations(env: NodeJS.ProcessEnv, homeDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const locations = [
    ['.ssh'], ['.aws'], ['.gnupg'], ['.netrc'], ['_netrc'], ['.git-credentials'], ['.config', 'gh'], ['.config', 'git', 'credentials'],
    ['.docker', 'config.json'], ['.kube', 'config'], ['.config', 'gcloud'], ['.azure'],
    ['Library', 'Keychains'], ['.local', 'share', 'keyrings'], ['.local', 'share', 'kwalletd'],
  ].map(parts => path.join(homeDir, ...parts));
  const absolute = (value: string | undefined) => typeof value === 'string' && value.length > 0 && !value.includes('\0') && path.isAbsolute(value) ? value : undefined;
  for (const value of [absolute(env.GH_CONFIG_DIR), absolute(env.AWS_SHARED_CREDENTIALS_FILE), absolute(env.AWS_CONFIG_FILE)]) if (value) locations.push(value);
  const xdgConfig = absolute(env.XDG_CONFIG_HOME);
  if (xdgConfig) locations.push(path.join(xdgConfig, 'gh'));
  const xdgData = absolute(env.XDG_DATA_HOME);
  if (xdgData) locations.push(path.join(xdgData, 'keyrings'));
  if (platform === 'win32') {
    const appData = absolute(env.APPDATA); const localAppData = absolute(env.LOCALAPPDATA);
    if (appData) locations.push(path.join(appData, 'GitHub CLI'), path.join(appData, 'Microsoft', 'Credentials'), path.join(appData, 'Microsoft', 'Protect'));
    if (localAppData) locations.push(path.join(localAppData, 'Microsoft', 'Credentials'));
  }
  return [...new Set(locations.map(item => path.resolve(item)))];
}

async function sensitiveLocations(dataDirectory: string, env: NodeJS.ProcessEnv, homeDir: string, extra: readonly string[] = []): Promise<readonly string[]> {
  const items = [dataDirectory, ...credentialLocations(env, homeDir), ...extra];
  const canonical = await Promise.all(items.map(item => canonicalPotentialPath(item).catch(() => item)));
  return Object.freeze([...new Set([...items, ...canonical])]);
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env, _cwd: string = process.cwd(), homeDir: string = os.homedir()): Promise<RuntimeConfig> {
  validateEnvironment(env);
  let requestedRoots: unknown = [];
  if (env.REMOTE_MCP_ROOTS !== undefined) {
    try { requestedRoots = JSON.parse(env.REMOTE_MCP_ROOTS); }
    catch { throw new RemoteError('INVALID_CONFIG', 'REMOTE_MCP_ROOTS must be a JSON array of absolute directory paths.'); }
  }
  const roots = await canonicalRoots(requestedRoots, env.REMOTE_MCP_ROOTS === undefined);
  const { dataDirectory } = resolveProfilePaths(env);
  const sensitivePaths = await sensitiveLocations(dataDirectory, env, homeDir);
  return Object.freeze({
    roots: Object.freeze(roots), ...scalarPolicy(env), maxSearchEntries: 10_000, maxSearchMs: 5_000,
    protectedPaths: sensitivePaths, sensitivePaths, configFile: null, dataDirectory, githubCliPath: null,
    remotes: Object.freeze(Object.create(null) as Record<string, RemoteDefinition>),
    projects: Object.freeze(Object.create(null) as Record<string, ProjectDefinition>),
  });
}

function recordValue(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value) as object | null)) {
    throw new RemoteError('INVALID_CONFIG', `${label} must contain a JSON object.`);
  }
  return value as Record<string, unknown>;
}

function strictFields(data: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(data).some(key => !allowed.includes(key))) throw new RemoteError('INVALID_CONFIG', `Unknown ${label} field. Credentials must be stored separately by reference.`);
}

function textValue(value: unknown, label: string, maximum: number): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum || controls.test(value)) {
    throw new RemoteError('INVALID_CONFIG', `${label} must be nonempty text without control characters, within its size limit.`);
  }
}

function optionalBoolean(data: Record<string, unknown>, name: string): boolean | undefined {
  const value = data[name];
  if (value !== undefined && typeof value !== 'boolean') throw new RemoteError('INVALID_CONFIG', `${name} must be a boolean.`);
  return value;
}

function optionalPort(data: Record<string, unknown>): number | undefined {
  if (data.port === undefined) return undefined;
  if (typeof data.port !== 'number' || !Number.isInteger(data.port) || data.port < 1 || data.port > 65_535) {
    throw new RemoteError('INVALID_CONFIG', 'Remote port must be an integer between 1 and 65535.');
  }
  return data.port;
}

function endpointValue(value: unknown, insecure: boolean | undefined): string {
  textValue(value, 'Remote endpoint', 4096);
  let endpoint: URL;
  try { endpoint = new URL(value); }
  catch { throw new RemoteError('INVALID_CONFIG', 'Remote endpoints must be valid HTTP or HTTPS URLs.'); }
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new RemoteError('INVALID_CONFIG', 'Remote endpoints must use HTTP or HTTPS without credentials, query strings or fragments.');
  }
  if (endpoint.protocol === 'http:' && insecure !== true) throw new RemoteError('INVALID_CONFIG', 'Unencrypted HTTP requires explicit allowInsecure: true.');
  return endpoint.href;
}

function credentialName(data: Record<string, unknown>, required: boolean): string | undefined {
  if (data.credential === undefined) {
    if (required) throw new RemoteError('INVALID_CONFIG', 'This remote requires a credential reference (the name of a credential saved with remote-mcp credential set).');
    return undefined;
  }
  validateProfileName(data.credential);
  return data.credential;
}

function absoluteLocalPath(value: unknown, label: string): string {
  textValue(value, label, 4096);
  if (!path.isAbsolute(value)) throw new RemoteError('INVALID_CONFIG', `${label} must be an absolute path.`);
  return path.resolve(value);
}

function forbid(data: Record<string, unknown>, names: readonly string[], context: string): void {
  const present = names.find(name => data[name] !== undefined);
  if (present !== undefined) throw new RemoteError('INVALID_CONFIG', `${present} cannot be combined with ${context}.`);
}

/** Strict provider schemas ensure config files and runtime policy never contain raw secrets. */
export function validateRemoteDefinition(value: unknown): RemoteDefinition {
  const data = recordValue(value, 'A remote definition');
  const allowInsecure = optionalBoolean(data, 'allowInsecure');
  try {
    switch (data.type) {
      case 'ftp':
      case 'sftp': {
        strictFields(data, data.type === 'ftp'
          ? ['type', 'host', 'port', 'root', 'secure', 'allowInsecure', 'credential']
          : ['type', 'host', 'port', 'root', 'hostKeySha256', 'auth', 'credential', 'username', 'agentSocket', 'privateKeyPath'], 'remote');
        textValue(data.host, 'Remote host', 253);
        if (/[\s/\\@?#]/u.test(data.host)) throw new RemoteError('INVALID_CONFIG', 'Remote host must be a hostname or IP address without a URL scheme or credentials.');
        textValue(data.root, 'Remote root', 4096);
        const root = validateRemoteRoot(data.root);
        const port = optionalPort(data);
        const common = { host: data.host, root, ...(port === undefined ? {} : { port }) };
        if (data.type === 'ftp') {
          const credential = credentialName(data, true)!;
          if (data.secure !== undefined && typeof data.secure !== 'boolean' && data.secure !== 'implicit') throw new RemoteError('INVALID_CONFIG', 'FTP secure must be true, false or "implicit".');
          if (data.secure === false && allowInsecure !== true) throw new RemoteError('INVALID_CONFIG', 'Plain FTP requires explicit allowInsecure: true.');
          return Object.freeze({ type: 'ftp', ...common, credential, secure: data.secure ?? true,
            ...(allowInsecure === undefined ? {} : { allowInsecure }),
          });
        }
        textValue(data.hostKeySha256, 'SFTP host key fingerprint', 51);
        if (!/^SHA256:[A-Za-z0-9+/]{43}=?$/u.test(data.hostKeySha256)) throw new RemoteError('INVALID_CONFIG', 'SFTP requires a pinned SHA256:base64 host key fingerprint.');
        const encoded = data.hostKeySha256.slice(7).replace(/=$/u, '');
        const fingerprint = Buffer.from(encoded, 'base64');
        if (fingerprint.length !== 32 || fingerprint.toString('base64').replace(/=$/u, '') !== encoded) throw new RemoteError('INVALID_CONFIG', 'SFTP host key fingerprint must contain a canonical SHA-256 digest.');
        const pinned = { type: 'sftp' as const, ...common, hostKeySha256: `SHA256:${encoded}` };
        const auth = data.auth ?? 'credential';
        if (auth === 'credential') {
          forbid(data, ['username', 'agentSocket', 'privateKeyPath'], 'credential authentication (the username is part of the saved credential)');
          return Object.freeze({ ...pinned, credential: credentialName(data, true)! });
        }
        if (auth !== 'agent' && auth !== 'privateKeyPath') throw new RemoteError('INVALID_CONFIG', 'SFTP auth must be "credential", "agent" or "privateKeyPath".');
        forbid(data, ['credential'], `auth "${auth}"; it uses no saved credential`);
        textValue(data.username, 'SFTP username', 256);
        if (auth === 'agent') {
          forbid(data, ['privateKeyPath'], 'auth "agent"');
          let agentSocket: string | undefined;
          if (data.agentSocket !== undefined) {
            textValue(data.agentSocket, 'SFTP agentSocket', 4096);
            if (!path.isAbsolute(data.agentSocket) && !/^\\\\[.?]\\pipe\\[^\\/:*?"<>|]{1,256}$/u.test(data.agentSocket) && data.agentSocket !== 'pageant') {
              throw new RemoteError('INVALID_CONFIG', 'agentSocket must be an absolute Unix socket path, a Windows named pipe (\\\\.\\pipe\\NAME) or "pageant".');
            }
            agentSocket = data.agentSocket;
          }
          return Object.freeze({ ...pinned, auth, username: data.username, ...(agentSocket === undefined ? {} : { agentSocket }) });
        }
        forbid(data, ['agentSocket'], 'auth "privateKeyPath"');
        // Kept as written (~/ stays portable between machines); resolved again when connecting.
        resolvePrivateKeyPath(data.privateKeyPath);
        return Object.freeze({ ...pinned, auth, username: data.username, privateKeyPath: data.privateKeyPath as string });
      }
      case 's3': {
        strictFields(data, ['type', 'bucket', 'prefix', 'region', 'endpoint', 'forcePathStyle', 'allowInsecure', 'credential', 'awsProfile'], 'remote');
        textValue(data.bucket, 'S3 bucket', 63);
        if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(data.bucket)) throw new RemoteError('INVALID_CONFIG', 'S3 bucket must be a 3–63 character lowercase DNS-style bucket name.');
        textValue(data.region, 'S3 region', 63);
        if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(data.region)) throw new RemoteError('INVALID_CONFIG', 'S3 region must be a lowercase region identifier.');
        if (data.prefix !== undefined && typeof data.prefix !== 'string') throw new RemoteError('INVALID_CONFIG', 'Remote prefix must be text.');
        const forcePathStyle = optionalBoolean(data, 'forcePathStyle');
        const endpoint = data.endpoint === undefined ? undefined : endpointValue(data.endpoint, allowInsecure);
        let awsProfile: string | undefined;
        if (data.awsProfile !== undefined) {
          textValue(data.awsProfile, 'S3 awsProfile', 64);
          if (!/^[A-Za-z0-9][A-Za-z0-9_.@+=,-]{0,63}$/u.test(data.awsProfile)) throw new RemoteError('INVALID_CONFIG', 'awsProfile must be an AWS shared-configuration profile name.');
          forbid(data, ['credential'], 'awsProfile; choose one credential source');
          if (endpoint !== undefined && !/^https:\/\/(?:[^/]+\.)?amazonaws\.com(?:\.cn)?(?::443)?\//u.test(endpoint)) {
            throw new RemoteError('INVALID_CONFIG', 'awsProfile credentials are only sent to AWS-operated HTTPS endpoints. Use a saved credential for other S3-compatible services.');
          }
          awsProfile = data.awsProfile;
        }
        const credential = awsProfile === undefined ? credentialName(data, true) : undefined;
        return Object.freeze({ type: 's3', bucket: data.bucket, region: data.region,
          ...(credential === undefined ? {} : { credential }), ...(awsProfile === undefined ? {} : { awsProfile }),
          ...(data.prefix === undefined ? {} : { prefix: normalizeRemotePrefix(data.prefix) }),
          ...(endpoint === undefined ? {} : { endpoint }),
          ...(forcePathStyle === undefined ? {} : { forcePathStyle }),
          ...(allowInsecure === undefined ? {} : { allowInsecure }),
        });
      }
      case 'github': {
        const release = data.deploy === 'release';
        if (data.deploy !== undefined && data.deploy !== 'branch' && !release) throw new RemoteError('INVALID_CONFIG', 'GitHub deploy must be "branch" or "release".');
        const common = ['type', 'deploy', 'owner', 'repo', 'apiUrl', 'allowInsecure', 'transport', 'credential'];
        strictFields(data, release ? [...common, 'tag', 'createRelease', 'target', 'releaseName', 'draft', 'prerelease'] : [...common, 'branch', 'prefix'], release ? 'release remote' : 'remote');
        textValue(data.owner, 'GitHub owner', 100); textValue(data.repo, 'GitHub repository', 100);
        if ([data.owner, data.repo].some(name => !/^[a-zA-Z0-9_.-]+$/u.test(name) || name === '.' || name === '..')) throw new RemoteError('INVALID_CONFIG', 'GitHub owner and repository must be individual names, not paths or URLs.');
        if (data.transport !== undefined && data.transport !== 'auto' && data.transport !== 'cli' && data.transport !== 'api') throw new RemoteError('INVALID_CONFIG', 'GitHub transport must be "auto", "cli" or "api".');
        const apiUrl = data.apiUrl === undefined ? undefined : endpointValue(data.apiUrl, allowInsecure);
        const cliEndpoint = new URL(apiUrl ?? 'https://api.github.com/');
        if (!cliEndpoint.pathname.endsWith('/')) cliEndpoint.pathname += '/';
        const addressable = githubCliHost(cliEndpoint) !== undefined;
        if (data.transport === 'cli' && !addressable) throw new RemoteError('INVALID_CONFIG', 'GitHub CLI can address github.com, GHE.com and GitHub Enterprise Server HTTPS endpoints ending in /api/v3 only.');
        // The HTTP API (an explicit api transport, or an endpoint gh cannot address) always needs a saved token.
        const credential = credentialName(data, data.transport === 'api' || !addressable);
        const shared = {
          ...(credential === undefined ? {} : { credential }),
          ...(data.transport === undefined ? {} : { transport: data.transport as 'auto' | 'cli' | 'api' }),
          ...(apiUrl === undefined ? {} : { apiUrl }),
          ...(allowInsecure === undefined ? {} : { allowInsecure }),
        };
        if (release) {
          if (!gitRefName(data.tag) || !/^[A-Za-z0-9][A-Za-z0-9._/+-]*$/u.test(data.tag)) throw new RemoteError('INVALID_CONFIG', 'A release remote needs a "tag" such as v1.2.3: letters, digits, ".", "_", "-", "+" and "/" only, following Git tag rules.');
          if (githubUploadsRoot(cliEndpoint) === undefined) throw new RemoteError('INVALID_CONFIG', 'Release deployment needs a GitHub endpoint with a known upload address: github.com, a GHE.com tenant, or GitHub Enterprise Server at /api/v3/.');
          const createRelease = optionalBoolean(data, 'createRelease');
          const draft = optionalBoolean(data, 'draft');
          const prerelease = optionalBoolean(data, 'prerelease');
          if (data.target !== undefined && (!gitRefName(data.target))) throw new RemoteError('INVALID_CONFIG', 'Release "target" must be a branch name or commit SHA.');
          if (data.releaseName !== undefined) textValue(data.releaseName, 'Release name', 256);
          if (createRelease !== true && (data.target !== undefined || data.releaseName !== undefined || draft !== undefined || prerelease !== undefined)) {
            throw new RemoteError('INVALID_CONFIG', '"target", "releaseName", "draft" and "prerelease" apply only when Remote MCP creates the release; set "createRelease": true or remove them.');
          }
          return Object.freeze({ type: 'github', deploy: 'release', owner: data.owner, repo: data.repo, tag: data.tag, ...shared,
            ...(createRelease === undefined ? {} : { createRelease }),
            ...(data.target === undefined ? {} : { target: data.target as string }),
            ...(data.releaseName === undefined ? {} : { releaseName: data.releaseName as string }),
            ...(draft === undefined ? {} : { draft }),
            ...(prerelease === undefined ? {} : { prerelease }),
          });
        }
        textValue(data.branch, 'GitHub branch', 255);
        if (!gitRefName(data.branch)) throw new RemoteError('INVALID_CONFIG', 'GitHub branch must be a valid explicit branch name.');
        if (data.prefix !== undefined && typeof data.prefix !== 'string') throw new RemoteError('INVALID_CONFIG', 'Remote prefix must be text.');
        return Object.freeze({ type: 'github', owner: data.owner, repo: data.repo, branch: data.branch, ...shared,
          ...(data.deploy === undefined ? {} : { deploy: 'branch' as const }),
          ...(data.prefix === undefined ? {} : { prefix: normalizeRemotePrefix(data.prefix) }),
        });
      }
      default: throw new RemoteError('INVALID_CONFIG', 'Remote type must be ftp, sftp, s3 or github.');
    }
  } catch (error) {
    if (error instanceof RemoteError && error.code === 'INVALID_ARGUMENT') throw new RemoteError('INVALID_CONFIG', error.message);
    throw error;
  }
}

function overlaps(first: string, second: string): boolean {
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  return within(first, second) || within(second, first);
}

/** Validates the whole stored document before environment overrides can be applied. */
export async function validateConfigDocument(value: unknown, dataDirectory: string): Promise<ConfigDocument> {
  const data = recordValue(value, 'The configuration file');
  strictFields(data, [...Object.keys(configFields), 'githubCliPath', 'remotes', 'projects'], 'configuration');
  const fileEnv: NodeJS.ProcessEnv = {};
  const scalar: Record<string, boolean | number> = {};
  let githubCliPath: string | undefined;
  if (data.githubCliPath !== undefined) githubCliPath = absoluteLocalPath(data.githubCliPath, 'githubCliPath');
  for (const [key, value] of Object.entries(data)) {
    if (!Object.hasOwn(configFields, key) || key === 'roots') continue;
    if (key === 'allowWrite' || key === 'allowExec') {
      if (typeof value !== 'boolean') throw new RemoteError('INVALID_CONFIG', `${key} must be a boolean.`);
    } else if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new RemoteError('INVALID_CONFIG', `${key} must be an integer.`);
    scalar[key] = value as boolean | number;
    fileEnv[configFields[key]!] = String(value);
  }
  scalarPolicy(fileEnv);
  const roots = Object.hasOwn(data, 'roots') ? await canonicalRoots(data.roots, true) : undefined;
  const remotes: Record<string, RemoteDefinition> = Object.create(null) as Record<string, RemoteDefinition>;
  if (Object.hasOwn(data, 'remotes')) {
    const values = recordValue(data.remotes, 'Remotes');
    if (Object.keys(values).length > 128) throw new RemoteError('INVALID_CONFIG', 'At most 128 remotes are supported.');
    for (const [name, remote] of Object.entries(values)) { validateProfileName(name); remotes[name] = validateRemoteDefinition(remote); }
  }
  const projects: Record<string, ProjectDefinition> = Object.create(null) as Record<string, ProjectDefinition>;
  const canonicalData = await canonicalPotentialPath(path.resolve(dataDirectory));
  if (Object.hasOwn(data, 'projects')) {
    const values = recordValue(data.projects, 'Projects');
    if (Object.keys(values).length > 128) throw new RemoteError('INVALID_CONFIG', 'At most 128 projects are supported.');
    const projectSpellings = new Set<string>();
    for (const [name, project] of Object.entries(values)) {
      validateProfileName(name);
      if (projectSpellings.has(name.toLowerCase())) throw new RemoteError('INVALID_CONFIG', 'Project names must not differ only by case because their private state directories must be portable.');
      projectSpellings.add(name.toLowerCase());
      const definition = recordValue(project, 'A project');
      strictFields(definition, ['localPath', 'remote', 'allowPull', 'allowPush', 'exclude'], 'project');
      validateProfileName(definition.remote);
      if (!Object.hasOwn(remotes, definition.remote)) throw new RemoteError('INVALID_CONFIG', 'Every project must reference an existing named remote.');
      const localPath = await canonicalDirectory(definition.localPath, 'Every project localPath');
      if (overlaps(localPath, canonicalData)) throw new RemoteError('INVALID_CONFIG', 'Project directories must not contain or be inside the private Remote MCP home.');
      const allowPull = optionalBoolean(definition, 'allowPull');
      const allowPush = optionalBoolean(definition, 'allowPush');
      let exclude: readonly string[] | undefined;
      if (definition.exclude !== undefined) {
        if (!Array.isArray(definition.exclude) || definition.exclude.length > 128 || definition.exclude.some(pattern => typeof pattern !== 'string'
          || pattern.length === 0 || pattern.length > 4096 || controls.test(pattern) || pattern.startsWith('/') || pattern.includes('\\')
          || /^[a-zA-Z]:/u.test(pattern) || pattern.split('/').some(segment => segment === '..' || segment === '.'))) {
          throw new RemoteError('INVALID_CONFIG', 'Project excludes must be at most 128 relative POSIX patterns without parent traversal.');
        }
        exclude = Object.freeze([...new Set(definition.exclude as string[])]);
      }
      projects[name] = Object.freeze({ localPath, remote: definition.remote,
        ...(allowPull === undefined ? {} : { allowPull }), ...(allowPush === undefined ? {} : { allowPush }),
        ...(exclude === undefined ? {} : { exclude }),
      });
    }
  }
  return Object.freeze({ ...scalar, ...(roots === undefined ? {} : { roots: Object.freeze(roots) }),
    ...(githubCliPath === undefined ? {} : { githubCliPath }),
    remotes: Object.freeze(remotes), projects: Object.freeze(projects),
  });
}

/** Hosts may sanitize env or change cwd; policy lives in the operator's stable home. */
export async function loadStartupConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { configPath?: string; homeDir?: string; installationRoot?: string; dataDirectory?: string } = {},
): Promise<RuntimeConfig> {
  validateEnvironment(env);
  const locations = resolveProfilePaths(env, options);
  const { configFile, dataDirectory } = locations;
  let document: ConfigDocument = Object.freeze({});
  try {
    const data = await readPrivateJson(configFile, 65_536);
    if (data === undefined && locations.explicitConfig) throw new RemoteError('INVALID_CONFIG', 'Cannot read the requested configuration file. Check its path and permissions.');
    if (data !== undefined) document = await validateConfigDocument(data, dataDirectory);
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw new RemoteError('INVALID_CONFIG', 'Cannot read the requested configuration file. Check its path and permissions.');
  }
  const fileEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(document)) {
    if (!Object.hasOwn(configFields, key)) continue;
    if (key === 'roots') {
      if (document.roots?.length) fileEnv.REMOTE_MCP_ROOTS = JSON.stringify(document.roots);
    } else fileEnv[configFields[key]!] = String(value);
  }
  const homeDir = options.homeDir ?? os.homedir();
  const config = await loadConfig({ ...fileEnv, ...env, REMOTE_MCP_HOME: dataDirectory, REMOTE_MCP_CONFIG: configFile }, process.cwd(), homeDir);
  const projects = document.projects ?? config.projects;
  const remotes = document.remotes ?? config.remotes;
  // Operator-named SSH private keys are credentials too: file tools and sync must never expose them.
  const keyFiles = Object.values(remotes).flatMap(remote => remote.type === 'sftp' && remote.privateKeyPath !== undefined ? [resolvePrivateKeyPath(remote.privateKeyPath, { homeDir })] : []);
  const sensitivePaths = keyFiles.length === 0 ? config.sensitivePaths : await sensitiveLocations(dataDirectory, env, homeDir, keyFiles);
  const roots = Object.freeze([...new Set([...config.roots, ...Object.values(projects).map(project => project.localPath)])]);
  const installationRoot = options.installationRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const protectedPaths = Object.freeze([...new Set([
    ...sensitivePaths, configFile, await canonicalPotentialPath(configFile),
    path.resolve(installationRoot), await canonicalPotentialPath(path.resolve(installationRoot)),
  ])]);
  return Object.freeze({ ...config, roots, configFile, protectedPaths, sensitivePaths, githubCliPath: document.githubCliPath ?? null, remotes, projects });
}
