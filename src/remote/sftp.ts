import { NodeSSH, type Config } from 'node-ssh';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { abortError, errorCode, RemoteError } from '../errors.js';
import { verifyWindowsKeyFile } from '../windows-acl.js';
import { identityDigest } from './identity.js';
import { validateRemotePath, validateRemoteRoot } from './paths.js';
import { PUBLIC_KEY_GUIDANCE, publicKeyContents, resolvePrivateKeyPath } from './ssh-key-path.js';
import type {
  CommitOptions, CommitResult, RemoteEntry, RemoteFileSystem, RemoteLimits,
  RemoteListing, RemoteRead, RemoteWrite, SFTPCredential, SFTPDefinition,
} from './types.js';

/** The SFTP channel node-ssh opens; only the operations below are used. */
type SftpChannel = Awaited<ReturnType<NodeSSH['requestSFTP']>>;

/** The attributes this adapter reads from SFTP stat and directory replies. */
interface SftpAttributes {
  readonly size: number;
  readonly mode: number;
  readonly mtime: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

interface SftpDirectoryEntry { readonly filename: string; readonly longname: string; readonly attrs: SftpAttributes }

/** The node-ssh surface this adapter uses. Tests substitute an in-process double; MCP callers cannot select one. */
export interface SshSession {
  readonly connection: { on(event: 'error' | 'close', listener: (failure?: { level?: unknown }) => void): unknown; destroy(): unknown } | null;
  connect(config: Config): Promise<unknown>;
  requestSFTP(): Promise<SftpChannel>;
  dispose(): void;
}

/** Test injection remains inside the process; callers cannot select it through MCP. */
export interface SftpDependencies {
  readonly createSession?: () => SshSession;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly verifyWindowsKeyFile?: (file: string) => Promise<void>;
}

function revision(data: Buffer): string { return `sha256:${createHash('sha256').update(data).digest('hex')}`; }
function missing(error: unknown): boolean { return errorCode(error) === '2'; }

const WINDOWS_OPENSSH_AGENT = '\\\\.\\pipe\\openssh-ssh-agent';
const MAX_PRIVATE_KEY_FILE_BYTES = 65_536;

type Method = 'password' | 'private key' | 'SSH agent' | 'private key file';

/** Exactly one explicit method; ssh2 (under node-ssh) never tries another, so authentication never silently changes identity. */
interface Authentication {
  readonly options: Pick<Config, 'username' | 'password' | 'privateKey' | 'passphrase' | 'agent' | 'authHandler'>;
  readonly identity: string;
  readonly method: Method;
  readonly wipe?: Buffer;
}

function validUsername(username: unknown): asserts username is string {
  if (typeof username !== 'string' || !username || username.length > 256 || /[\u0000-\u001f\u007f]/u.test(username)) {
    throw new RemoteError('INVALID_CONFIG', 'The SFTP username has an invalid format.');
  }
}

/**
 * Reports whether an OpenSSH, PEM, PKCS#8 or PuTTY private key is passphrase-protected, without decoding key
 * material: only the fixed header of an OpenSSH key (magic and cipher name) is decoded.
 */
export function encryptedPrivateKey(key: Buffer): boolean {
  if (key.includes('-----BEGIN ENCRYPTED PRIVATE KEY-----') || key.includes('Proc-Type: 4,ENCRYPTED')) return true;
  const ppk = key.indexOf('Encryption: ');
  if (key.includes('PuTTY-User-Key-File-') && ppk >= 0) return !key.subarray(ppk, ppk + 16).equals(Buffer.from('Encryption: none'));
  const begin = Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----');
  const start = key.indexOf(begin);
  if (start < 0) return false;
  const header: number[] = [];
  for (let index = start + begin.length; index < key.length && header.length < 128; index++) {
    const byte = key[index]!;
    if (byte === 0x2d) break;
    if (!(byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09)) header.push(byte);
  }
  const decoded = Buffer.from(Buffer.from(header.slice(0, header.length - (header.length % 4))).toString('latin1'), 'base64');
  const magic = Buffer.from('openssh-key-v1\0', 'latin1');
  if (decoded.length < magic.length + 4 || !decoded.subarray(0, magic.length).equals(magic)) return false;
  const length = decoded.readUInt32BE(magic.length);
  return decoded.subarray(magic.length + 4, magic.length + 4 + length).toString('latin1') !== 'none';
}

function credentialAuthentication(credential: SFTPCredential | undefined): Authentication {
  if (credential?.type !== 'sftp') throw new RemoteError('INVALID_CONFIG', 'SFTP credential authentication requires a saved sftp credential.');
  validUsername(credential.username);
  const hasPassword = typeof credential.password === 'string' && credential.password.length > 0;
  const hasKey = typeof credential.privateKey === 'string' && credential.privateKey.length > 0;
  if (hasPassword === hasKey || (credential.passphrase !== undefined && !hasKey) ||
      (credential.password?.length ?? 0) > 8192 || (credential.privateKey?.length ?? 0) > 65_536 || (credential.passphrase?.length ?? 0) > 8192) {
    throw new RemoteError('INVALID_CONFIG', 'Use exactly one SFTP password or private key, with a passphrase only for a private key.');
  }
  if (hasPassword) {
    return { options: { username: credential.username, password: credential.password!, authHandler: ['password'] },
      identity: `password:${identityDigest('sftp-password', credential.username, credential.password!)}`, method: 'password' };
  }
  const key = Buffer.from(credential.privateKey!, 'utf8');
  if (credential.passphrase === undefined && encryptedPrivateKey(key)) {
    key.fill(0);
    throw new RemoteError('INVALID_CONFIG', 'The saved SFTP private key is encrypted and its passphrase is missing or wrong.');
  }
  return {
    options: { username: credential.username, privateKey: key, ...(credential.passphrase === undefined ? {} : { passphrase: credential.passphrase }), authHandler: ['publickey'] },
    identity: `key:${identityDigest('sftp-key', credential.username, key)}`, method: 'private key', wipe: key,
  };
}

async function agentAuthentication(definition: SFTPDefinition, dependencies: SftpDependencies): Promise<Authentication> {
  validUsername(definition.username);
  const platform = dependencies.platform ?? process.platform;
  const env = dependencies.env ?? process.env;
  const socket = definition.agentSocket ?? (platform === 'win32' ? WINDOWS_OPENSSH_AGENT : env.SSH_AUTH_SOCK);
  if (socket === undefined || socket === '') {
    throw new RemoteError('NOT_SUPPORTED', 'SFTP is configured for SSH agent authentication, but SSH_AUTH_SOCK is not set for the Remote MCP process. Start an SSH agent in the environment that launches Remote MCP, or configure agentSocket explicitly.');
  }
  if (platform === 'win32') {
    if (socket !== 'pageant' && !/^\\\\[.?]\\pipe\\[^\\/:*?"<>|]{1,256}$/u.test(socket)) {
      throw new RemoteError('INVALID_CONFIG', 'On Windows, agentSocket must be a named pipe such as \\\\.\\pipe\\openssh-ssh-agent, or "pageant".');
    }
  } else {
    if (!path.isAbsolute(socket) || socket.includes('\0')) throw new RemoteError('INVALID_CONFIG', 'The SSH agent socket must be an absolute path ("pageant" is available on Windows only).');
    const info = await lstat(socket).catch(() => undefined);
    if (!info?.isSocket()) throw new RemoteError('NOT_SUPPORTED', 'The SSH agent socket does not exist or is not a socket. Start the agent (or unlock the desktop session that provides it) and retry.');
    if (info.uid !== process.getuid?.()) throw new RemoteError('ACCESS_DENIED', 'The SSH agent socket belongs to another user and is not used.');
  }
  return { options: { username: definition.username, agent: socket, authHandler: ['agent'] },
    identity: `agent:${definition.username}:${identityDigest('sftp-agent', socket)}`, method: 'SSH agent' };
}

/**
 * Reads an operator-named private key with OpenSSH's rules: a regular, singly linked file owned by this user and closed
 * to group and others (on Windows: owned by and granted only to this user, SYSTEM or Administrators). The file is read
 * once through a descriptor checked against the inspected file, then handed to node-ssh as bytes, so a path swapped
 * after the checks is never followed. Passphrase-protected files belong in an SSH agent.
 */
async function privateKeyFileAuthentication(definition: SFTPDefinition, dependencies: SftpDependencies): Promise<Authentication> {
  validUsername(definition.username);
  const platform = dependencies.platform ?? process.platform;
  const file = resolvePrivateKeyPath(definition.privateKeyPath, { platform, ...(dependencies.homeDir ? { homeDir: dependencies.homeDir } : {}) });
  let info;
  try { info = await lstat(file); }
  catch { throw new RemoteError('INVALID_CONFIG', 'The configured SSH private key file does not exist or cannot be inspected.'); }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new RemoteError('ACCESS_DENIED', 'The SSH private key file must be a regular, singly linked file, not a symbolic link.');
  if (info.size > MAX_PRIVATE_KEY_FILE_BYTES) throw new RemoteError('LIMIT_EXCEEDED', 'The SSH private key file is larger than any supported private key.');
  if (platform === 'win32') await (dependencies.verifyWindowsKeyFile ?? verifyWindowsKeyFile)(file);
  else if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new RemoteError('ACCESS_DENIED', 'The SSH private key file must be owned by this user and not accessible by group or others (chmod 600), as OpenSSH requires.');
  }
  const handle = await open(file, constants.O_RDONLY | (platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0)));
  let data: Buffer;
  try {
    const opened = await handle.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev || !opened.isFile()) throw new RemoteError('CONFLICT', 'The SSH private key file changed while it was opened.');
    data = Buffer.alloc(Math.min(opened.size, MAX_PRIVATE_KEY_FILE_BYTES));
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    data = data.subarray(0, bytesRead);
  } finally { await handle.close(); }
  if (publicKeyContents(data)) {
    data.fill(0);
    throw new RemoteError('INVALID_CONFIG', PUBLIC_KEY_GUIDANCE);
  }
  if (encryptedPrivateKey(data)) {
    data.fill(0);
    throw new RemoteError('NOT_SUPPORTED', 'The SSH private key file is passphrase-protected. Add it to your SSH agent (ssh-add, or your OS keychain integration) and use auth "agent"; Remote MCP does not keep copies of passphrases for keys OpenSSH manages.');
  }
  return { options: { username: definition.username, privateKey: data, authHandler: ['publickey'] },
    identity: `private-key-path:${definition.username}:${identityDigest('sftp-private-key-path', file, data)}`, method: 'private key file', wipe: data };
}

