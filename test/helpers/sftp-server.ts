import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import ssh2, { type ServerChannel } from 'ssh2';

const { Server, utils } = ssh2;

// A deliberately small independent SFTP v3 wire fixture. It supports the packet
// subset exercised by Remote MCP, advertises POSIX rename, and never runs a shell.
// ssh2's public raw-subsystem API avoids patching its extension-free SFTP server.
const REQUEST = { INIT: 1, OPEN: 3, CLOSE: 4, READ: 5, WRITE: 6, LSTAT: 7, FSTAT: 8,
  FSETSTAT: 10, OPENDIR: 11, READDIR: 12, REMOVE: 13, MKDIR: 14, REALPATH: 16, STAT: 17, RENAME: 18, EXTENDED: 200 } as const;
const RESPONSE = { VERSION: 2, STATUS: 101, HANDLE: 102, DATA: 103, NAME: 104, ATTRS: 105 } as const;
const STATUS = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4, BAD_MESSAGE: 5, OP_UNSUPPORTED: 8 } as const;
const MAX_PACKET = 262_144;
const MAX_FILE = 1_048_576;
const MAX_HANDLES = 32;

export interface SftpFixtureCounts {
  connections: number;
  authentications: number;
  requests: number;
  reads: number;
  writes: number;
  posixRenames: number;
}

export interface SftpFixture {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly hostKeySha256: string;
  readonly username: string;
  readonly password: string;
  /** OpenSSH-format private key the server accepts for public-key and agent authentication. */
  readonly clientPrivateKey: string;
  /** Authentication methods the server accepted, in order. */
  readonly accepted: string[];
  readonly counts: SftpFixtureCounts;
  readonly failures: string[];
  close(): Promise<void>;
}

class RequestError extends Error {
  constructor(readonly status: number) { super('Fixture rejected an invalid or unsupported request.'); }
}

function u32(value: number): Buffer { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; }
function u64(value: number): Buffer { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(value)); return bytes; }
function string(value: string | Buffer): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([u32(bytes.length), bytes]);
}
function attributes(info: Stats): Buffer {
  return Buffer.concat([u32(15), u64(info.size), u32(info.uid), u32(info.gid), u32(info.mode),
    u32(Math.floor(info.atimeMs / 1000)), u32(Math.floor(info.mtimeMs / 1000))]);
}

class Packet {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  take(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.bytes.length) throw new RequestError(STATUS.BAD_MESSAGE);
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
  byte(): number { return this.take(1)[0]!; }
  integer(): number { return this.take(4).readUInt32BE(); }
  offset64(): number {
    const value = this.take(8).readBigUInt64BE();
    if (value > BigInt(MAX_FILE)) throw new RequestError(STATUS.BAD_MESSAGE);
    return Number(value);
  }
  buffer(): Buffer { return this.take(this.integer()); }
  text(): string { return new TextDecoder('utf-8', { fatal: true }).decode(this.buffer()); }
  mode(): number | undefined {
    const flags = this.integer();
    if (flags & ~15) throw new RequestError(STATUS.OP_UNSUPPORTED);
    if (flags & 1) this.take(8);
    if (flags & 2) this.take(8);
    const mode = flags & 4 ? this.integer() : undefined;
    if (flags & 8) this.take(8);
    return mode;
  }
  done(): void { if (this.offset !== this.bytes.length) throw new RequestError(STATUS.BAD_MESSAGE); }
}

type Handle = { kind: 'file'; file: FileHandle } | { kind: 'directory'; local: string; names: string[]; position: number };

