import { Client, type ConnectConfig, type FileEntryWithStats, type SFTPWrapper, type Stats } from 'ssh2';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { abortError, errorCode, RemoteError } from '../errors.js';
import { validateRemotePath, validateRemoteRoot } from './paths.js';
import type {
  CommitOptions, CommitResult, RemoteEntry, RemoteFileSystem, RemoteLimits,
  RemoteListing, RemoteRead, RemoteWrite, SFTPCredential, SFTPDefinition,
} from './types.js';

/** Test injection remains inside the process; callers cannot select it through MCP. */
export interface SftpDependencies { readonly createClient?: () => Client }

function revision(data: Buffer): string { return `sha256:${createHash('sha256').update(data).digest('hex')}`; }
function missing(error: unknown): boolean { return errorCode(error) === '2'; }

function connectionConfig(definition: SFTPDefinition, credential: SFTPCredential, limits: RemoteLimits): ConnectConfig {
  validateRemoteRoot(definition.root);
  if (definition.type !== 'sftp' || credential.type !== 'sftp' ||
      typeof definition.host !== 'string' || !definition.host || /[\s/\\@\u0000-\u001f]/u.test(definition.host) ||
      (definition.port !== undefined && (!Number.isInteger(definition.port) || definition.port < 1 || definition.port > 65535))) {
    throw new RemoteError('INVALID_CONFIG', 'The SFTP host, port, or credential type is invalid.');
  }
  if (Object.values(limits).some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new RemoteError('INVALID_CONFIG', 'Remote resource limits must be positive integers.');
  }
  const encoded = typeof definition.hostKeySha256 === 'string' && definition.hostKeySha256.startsWith('SHA256:') ? definition.hostKeySha256.slice(7) : '';
  const pin = Buffer.from(encoded, 'base64');
  if (!/^[A-Za-z0-9+/]{43}=?$/u.test(encoded) || pin.length !== 32 || pin.toString('base64').replace(/=$/u, '') !== encoded.replace(/=$/u, '')) {
    throw new RemoteError('INVALID_CONFIG', 'SFTP requires a pinned OpenSSH SHA256:<base64> host-key fingerprint.');
  }
  if (typeof credential.username !== 'string' || !credential.username || credential.username.length > 256 || /[\u0000-\u001f]/u.test(credential.username)) {
    throw new RemoteError('INVALID_CONFIG', 'The SFTP username has an invalid format.');
  }
  const hasPassword = typeof credential.password === 'string' && credential.password.length > 0;
  const hasKey = typeof credential.privateKey === 'string' && credential.privateKey.length > 0;
  if (hasPassword === hasKey || (credential.passphrase !== undefined && !hasKey) ||
      (credential.password?.length ?? 0) > 8192 || (credential.privateKey?.length ?? 0) > 65_536 || (credential.passphrase?.length ?? 0) > 8192) {
    throw new RemoteError('INVALID_CONFIG', 'Use exactly one SFTP password or private key, with a passphrase only for a private key.');
  }
  return {
    host: definition.host,
    port: definition.port ?? 22,
    username: credential.username,
    ...(hasPassword ? { password: credential.password! } : { privateKey: credential.privateKey! }),
    ...(credential.passphrase === undefined ? {} : { passphrase: credential.passphrase }),
    hostVerifier: (key: Buffer): boolean => timingSafeEqual(createHash('sha256').update(key).digest(), pin),
    readyTimeout: limits.timeoutMs,
    keepaliveInterval: Math.min(15_000, limits.timeoutMs),
    keepaliveCountMax: 2,
    tryKeyboard: false,
  };
}

class SftpRemote implements RemoteFileSystem {
  readonly kind = 'sftp' as const;
  readonly capabilities = Object.freeze({ conditionalWrites: false, atomicBatch: false });
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private channel: SFTPWrapper | undefined;
  private interrupt: ((reason: RemoteError) => void) | undefined;
  private progress: { writtenPaths: string[]; uncertainPath?: string } | undefined;