async function authentication(definition: SFTPDefinition, credential: SFTPCredential | undefined, dependencies: SftpDependencies): Promise<Authentication> {
  switch (definition.auth ?? 'credential') {
    case 'credential': return credentialAuthentication(credential);
    case 'agent': return agentAuthentication(definition, dependencies);
    case 'privateKeyPath': return privateKeyFileAuthentication(definition, dependencies);
    default: throw new RemoteError('INVALID_CONFIG', 'SFTP auth must be credential, agent or privateKeyPath.');
  }
}

function connectionConfig(definition: SFTPDefinition, auth: Authentication, limits: RemoteLimits): Config {
  validateRemoteRoot(definition.root);
  if (definition.type !== 'sftp' ||
      typeof definition.host !== 'string' || !definition.host || /[\s/\\@\u0000-\u001f]/u.test(definition.host) ||
      (definition.port !== undefined && (!Number.isInteger(definition.port) || definition.port < 1 || definition.port > 65535))) {
    throw new RemoteError('INVALID_CONFIG', 'The SFTP host, port, or credential type is invalid.');
  }
  if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new RemoteError('INVALID_CONFIG', 'Remote resource limits must be positive integers.');
  }
  return {
    host: definition.host,
    port: definition.port ?? 22,
    ...auth.options,
    hostVerifier: hostVerifier(definition),
    readyTimeout: limits.timeoutMs,
    keepaliveInterval: Math.min(15_000, limits.timeoutMs),
    keepaliveCountMax: 2,
    tryKeyboard: false,
    agentForward: false,
  };
}