function serve(channel: ServerChannel, root: string, counts: SftpFixtureCounts, failures: string[]): { close(): Promise<void> } {
  const handles = new Map<string, Handle>();
  let nextHandle = 1;
  let pending = Buffer.alloc(0);
  let queue: Promise<void> = Promise.resolve();
  let queued = 0;
  let initialized = false;
  let closed = false;
  let closing: Promise<void> | undefined;

  function local(remote: string): string {
    if (!remote.startsWith('/') || remote.length > 4096 || /[\\\u0000-\u001f\u007f]/u.test(remote) ||
      (remote !== '/' && remote.slice(1).split('/').some(part => part === '' || part === '.' || part === '..'))) {
      throw new RequestError(STATUS.PERMISSION_DENIED);
    }
    const result = path.join(root, ...remote.slice(1).split('/'));
    const relative = path.relative(root, result);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new RequestError(STATUS.PERMISSION_DENIED);
    return result;
  }
  function send(type: number, ...parts: Buffer[]): void {
    if (closed || channel.destroyed) return;
    const payload = Buffer.concat([Buffer.from([type]), ...parts]);
    channel.write(Buffer.concat([u32(payload.length), payload]));
  }
  function status(id: number, code: number = STATUS.OK): void { send(RESPONSE.STATUS, u32(id), u32(code), string(''), string('')); }
  function handle(packet: Packet): Handle {
    const result = handles.get(packet.buffer().toString('hex'));
    if (!result) throw new RequestError(STATUS.FAILURE);
    return result;
  }
  function file(packet: Packet): FileHandle {
    const result = handle(packet);
    if (result.kind !== 'file') throw new RequestError(STATUS.FAILURE);
    return result.file;
  }
  function register(id: number, value: Handle): void {
    const token = u32(nextHandle++);
    handles.set(token.toString('hex'), value);
    send(RESPONSE.HANDLE, u32(id), string(token));
  }
  async function name(filename: string, directory: string): Promise<Buffer> {
    return Buffer.concat([string(filename), string(filename), attributes(await lstat(path.join(directory, filename)))]);
  }

  async function request(payload: Buffer): Promise<void> {
    const packet = new Packet(payload);
    const type = packet.byte();
    if (type === REQUEST.INIT) {
      if (initialized || packet.integer() !== 3) throw new RequestError(STATUS.BAD_MESSAGE);
      packet.done();
      initialized = true;
      send(RESPONSE.VERSION, u32(3), string('posix-rename@openssh.com'), string('1'));
      return;
    }
    if (!initialized) throw new RequestError(STATUS.BAD_MESSAGE);
    const id = packet.integer();
    counts.requests++;
    try {
      switch (type) {
        case REQUEST.LSTAT:
        case REQUEST.STAT: {
          const target = local(packet.text()); packet.done();
          send(RESPONSE.ATTRS, u32(id), attributes(await lstat(target)));
          break;
        }
        case REQUEST.REALPATH: {
          const target = await realpath(local(packet.text())); packet.done();
          const relative = path.relative(root, target);
          if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new RequestError(STATUS.PERMISSION_DENIED);
          const remote = `/${relative.split(path.sep).join('/')}`;
          send(RESPONSE.NAME, u32(id), u32(1), string(remote), string(remote), u32(0));
          break;
        }
        case REQUEST.OPENDIR: {
          if (handles.size >= MAX_HANDLES) throw new RequestError(STATUS.FAILURE);
          const target = local(packet.text()); packet.done();
          const names = (await readdir(target)).sort();
          if (names.length > 128) throw new RequestError(STATUS.FAILURE);
          register(id, { kind: 'directory', local: target, names, position: -1 });
          break;
        }
        case REQUEST.READDIR: {
          const directory = handle(packet); packet.done();
          if (directory.kind !== 'directory') throw new RequestError(STATUS.FAILURE);
          if (directory.position === -1) {
            // A dot-only first batch exercises ssh2's filtering of these entries.
            directory.position = 0;
            const info = attributes(await lstat(directory.local));
            send(RESPONSE.NAME, u32(id), u32(2), string('.'), string('.'), info, string('..'), string('..'), info);
          } else if (directory.position === directory.names.length) status(id, STATUS.EOF);
          else {
            const entries = directory.names.slice(directory.position, directory.position + 2);
            directory.position += entries.length;
            send(RESPONSE.NAME, u32(id), u32(entries.length), ...await Promise.all(entries.map(entry => name(entry, directory.local))));
          }
          break;
        }
        case REQUEST.OPEN: {
          if (handles.size >= MAX_HANDLES) throw new RequestError(STATUS.FAILURE);
          const target = local(packet.text());
          const flags = utils.sftp.flagsToString(packet.integer());
          const mode = packet.mode(); packet.done();
          if (flags !== 'r' && flags !== 'wx') throw new RequestError(STATUS.PERMISSION_DENIED);
          register(id, { kind: 'file', file: await open(target, flags, mode ?? 0o600) });
          break;
        }
        case REQUEST.FSTAT: {
          const opened = file(packet); packet.done();
          send(RESPONSE.ATTRS, u32(id), attributes(await opened.stat()));
          break;
        }
        case REQUEST.FSETSTAT: {
          const opened = file(packet);
          const mode = packet.mode(); packet.done();
          if (mode !== undefined) await opened.chmod(mode & 0o777);
          status(id);
          break;
        }
        case REQUEST.READ: {
          const opened = file(packet); const offset = packet.offset64(); const length = packet.integer(); packet.done();
          if (length > MAX_PACKET || offset + length > MAX_FILE + MAX_PACKET) throw new RequestError(STATUS.BAD_MESSAGE);
          const bytes = Buffer.alloc(Math.min(length, 8191));
          const result = await opened.read(bytes, 0, bytes.length, offset);
          counts.reads++;
          if (result.bytesRead === 0) status(id, STATUS.EOF);
          else send(RESPONSE.DATA, u32(id), string(bytes.subarray(0, result.bytesRead)));
          break;
        }
        case REQUEST.WRITE: {
          const opened = file(packet); const offset = packet.offset64(); const bytes = packet.buffer(); packet.done();
          if (offset + bytes.length > MAX_FILE) throw new RequestError(STATUS.BAD_MESSAGE);
          let used = 0;
          while (used < bytes.length) {
            const result = await opened.write(bytes, used, bytes.length - used, offset + used);
            if (result.bytesWritten === 0) throw new RequestError(STATUS.FAILURE);
            used += result.bytesWritten;
          }
          counts.writes++;
          status(id);
          break;
        }
        case REQUEST.CLOSE: {
          const token = packet.buffer().toString('hex'); packet.done();
          const opened = handles.get(token);
          if (!opened) throw new RequestError(STATUS.FAILURE);
          handles.delete(token);
          if (opened.kind === 'file') await opened.file.close();
          status(id);
          break;
        }
        case REQUEST.MKDIR: {
          const target = local(packet.text()); const mode = packet.mode(); packet.done();
          await mkdir(target, { mode: mode ?? 0o700 }); status(id);
          break;
        }
        case REQUEST.REMOVE: {
          const target = local(packet.text()); packet.done(); await unlink(target); status(id);
          break;
        }
        case REQUEST.RENAME: {
          const source = local(packet.text()); const target = local(packet.text()); packet.done();
          // SFTP v3 rename must fail if a destination exists.
          await link(source, target); await unlink(source); status(id);
          break;
        }
        case REQUEST.EXTENDED: {
          if (packet.text() !== 'posix-rename@openssh.com') throw new RequestError(STATUS.OP_UNSUPPORTED);
          const source = local(packet.text()); const target = local(packet.text()); packet.done();
          await rename(source, target); counts.posixRenames++; status(id);
          break;
        }
        default: throw new RequestError(STATUS.OP_UNSUPPORTED);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const mapped = error instanceof RequestError ? error.status : code === 'ENOENT' ? STATUS.NO_SUCH_FILE
        : code === 'EACCES' || code === 'EPERM' ? STATUS.PERMISSION_DENIED : STATUS.FAILURE;
      if (!(error instanceof RequestError) && !['ENOENT', 'EEXIST', 'ENOTDIR'].includes(code ?? '')) failures.push(`SFTP request ${type}: ${code ?? 'unexpected fixture error'}`);
      status(id, mapped);
    }
  }

  channel.on('data', (chunk: Buffer) => {
    if (closed) return;
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > MAX_PACKET * 2) { failures.push('SFTP receive buffer exceeded its limit.'); channel.destroy(); return; }
    while (pending.length >= 4) {
      const length = pending.readUInt32BE();
      if (length < 1 || length > MAX_PACKET) { failures.push('Invalid SFTP packet length.'); channel.destroy(); return; }
      if (pending.length < length + 4) break;
      const payload = Buffer.from(pending.subarray(4, 4 + length));
      pending = pending.subarray(4 + length);
      if (++queued > 32) { failures.push('Too many pending SFTP requests.'); channel.destroy(); return; }
      queue = queue.then(async () => { if (!closed) await request(payload); }).catch(() => {
        failures.push('Malformed SFTP request.'); channel.destroy();
      }).finally(() => { queued--; });
    }
  });
  channel.on('error', () => { /* Disconnects are expected when the CLI closes its transport. */ });
  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    channel.destroy();
    closing = queue.then(async () => {
      const opened = [...handles.values()]; handles.clear();
      await Promise.all(opened.map(item => item.kind === 'file' ? item.file.close().catch(() => undefined) : undefined));
    });
    return closing;
  }
  channel.once('close', () => { void close(); });
  return { close };
}

