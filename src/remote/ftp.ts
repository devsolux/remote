import { Client, type FileInfo } from 'basic-ftp';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import path from 'node:path';
import { isIP } from 'node:net';
import { abortError, RemoteError } from '../errors.js';
import { identityDigest } from './identity.js';
import { validateRemotePath, validateRemoteRoot } from './paths.js';
import type {
  CommitOptions, CommitResult, FTPCredential, FTPDefinition, RemoteEntry,
  RemoteFileSystem, RemoteLimits, RemoteListing, RemoteRead, RemoteWrite,
} from './types.js';

/** The factory is an in-process test seam, never a setting or an MCP argument. */
export interface FtpDependencies { readonly createClient?: () => Client }

function revision(data: Buffer): string { return `sha256:${createHash('sha256').update(data).digest('hex')}`; }
function sortNames(a: { name: string }, b: { name: string }): number { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; }

function validateConnection(definition: FTPDefinition, credential: FTPCredential, limits: RemoteLimits): string {
  const root = validateRemoteRoot(definition.root);
  if (definition.type !== 'ftp' || credential.type !== 'ftp' ||
      typeof definition.host !== 'string' || !definition.host || /[\s/\\@\u0000-\u001f]/u.test(definition.host) ||
      (definition.port !== undefined && (!Number.isInteger(definition.port) || definition.port < 1 || definition.port > 65535))) {
    throw new RemoteError('INVALID_CONFIG', 'The FTP host, port, or credential type is invalid.');
  }
  if (definition.secure !== undefined && definition.secure !== true && definition.secure !== false && definition.secure !== 'implicit') {
    throw new RemoteError('INVALID_CONFIG', 'FTP secure must be true, false, or implicit.');
  }
  if (definition.secure === false && definition.allowInsecure !== true) {
    throw new RemoteError('ACCESS_DENIED', 'Plain FTP requires both secure:false and allowInsecure:true in the operator configuration.');
  }
  if (typeof credential.username !== 'string' || !credential.username || credential.username.length > 256 ||
      typeof credential.password !== 'string' || credential.password.length > 8192 ||
      /[\r\n\u0000]/u.test(credential.username) || /[\r\n\u0000]/u.test(credential.password)) {
    throw new RemoteError('INVALID_CONFIG', 'FTP credentials have an invalid format.');
  }
  if (Object.values(limits).some((limit) => !Number.isSafeInteger(limit) || limit <= 0)) {
    throw new RemoteError('INVALID_CONFIG', 'Remote resource limits must be positive integers.');
  }
  return root;
}

class FtpRemote implements RemoteFileSystem {
  readonly kind = 'ftp' as const;
  readonly capabilities = Object.freeze({ conditionalWrites: false, atomicBatch: false });
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private interrupt: ((reason: RemoteError) => void) | undefined;
  private progress: { writtenPaths: string[]; uncertainPath?: string } | undefined;

  constructor(private readonly client: Client, private readonly root: string, private readonly limits: RemoteLimits, readonly identity: string) {
    client.ftp.verbose = false;
  }

  private check(): void {
    if (this.closed) throw new RemoteError('IO_ERROR', 'The FTP connection is closed.');
  }

  private async request<T>(operation: () => Promise<T>): Promise<T> {
    this.check();
    const result = await operation();
    this.check();
    return result;
  }