/** Strict pinning: only the configured SHA-256 host-key fingerprint is accepted; unknown keys are never trusted. */
function hostVerifier(definition: SFTPDefinition): (key: Buffer) => boolean {
  const encoded = typeof definition.hostKeySha256 === 'string' && definition.hostKeySha256.startsWith('SHA256:') ? definition.hostKeySha256.slice(7) : '';
  const pin = Buffer.from(encoded, 'base64');
  if (!/^[A-Za-z0-9+/]{43}=?$/u.test(encoded) || pin.length !== 32 || pin.toString('base64').replace(/=$/u, '') !== encoded.replace(/=$/u, '')) {
    throw new RemoteError('INVALID_CONFIG', 'SFTP requires a pinned OpenSSH SHA256:<base64> host-key fingerprint.');
  }
  return (key: Buffer): boolean => timingSafeEqual(createHash('sha256').update(key).digest(), pin);
}

class SftpRemote implements RemoteFileSystem {
  readonly kind = 'sftp' as const;
  readonly capabilities = Object.freeze({ conditionalWrites: false, atomicBatch: false });
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private channel: SftpChannel | undefined;
  private interrupt: ((reason: RemoteError) => void) | undefined;
  private progress: { writtenPaths: string[]; uncertainPath?: string } | undefined;
  private connected = false;