/** ssh2's ed25519 generator occasionally emits a key its own parser rejects (about 1 in 200); retry until it parses. */
export function generateEd25519(options?: { passphrase: string; cipher: string; rounds: number }): { private: string; public: string } {
  for (let attempt = 0; attempt < 20; attempt++) {
    const pair = options ? utils.generateKeyPairSync('ed25519', options) : utils.generateKeyPairSync('ed25519');
    const parsed = utils.parseKey(pair.private, options?.passphrase);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) return pair;
  }
  throw new Error('Could not generate an ephemeral ed25519 key.');
}

export async function startSftpServer(serverRoot: string): Promise<SftpFixture> {
  const root = await realpath(serverRoot);
  const keys = generateEd25519();
  const parsed = utils.parseKey(keys.private);
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('Could not generate the ephemeral SSH host key.');
  const hostKeySha256 = `SHA256:${createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=$/u, '')}`;
  const username = 'remote-mcp-fixture';
  const password = randomBytes(24).toString('base64url');
  const client = generateEd25519();
  const clientKey = utils.parseKey(client.public);
  if (clientKey instanceof Error || Array.isArray(clientKey)) throw new Error('Could not generate the ephemeral client key.');
  const accepted: string[] = [];
  const counts: SftpFixtureCounts = { connections: 0, authentications: 0, requests: 0, reads: 0, writes: 0, posixRenames: 0 };
  const failures: string[] = [];
  const sessions = new Set<ReturnType<typeof serve>>();
  const sockets = new Set<Socket>();
  const ssh = new Server({ hostKeys: [keys.private], ident: 'RemoteMCPIntegrationFixture' }, client => {
    client.on('error', () => { /* Host-pin rejection closes an unauthenticated connection. */ });
    client.on('authentication', context => {
      if (context.method === 'password' && context.username === username && context.password === password) {
        counts.authentications++; accepted.push('password'); context.accept();
      } else if (context.method === 'publickey' && context.username === username && context.key.algo === clientKey.type
        && context.key.data.equals(clientKey.getPublicSSH())) {
        // Without a signature the client is only asking whether the key is acceptable.
        if (!context.signature || !context.blob) { context.accept(); return; }
        if (clientKey.verify(context.blob, context.signature, context.hashAlgo) !== true) { context.reject(['password', 'publickey']); return; }
        counts.authentications++; accepted.push('publickey'); context.accept();
      } else context.reject(['password', 'publickey']);
    });
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('subsystem', (acceptChannel, reject, info) => {
        if (info.name !== 'sftp') { reject(); return; }
        sessions.add(serve(acceptChannel(), root, counts, failures));
      });
    }));
  });
  ssh.on('error', () => { failures.push('Unexpected SSH server error.'); });
  const server = createServer(socket => {
    counts.connections++;
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    socket.setNoDelay(true);
    ssh.injectSocket(socket); // Documented public API; these are actual TCP sockets.
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The loopback server did not receive a TCP port.');
  let closing: Promise<void> | undefined;
  return {
    host: '127.0.0.1', port: address.port, hostKeySha256, username, password, clientPrivateKey: client.private, accepted, counts, failures,
    close() {
      closing ??= (async () => {
        const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        for (const socket of sockets) socket.destroy();
        await Promise.all([...sessions].map(session => session.close()));
        await stopped;
      })();
      return closing;
    },
  };
}