  private run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const result = this.queue.then(async () => {
      if (signal?.aborted) {
        this.closed = true; this.client.close();
        throw abortError(signal, 'The FTP operation was cancelled and its connection closed.');
      }
      this.check();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      const stopped = new Promise<never>((_resolve, reject) => {
        this.interrupt = (reason) => {
          this.closed = true;
          if (this.progress) Object.assign(reason, { writtenPaths: [...this.progress.writtenPaths], ...(this.progress.uncertainPath ? { uncertainPath: this.progress.uncertainPath } : {}) });
          this.client.close(); reject(reason);
        };
        abort = () => this.interrupt?.(abortError(signal, 'The FTP operation was cancelled and its connection closed.'));
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => this.interrupt?.(new RemoteError('IO_ERROR', 'The FTP operation timed out and its connection closed.')), this.limits.timeoutMs);
      });
      try { return await Promise.race([operation(), stopped]); }
      catch (error) {
        if (error instanceof RemoteError) {
          if (error.code === 'IO_ERROR' || error.code === 'CANCELLED') { this.closed = true; this.client.close(); }
          throw error;
        }
        this.closed = true;
        this.client.close();
        throw new RemoteError('IO_ERROR', 'The FTP operation failed. The connection was closed; server details were omitted.');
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

  async initialize(definition: FTPDefinition, credential: FTPCredential): Promise<void> {
    await this.run(async () => {
      await this.request(() => this.client.access({
        host: definition.host,
        port: definition.port ?? (definition.secure === 'implicit' ? 990 : 21),
        user: credential.username,
        password: credential.password,
        secure: definition.secure ?? true,
        secureOptions: { rejectUnauthorized: true, minVersion: 'TLSv1.2', host: definition.host, ...(isIP(definition.host) ? {} : { servername: definition.host }) },
      }));
      await this.directory(this.root, false);
    });
  }

  private async entries(directory: string): Promise<FileInfo[]> {
    const entries = await this.request(() => this.client.list(directory));
    if (entries.length > this.limits.maxFiles * 2) throw new RemoteError('LIMIT_EXCEEDED', 'The FTP directory exceeds the configured entry limit.');
    const unique = new Set<string>();
    return entries.filter((entry) => entry.name !== '.' && entry.name !== '..').map((entry) => {
      if (entry.name.includes('/')) throw new RemoteError('ACCESS_DENIED', 'The FTP server returned an unsafe directory entry.');
      validateRemotePath(entry.name);
      if (unique.has(entry.name)) throw new RemoteError('IO_ERROR', 'The FTP server returned an ambiguous directory listing.');
      unique.add(entry.name);
      return entry;
    }).sort(sortNames);
  }

  private async canonicalDirectory(directory: string): Promise<void> {
    await this.request(() => this.client.cd(directory));
    const actual = await this.request(() => this.client.pwd());
    if (validateRemoteRoot(actual) !== directory) {
      throw new RemoteError('ACCESS_DENIED', 'The FTP directory resolves to a different path. Symbolic-link traversal is forbidden.');
    }
  }

  /** FTP has no portable lstat/realpath. Verify each listed component and its PWD. */
  private async directory(absolute: string, create: boolean): Promise<void> {
    let current = '/';
    await this.canonicalDirectory(current);
    for (const segment of absolute.split('/').filter(Boolean)) {
      const entries = await this.entries(current);
      let entry = entries.find((item) => item.name === segment);
      const next = path.posix.join(current, segment);
      if (!entry && create && (current === this.root || current.startsWith(`${this.root}/`) || this.root === '/')) {
        await this.request(() => this.client.send(`MKD ${next}`));
        entry = (await this.entries(current)).find((item) => item.name === segment);
      }
      if (!entry) throw new RemoteError('NOT_FOUND', 'A required FTP directory does not exist.');
      if (entry.isSymbolicLink || entry.link !== undefined || !entry.isDirectory) {
        throw new RemoteError('ACCESS_DENIED', 'FTP directory paths must contain ordinary directories, without symbolic links.');
      }
      await this.canonicalDirectory(next);
      current = next;
    }
  }

  private absolute(relative: string): string { return path.posix.join(this.root, validateRemotePath(relative)); }

  private async inspect(relative: string, createParents = false): Promise<FileInfo | undefined> {
    const absolute = this.absolute(relative);
    await this.directory(path.posix.dirname(absolute), createParents);
    const entry = (await this.entries(path.posix.dirname(absolute))).find((item) => item.name === path.posix.basename(absolute));
    if (entry && (entry.isSymbolicLink || entry.link !== undefined || !entry.isFile)) {
      throw new RemoteError('ACCESS_DENIED', 'Only ordinary FTP files can be read or replaced.');
    }
    return entry;
  }

  private validateSize(size: number): void {
    if (!Number.isSafeInteger(size) || size < 0 || size > Math.min(this.limits.maxFileBytes, this.limits.maxTotalBytes)) {
      throw new RemoteError('LIMIT_EXCEEDED', 'The FTP file exceeds the configured byte limit or has an invalid size.');
    }
  }

  private async readFile(relative: string): Promise<RemoteRead> {
    const entry = await this.inspect(relative);
    if (!entry) throw new RemoteError('NOT_FOUND', 'The FTP file does not exist.');
    this.validateSize(entry.size);
    const chunks: Buffer[] = [];
    let received = 0;
    const limit = Math.min(this.limits.maxFileBytes, this.limits.maxTotalBytes);
    const destination = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        if (chunk.length > limit - received) { callback(new RemoteError('LIMIT_EXCEEDED', 'The FTP download exceeded the configured byte limit.')); return; }
        received += chunk.length;
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    try { await this.request(() => this.client.downloadTo(destination, this.absolute(relative))); }
    finally { destination.destroy(); }
    const after = await this.inspect(relative);
    if (!after || received !== entry.size || after.size !== entry.size ||
        (entry.modifiedAt && after.modifiedAt && entry.modifiedAt.getTime() !== after.modifiedAt.getTime())) {
      throw new RemoteError('CONFLICT', 'The FTP file changed during the download.');
    }
    const data = Buffer.concat(chunks, received);
    return { data, revision: revision(data) };
  }

  read(relative: string, signal?: AbortSignal): Promise<RemoteRead> {
    validateRemotePath(relative);
    return this.run(() => this.readFile(relative), signal);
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
        const entries = await this.entries(absolute);
        const children: string[] = [];
        for (const entry of entries) {
          if (++visited > this.limits.maxFiles * 2) throw new RemoteError('LIMIT_EXCEEDED', 'The FTP tree exceeds the configured entry limit.');
          const item = validateRemotePath(relative ? `${relative}/${entry.name}` : entry.name);
          if (entry.isSymbolicLink || entry.link !== undefined) throw new RemoteError('ACCESS_DENIED', 'The FTP tree contains a symbolic link. Choose a root without symbolic links.');
          if (entry.isDirectory) children.push(item);
          else if (entry.isFile) {
            this.validateSize(entry.size);
            total += entry.size;
            if (files.length >= this.limits.maxFiles || total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The FTP tree exceeds the configured file or total-byte limit.');
            files.push({ path: item, size: entry.size });
          } else throw new RemoteError('NOT_SUPPORTED', 'The FTP tree contains an unsupported file type.');
        }
        pending.push(...children.reverse());
      }
      files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      return { files, directories: directories.sort() };
    }, signal);
  }