  constructor(private readonly session: SshSession, private readonly root: string, private readonly limits: RemoteLimits, readonly identity: string, private readonly method: Method) {}

  /** ssh2 (under node-ssh) labels connection failures by level; the server's own text is never exposed. */
  private failure(failure?: unknown): RemoteError {
    const level = (failure as { level?: unknown } | undefined)?.level;
    const text = failure instanceof Error ? failure.message : '';
    // ssh2 parses the key before opening a socket; its message names the problem, never key material.
    if (/^Cannot parse privateKey|^privateKey value does not contain/u.test(text)) {
      const encrypted = /encrypt|passphrase|decrypt/iu.test(text);
      if (this.method === 'private key') {
        return new RemoteError('INVALID_CONFIG', encrypted ? 'The saved SFTP private key is encrypted and its passphrase is missing or wrong.'
          : 'The saved SFTP private key is not a supported OpenSSH, PEM or PuTTY private key.');
      }
      return new RemoteError('INVALID_CONFIG', 'The SSH private key file is not a supported OpenSSH, PEM or PuTTY private key.');
    }
    if (this.connected) return new RemoteError('IO_ERROR', 'The SSH connection failed. Server details were omitted.');
    if (level === 'client-authentication') {
      return new RemoteError('ACCESS_DENIED', `SFTP authentication with the configured ${this.method} failed. Check the username and that the server accepts this identity.`);
    }
    return new RemoteError('IO_ERROR', level === 'client-timeout' ? 'The SFTP connection timed out before authentication.'
      : level === 'client-dns' || level === 'client-socket' ? 'Could not connect to the SFTP server. Check its host, port and network access.'
        : 'SFTP authentication or host-key verification failed.');
  }

  private stop(reason: RemoteError): void {
    const interrupt = this.interrupt;
    this.interrupt = undefined;
    const alreadyClosed = this.closed;
    this.closed = true;
    if (this.progress) Object.assign(reason, { writtenPaths: [...this.progress.writtenPaths], ...(this.progress.uncertainPath ? { uncertainPath: this.progress.uncertainPath } : {}) });
    interrupt?.(reason);
    if (!alreadyClosed) {
      // Cancellation and failures end the transport at once; node-ssh's graceful close would wait for the server.
      const connection = this.session.connection;
      this.session.dispose();
      connection?.destroy();
    }
  }

  private check(): void {
    if (this.closed) throw new RemoteError('IO_ERROR', 'The SFTP connection is closed.');
  }