  constructor(private readonly client: Client, private readonly root: string, private readonly limits: RemoteLimits) {
    // Retain an error listener for the entire transport lifetime, including idle periods.
    client.on('error', () => this.stop(new RemoteError('IO_ERROR', 'The SSH connection failed. Server details were omitted.')));
    client.on('close', () => this.stop(new RemoteError('IO_ERROR', 'The SSH connection closed before the operation completed.')));
  }

  private stop(reason: RemoteError): void {
    const interrupt = this.interrupt;
    this.interrupt = undefined;
    const alreadyClosed = this.closed;
    this.closed = true;
    if (this.progress) Object.assign(reason, { writtenPaths: [...this.progress.writtenPaths], ...(this.progress.uncertainPath ? { uncertainPath: this.progress.uncertainPath } : {}) });
    interrupt?.(reason);
    if (!alreadyClosed) this.client.destroy();
  }

  private check(): void {
    if (this.closed) throw new RemoteError('IO_ERROR', 'The SFTP connection is closed.');
  }

  private get sftp(): SFTPWrapper {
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

  async initialize(config: ConnectConfig): Promise<void> {
    await this.run(async () => {
      await new Promise<void>((resolve, reject) => {
        const ready = () => { cleanup(); resolve(); };
        // ssh2 labels connection failures by level; the server's own text is never exposed.
        const error = (failure?: { level?: unknown }) => {
          cleanup();
          const level = failure?.level;
          reject(new RemoteError('IO_ERROR', level === 'client-authentication' ? 'SFTP authentication failed. Check the saved credential.'
            : level === 'client-timeout' ? 'The SFTP connection timed out before authentication.'
              : level === 'client-dns' || level === 'client-socket' ? 'Could not connect to the SFTP server. Check its host, port and network access.'
                : 'SFTP authentication or host-key verification failed.'));
        };
        const cleanup = () => { this.client.removeListener('ready', ready); this.client.removeListener('error', error); this.client.removeListener('close', error); };
        this.client.once('ready', ready);
        this.client.once('error', error);
        this.client.once('close', error);
        try { this.client.connect(config); } catch { error(); }
      });
      this.channel = await this.request<SFTPWrapper>((callback) => this.client.sftp(callback));
      this.channel.on('error', () => this.stop(new RemoteError('IO_ERROR', 'The SFTP channel failed.')));
      await this.directory(this.root, false);
    });
  }

  private async metadata(absolute: string): Promise<Stats | undefined> {
    try { return await this.request<Stats>((callback) => this.sftp.lstat(absolute, callback)); }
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

  private async inspect(relative: string, createParents = false): Promise<Stats | undefined> {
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
      const before = await this.request<Stats>((callback) => this.sftp.fstat(handle, callback));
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
      const after = await this.request<Stats>((callback) => this.sftp.fstat(handle, callback));
      if (before.size !== after.size || used !== after.size || before.mtime !== after.mtime) throw new RemoteError('CONFLICT', 'The SFTP file changed during the read.');
      const data = Buffer.from(buffer.subarray(0, used));
      return { data, revision: revision(data) };
    } finally { await this.closeHandle(handle); }
  }

  read(relative: string, signal?: AbortSignal): Promise<RemoteRead> {
    validateRemotePath(relative);
    return this.run(() => this.readFile(relative), signal);
  }

  private async entries(directory: string): Promise<FileEntryWithStats[]> {
    const handle = await this.request<Buffer>((callback) => this.sftp.opendir(directory, callback));
    const entries: FileEntryWithStats[] = [];
    const names = new Set<string>();
    let listingBytes = 0;
    let emptyBatches = 0;
    try {
      for (;;) {
        // Passing a handle prevents ssh2 from accumulating the whole directory internally.
        const batch = await this.request<FileEntryWithStats[] | false>((callback) => {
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

  private async verify(change: RemoteWrite, createParents: boolean): Promise<Stats | undefined> {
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
  definition: SFTPDefinition, credential: SFTPCredential, limits: RemoteLimits, dependencies: SftpDependencies = {},
): Promise<RemoteFileSystem> {
  const config = connectionConfig(definition, credential, limits);
  const client = dependencies.createClient?.() ?? new Client();
  const remote = new SftpRemote(client, validateRemoteRoot(definition.root), limits);
  try { await remote.initialize(config); return remote; }
  catch (error) { await remote.close(); throw error; }
}