  private async verify(change: RemoteWrite, createParents: boolean): Promise<void> {
    const current = await this.inspect(change.path, createParents);
    if (change.expectedRevision === null) {
      if (current) throw new RemoteError('CONFLICT', 'An FTP create destination already exists.');
    } else {
      if (!current || (await this.readFile(change.path)).revision !== change.expectedRevision) {
        throw new RemoteError('CONFLICT', 'An FTP file changed since it was reviewed.');
      }
    }
  }

  commit(changes: readonly RemoteWrite[], options: CommitOptions): Promise<CommitResult> {
    const seen = new Set<string>();
    let bytes = 0;
    if (options.expectedRevision !== undefined) throw new RemoteError('NOT_SUPPORTED', 'FTP has no repository-wide conditional revision.');
    if (changes.length > this.limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'Too many FTP changes were requested.');
    for (const change of changes) {
      validateRemotePath(change.path);
      if (seen.has(change.path)) throw new RemoteError('INVALID_ARGUMENT', 'A remote path occurs more than once in the commit.');
      seen.add(change.path);
      if (!Buffer.isBuffer(change.data)) throw new RemoteError('INVALID_ARGUMENT', 'Remote write content must be bytes.');
      this.validateSize(change.data.length);
      bytes += change.data.length;
    }
    if (bytes > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The FTP commit exceeds the configured total-byte limit.');
    return this.run(async () => {
      const writtenPaths: string[] = [];
      const temporary = new Map<string, string>();
      let uncertainPath: string | undefined;
      this.progress = { writtenPaths };
      try {
        for (const change of changes) await this.verify(change, true);
        for (const change of changes) {
          const target = this.absolute(change.path);
          const temp = path.posix.join(path.posix.dirname(target), `.remote-mcp-${randomUUID()}.tmp`);
          const listed = await this.entries(path.posix.dirname(target));
          if (listed.some((entry) => entry.name === path.posix.basename(temp))) throw new RemoteError('CONFLICT', 'The generated FTP temporary path already exists.');
          temporary.set(change.path, temp);
          await this.request(() => this.client.uploadFrom(Readable.from([change.data]), temp));
        }
        for (const change of changes) {
          await this.verify(change, false);
          uncertainPath = change.path;
          this.progress.uncertainPath = change.path;
          await this.request(() => this.client.rename(temporary.get(change.path)!, this.absolute(change.path)));
          writtenPaths.push(change.path);
          temporary.delete(change.path);
          uncertainPath = undefined;
          delete this.progress.uncertainPath;
        }
        return { writtenPaths };
      } catch (error) {
        const failure = error instanceof RemoteError ? error : new RemoteError('IO_ERROR', 'An FTP commit failed; the remote state must be checked before retrying.');
        Object.assign(failure, { writtenPaths: [...writtenPaths], ...(uncertainPath ? { uncertainPath } : {}) });
        throw failure;
      } finally {
        for (const temp of temporary.values()) {
          if (!this.closed) await this.request(() => this.client.remove(temp)).catch(() => undefined);
        }
      }
    }, options.signal);
  }

  async close(): Promise<void> {
    this.interrupt?.(new RemoteError('IO_ERROR', 'The FTP connection was closed.'));
    this.closed = true;
    this.client.close();
  }
}

export async function connectFtp(
  definition: FTPDefinition, credential: FTPCredential, limits: RemoteLimits, dependencies: FtpDependencies = {},
): Promise<RemoteFileSystem> {
  const root = validateConnection(definition, credential, limits);
  const client = dependencies.createClient?.() ?? new Client(limits.timeoutMs, {
    allowSeparateTransferHost: false,
    maxListingBytes: Math.min(16 * 1024 * 1024, Math.max(65_536, limits.maxFiles * 4096)),
  });
  const remote = new FtpRemote(client, root, limits, `ftp:${definition.secure === false ? 'plain' : definition.secure === 'implicit' ? 'implicit-tls' : 'explicit-tls'}:${identityDigest('ftp', credential.username, credential.password)}`);
  try { await remote.initialize(definition, credential); return remote; }
  catch (error) { await remote.close(); throw error; }
}