  private get sftp(): SftpChannel {
    this.check();
    if (!this.channel) throw new RemoteError('IO_ERROR', 'The SFTP channel is unavailable.');
    return this.channel;
  }

  private async request<T>(operation: (callback: (error: Error | undefined, value: T) => void) => void): Promise<T> {
    this.check();
    const value = await new Promise<T>((resolve, reject) => operation((error, result) => error ? reject(error) : resolve(result)));
    this.check();
    return value;
  }

  private async action(operation: (callback: (error?: Error | null) => void) => void): Promise<void> {
    this.check();
    await new Promise<void>((resolve, reject) => operation((error) => error ? reject(error) : resolve()));
    this.check();
  }

  private run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = this.queue.then(async () => {
      if (signal?.aborted) {
        const reason = abortError(signal, 'The SFTP operation was cancelled and its connection closed.');
        this.stop(reason); throw reason;
      }
      this.check();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      const stopped = new Promise<never>((_resolve, reject) => {
        this.interrupt = reject;
        abort = () => this.stop(abortError(signal, 'The SFTP operation was cancelled and its connection closed.'));
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => this.stop(new RemoteError('IO_ERROR', 'The SFTP operation timed out and its connection closed.')), this.limits.timeoutMs);
      });
      try { return await Promise.race([operation(), stopped]); }
      catch (error) {
        if (error instanceof RemoteError) {
          if (error.code === 'IO_ERROR' || error.code === 'CANCELLED') this.stop(error);
          throw error;
        }
        const failure = new RemoteError('IO_ERROR', 'The SFTP operation failed. The connection was closed; server details were omitted.');
        this.stop(failure);
        throw failure;
      } finally {
        if (timer) clearTimeout(timer);
        if (abort) signal?.removeEventListener('abort', abort);
        this.interrupt = undefined;
        this.progress = undefined;
      }
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async initialize(config: Config): Promise<void> {
    await this.run(async () => {
      try { await this.session.connect(config); }
      catch (error) { throw this.failure(error); }
      const connection = this.session.connection;
      if (this.closed || !connection) throw new RemoteError('IO_ERROR', 'The SSH connection closed before SFTP started.');
      this.connected = true;
      // Retain listeners for the whole transport lifetime, including idle periods (node-ssh keeps its own too).
      connection.on('error', (failure) => this.stop(this.failure(failure)));
      connection.on('close', () => this.stop(new RemoteError('IO_ERROR', 'The SSH connection closed before the operation completed.')));
      try { this.channel = await this.session.requestSFTP(); }
      catch { throw new RemoteError('IO_ERROR', 'The SSH server did not start an SFTP session. Check that the SFTP subsystem is enabled for this account.'); }
      this.check();
      this.channel.on('error', () => this.stop(new RemoteError('IO_ERROR', 'The SFTP channel failed.')));
      await this.directory(this.root, false);
    });
  }

  private async metadata(absolute: string): Promise<SftpAttributes | undefined> {
    try { return await this.request<SftpAttributes>((callback) => this.sftp.lstat(absolute, callback)); }
    catch (error) { if (missing(error)) return undefined; throw error; }
  }

  private async canonical(absolute: string): Promise<void> {
    const actual = await this.request<string>((callback) => this.sftp.realpath(absolute, callback));
    if (validateRemoteRoot(actual) !== absolute) throw new RemoteError('ACCESS_DENIED', 'The SFTP path resolves to a different location. Symbolic links are forbidden.');
  }

  private async directory(absolute: string, create: boolean): Promise<void> {
    let current = '/';
    const initial = await this.metadata(current);
    if (!initial?.isDirectory() || initial.isSymbolicLink()) throw new RemoteError('ACCESS_DENIED', 'The SFTP root is not an ordinary directory.');
    await this.canonical(current);
    for (const segment of absolute.split('/').filter(Boolean)) {
      const next = path.posix.join(current, segment);
      let info = await this.metadata(next);
      if (!info && create && (current === this.root || current.startsWith(`${this.root}/`) || this.root === '/')) {
        await this.action((callback) => this.sftp.mkdir(next, { mode: 0o755 }, callback));
        info = await this.metadata(next);
      }
      if (!info) throw new RemoteError('NOT_FOUND', 'A required SFTP directory does not exist.');
      if (info.isSymbolicLink() || !info.isDirectory()) throw new RemoteError('ACCESS_DENIED', 'SFTP paths must contain ordinary directories, without symbolic links.');
      await this.canonical(next);
      current = next;
    }
  }

  private absolute(relative: string): string { return path.posix.join(this.root, validateRemotePath(relative)); }

  private async inspect(relative: string, createParents = false): Promise<SftpAttributes | undefined> {
    const absolute = this.absolute(relative);
    await this.directory(path.posix.dirname(absolute), createParents);
    const info = await this.metadata(absolute);
    if (info) {
      if (info.isSymbolicLink() || !info.isFile()) throw new RemoteError('ACCESS_DENIED', 'Only ordinary SFTP files can be read or replaced.');
      await this.canonical(absolute);
    }
    return info;
  }

  private validateSize(size: number): void {
    if (!Number.isSafeInteger(size) || size < 0 || size > Math.min(this.limits.maxFileBytes, this.limits.maxTotalBytes)) {
      throw new RemoteError('LIMIT_EXCEEDED', 'The SFTP file exceeds the configured byte limit or has an invalid size.');
    }
  }

  private async closeHandle(handle: Buffer): Promise<void> {
    if (!this.closed) await this.action((callback) => this.sftp.close(handle, callback)).catch(() => undefined);
  }

  private async readFile(relative: string): Promise<RemoteRead> {
    const info = await this.inspect(relative);
    if (!info) throw new RemoteError('NOT_FOUND', 'The SFTP file does not exist.');
    this.validateSize(info.size);
    const handle = await this.request<Buffer>((callback) => this.sftp.open(this.absolute(relative), 'r', callback));
    try {
      const before = await this.request<SftpAttributes>((callback) => this.sftp.fstat(handle, callback));
      if (!before.isFile()) throw new RemoteError('ACCESS_DENIED', 'The SFTP file type changed during access.');
      this.validateSize(before.size);
      const buffer = Buffer.alloc(Math.min(this.limits.maxFileBytes, this.limits.maxTotalBytes) + 1);
      let used = 0;
      while (used < buffer.length) {
        const count = await this.request<number>((callback) => {
          this.sftp.read(handle, buffer, used, Math.min(65_536, buffer.length - used), used, (error, bytesRead) => {
            if (errorCode(error) === '1') callback(undefined, 0); else callback(error, bytesRead);
          });
        });
        if (!Number.isSafeInteger(count) || count < 0 || count > Math.min(65_536, buffer.length - used)) throw new RemoteError('IO_ERROR', 'The SFTP server returned an invalid read length.');
        if (count === 0) break;
        used += count;
      }
      this.validateSize(used);
      const after = await this.request<SftpAttributes>((callback) => this.sftp.fstat(handle, callback));
      if (before.size !== after.size || used !== after.size || before.mtime !== after.mtime) throw new RemoteError('CONFLICT', 'The SFTP file changed during the read.');
      const data = Buffer.from(buffer.subarray(0, used));
      return { data, revision: revision(data) };
    } finally { await this.closeHandle(handle); }
  }

  read(relative: string, signal?: AbortSignal): Promise<RemoteRead> {
    validateRemotePath(relative);
    return this.run(() => this.readFile(relative), signal);
  }

  private async entries(directory: string): Promise<SftpDirectoryEntry[]> {
    const handle = await this.request<Buffer>((callback) => this.sftp.opendir(directory, callback));
    const entries: SftpDirectoryEntry[] = [];
    const names = new Set<string>();
    let listingBytes = 0;
    let emptyBatches = 0;
    try {
      for (;;) {
        // Passing a handle prevents ssh2 from accumulating the whole directory internally.
        const batch = await this.request<SftpDirectoryEntry[] | false>((callback) => {
          this.sftp.readdir(handle, (error, list) => {
            if (errorCode(error) === '1') callback(undefined, false); else callback(error, list);
          });
        });
        if (batch === false) break;
        // ssh2 filters '.' and '..'; a successful empty batch is not protocol EOF.
        if (batch.length === 0) {
          if (++emptyBatches > 16) throw new RemoteError('IO_ERROR', 'The SFTP server repeatedly returned empty directory batches without EOF.');
          continue;
        }
        emptyBatches = 0;
        for (const entry of batch) {
          if (entry.filename === '.' || entry.filename === '..') continue;
          if (entry.filename.includes('/')) throw new RemoteError('ACCESS_DENIED', 'The SFTP server returned an unsafe directory entry.');
          validateRemotePath(entry.filename);
          if (names.has(entry.filename)) throw new RemoteError('IO_ERROR', 'The SFTP server returned an ambiguous directory listing.');
          names.add(entry.filename);
          listingBytes += Buffer.byteLength(entry.filename) + Buffer.byteLength(entry.longname ?? '');
          if (entries.length >= this.limits.maxFiles * 2 || listingBytes > Math.min(16 * 1024 * 1024, Math.max(65_536, this.limits.maxFiles * 4096))) {
            throw new RemoteError('LIMIT_EXCEEDED', 'The SFTP directory exceeds the configured listing limit.');
          }
          entries.push(entry);
        }
      }
      entries.sort((a, b) => a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0);
      return entries;
    } finally { await this.closeHandle(handle); }
  }

  list(signal?: AbortSignal): Promise<RemoteListing> {
    return this.run(async () => {
      const files: RemoteEntry[] = [];
      const directories: string[] = [];
      const pending = [''];
      let total = 0;
      let visited = 0;
      while (pending.length) {
        const relative = pending.pop()!;
        if (relative) directories.push(relative);
        const absolute = relative ? this.absolute(relative) : this.root;
        await this.directory(absolute, false);
        const children: string[] = [];
        for (const entry of await this.entries(absolute)) {
          if (++visited > this.limits.maxFiles * 2) throw new RemoteError('LIMIT_EXCEEDED', 'The SFTP tree exceeds the configured entry limit.');
          const item = validateRemotePath(relative ? `${relative}/${entry.filename}` : entry.filename);
          if (entry.attrs.isSymbolicLink()) throw new RemoteError('ACCESS_DENIED', 'The SFTP tree contains a symbolic link. Choose a root without symbolic links.');
          if (entry.attrs.isDirectory()) children.push(item);
          else if (entry.attrs.isFile()) {
            this.validateSize(entry.attrs.size);
            total += entry.attrs.size;
            if (files.length >= this.limits.maxFiles || total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The SFTP tree exceeds the configured file or total-byte limit.');
            files.push({ path: item, size: entry.attrs.size });
          } else throw new RemoteError('NOT_SUPPORTED', 'The SFTP tree contains an unsupported file type.');
        }
        pending.push(...children.reverse());
      }
      files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      return { files, directories: directories.sort() };
    }, signal);
  }

  private async verify(change: RemoteWrite, createParents: boolean): Promise<SftpAttributes | undefined> {
    const current = await this.inspect(change.path, createParents);
    if (change.expectedRevision === null) {
      if (current) throw new RemoteError('CONFLICT', 'An SFTP create destination already exists.');
    } else if (!current || (await this.readFile(change.path)).revision !== change.expectedRevision) {
      throw new RemoteError('CONFLICT', 'An SFTP file changed since it was reviewed.');
    }
    return current;
  }

  private async upload(temporary: string, data: Buffer, mode: number, created: () => void): Promise<void> {
    const handle = await this.request<Buffer>((callback) => this.sftp.open(temporary, 'wx', { mode: 0o600 }, callback));
    created();
    try {
      for (let offset = 0; offset < data.length; offset += 65_536) {
        await this.action((callback) => this.sftp.write(handle, data, offset, Math.min(65_536, data.length - offset), offset, callback));
      }
      await this.action((callback) => this.sftp.fchmod(handle, mode, callback));
    } finally { if (!this.closed) await this.action((callback) => this.sftp.close(handle, callback)); }
  }

  commit(changes: readonly RemoteWrite[], options: CommitOptions): Promise<CommitResult> {
    if (options.expectedRevision !== undefined) throw new RemoteError('NOT_SUPPORTED', 'SFTP has no repository-wide conditional revision.');
    if (changes.length > this.limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'Too many SFTP changes were requested.');
    const seen = new Set<string>();
    let total = 0;
    for (const change of changes) {
      validateRemotePath(change.path);
      if (seen.has(change.path)) throw new RemoteError('INVALID_ARGUMENT', 'A remote path occurs more than once in the commit.');
      seen.add(change.path);
      if (!Buffer.isBuffer(change.data)) throw new RemoteError('INVALID_ARGUMENT', 'Remote write content must be bytes.');
      this.validateSize(change.data.length);
      total += change.data.length;
    }
    if (total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The SFTP commit exceeds the configured total-byte limit.');
    return this.run(async () => {
      const writtenPaths: string[] = [];
      const temporary = new Map<string, string>();
      const modes = new Map<string, number>();
      this.progress = { writtenPaths };
      try {
        for (const change of changes) modes.set(change.path, ((await this.verify(change, true))?.mode ?? 0o644) & 0o777);
        for (const change of changes) {
          const temp = path.posix.join(path.posix.dirname(this.absolute(change.path)), `.remote-mcp-${randomUUID()}.tmp`);
          await this.upload(temp, change.data, modes.get(change.path)!, () => temporary.set(change.path, temp));
        }
        for (const change of changes) {
          await this.verify(change, false);
          this.progress.uncertainPath = change.path;
          if (change.expectedRevision === null) {
            await this.action((callback) => this.sftp.rename(temporary.get(change.path)!, this.absolute(change.path), callback));
          } else {
            try {
              await this.action((callback) => this.sftp.ext_openssh_rename(temporary.get(change.path)!, this.absolute(change.path), callback));
            } catch (error) {
              if (errorCode(error) === '8' || (error instanceof Error && error.message === 'Server does not support this extended request')) {
                delete this.progress.uncertainPath;
                throw new RemoteError('NOT_SUPPORTED', 'This SFTP server lacks atomic overwrite support (posix-rename@openssh.com). The original file was preserved.');
              }
              throw error;
            }
          }
          writtenPaths.push(change.path);
          temporary.delete(change.path);
          delete this.progress.uncertainPath;
        }
        return { writtenPaths };
      } catch (error) {
        const failure = error instanceof RemoteError ? error : new RemoteError('IO_ERROR', 'An SFTP commit failed; the remote state must be checked before retrying.');
        Object.assign(failure, { writtenPaths: [...writtenPaths], ...(this.progress?.uncertainPath ? { uncertainPath: this.progress.uncertainPath } : {}) });
        throw failure;
      } finally {
        for (const temp of temporary.values()) {
          if (!this.closed) await this.action((callback) => this.sftp.unlink(temp, callback)).catch(() => undefined);
        }
      }
    }, options.signal);
  }

  async close(): Promise<void> { this.stop(new RemoteError('IO_ERROR', 'The SFTP connection was closed.')); }
}

export async function connectSftp(
  definition: SFTPDefinition, credential: SFTPCredential | undefined, limits: RemoteLimits, dependencies: SftpDependencies = {},
): Promise<RemoteFileSystem> {
  hostVerifier(definition);
  const auth = await authentication(definition, credential, dependencies);
  try {
    const config = connectionConfig(definition, auth, limits);
    const session: SshSession = dependencies.createSession?.() ?? new NodeSSH();
    const remote = new SftpRemote(session, validateRemoteRoot(definition.root), limits, `sftp:${auth.identity}`, auth.method);
    try { await remote.initialize(config); return remote; }
    catch (error) { await remote.close(); throw error; }
  } finally { auth.wipe?.fill(0); }
}
