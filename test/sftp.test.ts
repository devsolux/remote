import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { chmod, link, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import type { Config } from 'node-ssh';
import type { FileEntryWithStats, Stats } from 'ssh2';
import type { RemoteError } from '../src/errors.js';
import { connectSftp, encryptedPrivateKey, type SshSession } from '../src/remote/sftp.js';
import { resolvePrivateKeyPath } from '../src/remote/ssh-key-path.js';
import { generateEd25519 } from './helpers/sftp-server.js';
import type { PartialCommitError, RemoteLimits, SFTPDefinition } from '../src/remote/types.js';

type Callback<T> = (error: Error | undefined, value: T) => void;
type Done = (error?: Error | null) => void;
type Node = { type: 'file' | 'directory' | 'link'; data: Buffer; mode: number; size?: number; target?: string };
const limits: RemoteLimits = { maxFiles: 20, maxFileBytes: 1024, maxTotalBytes: 4096, timeoutMs: 1000 };
const hostKey = Buffer.from('deterministic-test-host-public-key');
const fingerprint = `SHA256:${createHash('sha256').update(hostKey).digest('base64').replace(/=$/u, '')}`;
const definition: SFTPDefinition = { type: 'sftp', host: 'sftp.example.test', root: '/project', hostKeySha256: fingerprint, credential: 'test' };
const credential = { type: 'sftp' as const, username: 'user', password: 'test-secret-never-log' };
const protocolError = (code: number, message = 'server error') => Object.assign(new Error(message), { code });

function attrs(node: Node): Stats {
  return {
    mode: node.mode, uid: 1000, gid: 1000, size: node.size ?? node.data.length, atime: 1, mtime: 1,
    isDirectory: () => node.type === 'directory', isFile: () => node.type === 'file', isSymbolicLink: () => node.type === 'link',
    isBlockDevice: () => false, isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false,
  };
}

class FakeSftp extends EventEmitter {
  readonly nodes = new Map<string, Node>([
    ['/', { type: 'directory', data: Buffer.alloc(0), mode: 0o755 }],
    ['/project', { type: 'directory', data: Buffer.alloc(0), mode: 0o755 }],
  ]);
  readonly handles = new Map<string, { path: string; node: Node; index: number }>();
  readonly operations: string[] = [];
  readonly removed: string[] = [];
  private nextHandle = 0;
  supportsOverwrite = true;
  hangRead = false;
  onRead: (() => void) | undefined;
  afterUpload: (() => void) | undefined;
  invalidListingName: string | undefined;
  forceTempCollision = false;
  renameCount = 0;
  failRenameAt = 0;
  loseRenameAt = 0;
  writeCount = 0;
  emptyInitialBatch = false;

  put(name: string, data: string | Buffer, mode = 0o644) { this.nodes.set(`/project/${name}`, { type: 'file', data: Buffer.from(data), mode }); }
  private handle(name: string, node: Node): Buffer { const key = String(++this.nextHandle); this.handles.set(key, { path: name, node, index: 0 }); return Buffer.from(key); }
  lstat(name: string, callback: Callback<Stats>) {
    this.operations.push(`lstat ${name}`);
    const node = this.nodes.get(name);
    callback(node ? undefined : protocolError(2), node ? attrs(node) : undefined as unknown as Stats);
  }
  realpath(name: string, callback: Callback<string>) { const node = this.nodes.get(name); callback(node ? undefined : protocolError(2), node?.target ?? name); }
  opendir(name: string, callback: Callback<Buffer>) { this.operations.push(`opendir ${name}`); callback(undefined, this.handle(name, this.nodes.get(name)!)); }
  readdir(handle: Buffer, callback: Callback<FileEntryWithStats[]>) {
    assert.ok(Buffer.isBuffer(handle), 'adapter must request bounded batches through a handle');
    if (this.emptyInitialBatch) { this.emptyInitialBatch = false; callback(undefined, []); return; }
    const state = this.handles.get(handle.toString())!;
    const entries = [...this.nodes].filter(([name]) => name !== state.path && path.posix.dirname(name) === state.path).map(([name, node]) => ({
      filename: this.invalidListingName ?? path.posix.basename(name), longname: 'entry', attrs: attrs(node),
    })).reverse();
    if (state.index >= entries.length) { callback(protocolError(1), []); return; }
    const batch = entries.slice(state.index, state.index + 2); state.index += batch.length;
    callback(undefined, batch);
  }
  open(name: string, flags: string, optionsOrCallback: { mode: number } | Callback<Buffer>, maybeCallback?: Callback<Buffer>) {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!;
    this.operations.push(`open ${flags} ${name}`);
    if (flags === 'wx') {
      if (this.forceTempCollision) this.nodes.set(name, { type: 'file', data: Buffer.from('unrelated'), mode: 0o644 });
      if (this.nodes.has(name)) { callback(protocolError(4), Buffer.alloc(0)); return; }
      this.nodes.set(name, { type: 'file', data: Buffer.alloc(0), mode: typeof optionsOrCallback === 'function' ? 0o600 : optionsOrCallback.mode });
    }
    const node = this.nodes.get(name);
    callback(node ? undefined : protocolError(2), node ? this.handle(name, node) : Buffer.alloc(0));
  }
  fstat(handle: Buffer, callback: Callback<Stats>) { callback(undefined, attrs(this.handles.get(handle.toString())!.node)); }
  read(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | undefined, count: number, data: Buffer, position: number) => void) {
    this.onRead?.();
    if (this.hangRead) return;
    const node = this.handles.get(handle.toString())!.node;
    const count = Math.max(0, Math.min(3, length, node.data.length - position));
    node.data.copy(buffer, offset, position, position + count);
    callback(undefined, count, buffer, position);
  }
  write(handle: Buffer, buffer: Buffer, offset: number, length: number, position: number, callback: Done) {
    const node = this.handles.get(handle.toString())!.node;
    const next = Buffer.alloc(Math.max(node.data.length, position + length)); node.data.copy(next);
    buffer.copy(next, position, offset, offset + length); node.data = next;
    this.writeCount++;
    callback();
  }
  fchmod(handle: Buffer, mode: number, callback: Done) { this.handles.get(handle.toString())!.node.mode = mode; callback(); }
  close(handle: Buffer, callback: Done) {
    const state = this.handles.get(handle.toString());
    this.handles.delete(handle.toString());
    if (state?.path.includes('.remote-mcp-')) this.afterUpload?.();
    callback();
  }
  mkdir(name: string, options: { mode: number }, callback: Done) { this.nodes.set(name, { type: 'directory', data: Buffer.alloc(0), mode: options.mode }); callback(); }
  unlink(name: string, callback: Done) { this.removed.push(name); this.nodes.delete(name); callback(); }
  rename(source: string, destination: string, callback: Done) {
    if (this.nodes.has(destination)) { callback(protocolError(4)); return; }
    this.replace(source, destination, callback);
  }
  ext_openssh_rename(source: string, destination: string, callback: Done) {
    if (!this.supportsOverwrite) throw new Error('Server does not support this extended request');
    this.replace(source, destination, callback);
  }
  private replace(source: string, destination: string, callback: Done) {
    this.renameCount++;
    if (this.renameCount === this.failRenameAt) { callback(protocolError(4, `server echoed ${credential.password}`)); return; }
    this.nodes.set(destination, this.nodes.get(source)!); this.nodes.delete(source);
    if (this.renameCount !== this.loseRenameAt) callback();
  }
}

type SftpChannel = Awaited<ReturnType<SshSession['requestSFTP']>>;

/** Behaves like node-ssh: connect resolves on ready and rejects with ssh2's error; the connection then stays observable. */
class FakeSsh extends EventEmitter implements SshSession {
  readonly sftpServer = new FakeSftp();
  config: Config | undefined;
  connection: FakeSsh | null = null;
  destroyed = false;
  disposed = false;
  suppliedHostKey = hostKey;
  failure: (Error & { level?: string }) | undefined;
  async connect(config: Config) {
    this.config = config;
    await Promise.resolve();
    if (this.failure) throw this.failure;
    const verify = config.hostVerifier as ((key: Buffer) => boolean);
    if (!verify(this.suppliedHostKey)) throw new Error(`key rejected ${credential.password}`);
    this.connection = this;
    return this;
  }
  async requestSFTP() { return this.sftpServer as unknown as SftpChannel; }
  dispose() { this.disposed = true; this.connection = null; }
  destroy() { if (!this.destroyed) { this.destroyed = true; queueMicrotask(() => this.emit('close')); } return this; }
}

async function fixture(fake = new FakeSsh(), configured: RemoteLimits = limits, def: SFTPDefinition = definition) {
  const remote = await connectSftp(def, credential, configured, { createSession: () => fake });
  return { fake, sftp: fake.sftpServer, remote };
}

test('SFTP requires an exact pinned SHA256 host key and keeps credentials out of errors', async () => {
  let created = false;
  await assert.rejects(connectSftp({ ...definition, hostKeySha256: '' }, credential, limits, { createSession: () => { created = true; return new FakeSsh(); } }), { code: 'INVALID_CONFIG' });
  assert.equal(created, false);
  const wrong = new FakeSsh(); wrong.suppliedHostKey = Buffer.from('different key');
  await assert.rejects(fixture(wrong), (error: Error) => { assert.equal(error.message.includes(credential.password), false); return true; });
  assert.equal(wrong.disposed, true);
  const { fake, remote } = await fixture();
  assert.equal(fake.config?.tryKeyboard, false);
  assert.equal(fake.config?.password, credential.password);
  assert.equal(fake.config?.hostHash, undefined, 'the verifier receives raw host key bytes');
  assert.deepEqual(remote.capabilities, { conditionalWrites: false, atomicBatch: false });
  await remote.close();
});

const plainKey = generateEd25519().private;
const encryptedKey = generateEd25519({ passphrase: 'fixture-passphrase', cipher: 'aes256-ctr', rounds: 4 }).private;
const never = () => { throw new Error('must not connect'); };

/** A loopback listener that counts TCP connections, proving key problems are found before any network use. */
async function connectionCounter(t: import('node:test').TestContext) {
  let connections = 0;
  const server = net.createServer(socket => { connections++; socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { port: (server.address() as net.AddressInfo).port, count: () => connections };
}

test('SFTP accepts private-key credentials and rejects mixed authentication modes before connecting', async t => {
  const fake = new FakeSsh();
  const remote = await connectSftp(definition, { type: 'sftp', username: 'user', privateKey: encryptedKey, passphrase: 'fixture-passphrase' }, limits, { createSession: () => fake });
  const used = fake.config?.privateKey as Buffer;
  assert(Buffer.isBuffer(used) && used.every(byte => byte === 0), 'stored key bytes are zero-filled once the handshake is done');
  assert.equal(fake.config?.passphrase, 'fixture-passphrase');
  assert.deepEqual(fake.config?.authHandler, ['publickey'], 'only the configured method is offered; no silent password fallback');
  assert.equal(fake.config?.password, undefined);
  assert.equal(fake.config?.agentForward, false);
  await remote.close();
  await assert.rejects(connectSftp(definition, { ...credential, privateKey: plainKey }, limits, { createSession: never }), { code: 'INVALID_CONFIG' });
  // A passphrase-protected key without its passphrase is refused before node-ssh is even created.
  await assert.rejects(connectSftp(definition, { type: 'sftp', username: 'user', privateKey: encryptedKey }, limits, { createSession: never }), { code: 'INVALID_CONFIG' });
  // A wrong passphrase or a non-key fails inside ssh2's parser, before node-ssh opens a socket, without echoing input.
  const listener = await connectionCounter(t);
  const local = { ...definition, host: '127.0.0.1', port: listener.port };
  for (const bad of [{ privateKey: encryptedKey, passphrase: 'wrong-passphrase' }, { privateKey: 'not a key test-secret-never-log' }]) {
    await assert.rejects(connectSftp(local, { type: 'sftp', username: 'user', ...bad }, limits),
      (error: RemoteError) => error.code === 'INVALID_CONFIG' && !error.message.includes('wrong-passphrase') && !error.message.includes('test-secret'));
  }
  assert.equal(listener.count(), 0, 'no TCP connection was opened');
  const password = new FakeSsh();
  await (await connectSftp(definition, credential, limits, { createSession: () => password })).close();
  assert.deepEqual(password.config?.authHandler, ['password']);
});

test('encrypted private keys are recognised in OpenSSH, PEM, PKCS#8 and PuTTY formats without decoding key material', () => {
  assert.equal(encryptedPrivateKey(Buffer.from(plainKey)), false);
  assert.equal(encryptedPrivateKey(Buffer.from(encryptedKey)), true);
  const pkcs8 = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'x' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  assert.equal(encryptedPrivateKey(Buffer.from(pkcs8)), true);
  const pkcs1 = generateKeyPairSync('rsa', { modulusLength: 1024, privateKeyEncoding: { type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'x' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey;
  assert.equal(encryptedPrivateKey(Buffer.from(pkcs1)), true);
  const plainPkcs1 = generateKeyPairSync('rsa', { modulusLength: 1024, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey;
  assert.equal(encryptedPrivateKey(Buffer.from(plainPkcs1)), false);
  assert.equal(encryptedPrivateKey(Buffer.from('PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n')), false);
  assert.equal(encryptedPrivateKey(Buffer.from('PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: aes256-cbc\n')), true);
  assert.equal(encryptedPrivateKey(Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----\n!!!\n-----END OPENSSH PRIVATE KEY-----')), false);
});

test('privateKeyPath accepts absolute and ~/ paths on every OS and refuses relative, ~user and network paths', () => {
  assert.equal(resolvePrivateKeyPath('~/.ssh/id_ed25519', { platform: 'linux', homeDir: '/home/me' }), '/home/me/.ssh/id_ed25519');
  assert.equal(resolvePrivateKeyPath('/Users/me/.ssh/id_ed25519', { platform: 'darwin', homeDir: '/ignored' }), '/Users/me/.ssh/id_ed25519');
  assert.equal(resolvePrivateKeyPath('~/.ssh/../.ssh/id_rsa', { platform: 'darwin', homeDir: '/Users/me' }), '/Users/me/.ssh/id_rsa');
  assert.equal(resolvePrivateKeyPath('~\\.ssh\\id_ed25519', { platform: 'win32', homeDir: 'C:\\Users\\me' }), 'C:\\Users\\me\\.ssh\\id_ed25519');
  assert.equal(resolvePrivateKeyPath('~/.ssh/id_ed25519', { platform: 'win32', homeDir: 'C:\\Users\\me' }), 'C:\\Users\\me\\.ssh\\id_ed25519');
  assert.equal(resolvePrivateKeyPath('C:/Users/me/.ssh/id_ed25519', { platform: 'win32' }), 'C:\\Users\\me\\.ssh\\id_ed25519');
  assert.equal(resolvePrivateKeyPath('D:\\keys\\deploy', { platform: 'win32' }), 'D:\\keys\\deploy');
  for (const [value, platform] of [['id_ed25519', 'linux'], ['.ssh/id_ed25519', 'darwin'], ['~other/.ssh/id', 'linux'], ['~', 'linux'], ['~\\.ssh\\id', 'linux'],
    ['\\\\server\\share\\id', 'win32'], ['//server/share/id', 'win32'], ['keys\\id', 'win32'], ['/', 'linux'], ['C:\\', 'win32'], ['/key\nx', 'linux'], ['', 'linux']] as const) {
    assert.throws(() => resolvePrivateKeyPath(value, { platform, homeDir: platform === 'win32' ? 'C:\\Users\\me' : '/home/me' }), { code: 'INVALID_CONFIG' }, `${JSON.stringify(value)} on ${platform}`);
  }
  // A .pub file is the public half; naming it is refused with the fix, on every OS and in any letter case.
  for (const [value, platform] of [['~/.ssh/app_ed25519.pub', 'linux'], ['/Users/me/.ssh/id_rsa.pub', 'darwin'], ['C:\\Users\\me\\.ssh\\deploy.PUB', 'win32'], ['~/.ssh/deploy.Pub', 'win32']] as const) {
    assert.throws(() => resolvePrivateKeyPath(value, { platform, homeDir: platform === 'win32' ? 'C:\\Users\\me' : '/home/me' }),
      (error: RemoteError) => error.code === 'INVALID_CONFIG' && /public key/.test(error.message) && /without \.pub/.test(error.message), `${value} on ${platform}`);
  }
  // Only the extension counts: a private key whose name merely contains "pub" is accepted.
  assert.equal(resolvePrivateKeyPath('~/.ssh/pub_deploy', { platform: 'linux', homeDir: '/home/me' }), '/home/me/.ssh/pub_deploy');
  assert.equal(resolvePrivateKeyPath('~/.ssh/deploy.pubkey', { platform: 'linux', homeDir: '/home/me' }), '/home/me/.ssh/deploy.pubkey');
});

test('SFTP agent authentication uses only the agent and refuses missing or foreign sockets', async t => {
  const agentDefinition: SFTPDefinition = { type: 'sftp', host: 'sftp.example.test', root: '/project', hostKeySha256: fingerprint, auth: 'agent', username: 'deploy' };
  await assert.rejects(connectSftp(agentDefinition, undefined, limits, { env: {}, platform: 'linux', createSession: never }),
    (error: RemoteError) => error.code === 'NOT_SUPPORTED' && /SSH_AUTH_SOCK/.test(error.message));
  await assert.rejects(connectSftp(agentDefinition, undefined, limits, { env: { SSH_AUTH_SOCK: '/nonexistent/agent.sock' }, platform: 'linux', createSession: never }),
    { code: 'NOT_SUPPORTED' });
  await assert.rejects(connectSftp(agentDefinition, undefined, limits, { env: { SSH_AUTH_SOCK: 'relative.sock' }, platform: 'linux', createSession: never }),
    { code: 'INVALID_CONFIG' });
  // Windows uses the OpenSSH agent pipe by default and accepts only named pipes.
  const windows = new FakeSsh();
  await (await connectSftp(agentDefinition, undefined, limits, { env: {}, platform: 'win32', createSession: () => windows })).close();
  assert.equal(windows.config?.agent, '\\\\.\\pipe\\openssh-ssh-agent');
  assert.deepEqual(windows.config?.authHandler, ['agent']);
  await assert.rejects(connectSftp({ ...agentDefinition, agentSocket: 'C:\\agent' }, undefined, limits, { platform: 'win32', createSession: never }), { code: 'INVALID_CONFIG' });
  // PuTTY's Pageant is reachable through ssh2 on Windows only.
  const pageant = new FakeSsh();
  await (await connectSftp({ ...agentDefinition, agentSocket: 'pageant' }, undefined, limits, { platform: 'win32', createSession: () => pageant })).close();
  assert.equal(pageant.config?.agent, 'pageant');
  await assert.rejects(connectSftp({ ...agentDefinition, agentSocket: 'pageant' }, undefined, limits, { platform: 'linux', createSession: never }), { code: 'INVALID_CONFIG' });
  if (process.platform === 'win32') return;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'remote-agent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = path.join(directory, 'agent.sock');
  const server = net.createServer(); await new Promise<void>(resolve => server.listen(socketPath, resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const fake = new FakeSsh();
  const remote = await connectSftp(agentDefinition, undefined, limits, { env: { SSH_AUTH_SOCK: socketPath }, createSession: () => fake });
  assert.equal(fake.config?.agent, socketPath);
  assert.deepEqual(fake.config?.authHandler, ['agent']);
  assert.equal(fake.config?.username, 'deploy');
  assert.equal(fake.config?.password, undefined);
  assert.equal(fake.config?.privateKey, undefined);
  assert.match(remote.identity, /^sftp:.*agent:deploy:/u);
  await remote.close();
  // A regular file where the socket should be is refused.
  await writeFile(path.join(directory, 'file'), '');
  await assert.rejects(connectSftp({ ...agentDefinition, agentSocket: path.join(directory, 'file') }, undefined, limits, { createSession: never }), { code: 'NOT_SUPPORTED' });
});

test('SFTP privateKeyPath files must be private, regular, unencrypted keys and are wiped after connecting', { skip: process.platform === 'win32' ? 'POSIX ownership and permission rules; Windows ACLs have their own test.' : false }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'remote-private-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyFile = path.join(directory, 'id_ed25519');
  await writeFile(keyFile, plainKey, { mode: 0o600 });
  const fileDefinition: SFTPDefinition = { type: 'sftp', host: 'sftp.example.test', root: '/project', hostKeySha256: fingerprint, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: keyFile };
  const fake = new FakeSsh();
  const remote = await connectSftp(fileDefinition, undefined, limits, { createSession: () => fake });
  assert.deepEqual(fake.config?.authHandler, ['publickey']);
  const used = fake.config?.privateKey as Buffer;
  assert(Buffer.isBuffer(used) && used.every(byte => byte === 0), 'key bytes are zero-filled once the handshake is done');
  await remote.close();

  await chmod(keyFile, 0o644);
  await assert.rejects(connectSftp(fileDefinition, undefined, limits, { createSession: never }), (error: RemoteError) => error.code === 'ACCESS_DENIED' && /chmod 600/.test(error.message));
  await chmod(keyFile, 0o600);
  const alias = path.join(directory, 'alias');
  await symlink(keyFile, alias);
  await assert.rejects(connectSftp({ ...fileDefinition, privateKeyPath: alias }, undefined, limits, { createSession: never }), { code: 'ACCESS_DENIED' });
  const hard = path.join(directory, 'hard');
  await link(keyFile, hard);
  await assert.rejects(connectSftp(fileDefinition, undefined, limits, { createSession: never }), { code: 'ACCESS_DENIED' });
  await rm(hard);
  // Public key contents are refused with the fix even when the file is not named .pub, and before any connection.
  const pair = generateEd25519();
  for (const [name, contents] of [['openssh_public', pair.public], ['pem_public', generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()],
    ['rfc4716_public', '---- BEGIN SSH2 PUBLIC KEY ----\nAAAAC3NzaC1lZDI1NTE5\n---- END SSH2 PUBLIC KEY ----\n']] as const) {
    const publicFile = path.join(directory, name);
    await writeFile(publicFile, contents, { mode: 0o600 });
    await assert.rejects(connectSftp({ ...fileDefinition, privateKeyPath: publicFile }, undefined, limits, { createSession: never }),
      (error: RemoteError) => error.code === 'INVALID_CONFIG' && /public key/.test(error.message), name);
  }
  const encryptedFile = path.join(directory, 'id_encrypted');
  await writeFile(encryptedFile, encryptedKey, { mode: 0o600 });
  await assert.rejects(connectSftp({ ...fileDefinition, privateKeyPath: encryptedFile }, undefined, limits, { createSession: never }),
    (error: RemoteError) => error.code === 'NOT_SUPPORTED' && /ssh-add/.test(error.message));
  await assert.rejects(connectSftp({ ...fileDefinition, privateKeyPath: 'relative/key' }, undefined, limits, { createSession: never }), { code: 'INVALID_CONFIG' });
  await assert.rejects(connectSftp({ ...fileDefinition, privateKeyPath: path.join(directory, 'missing') }, undefined, limits, { createSession: never }), { code: 'INVALID_CONFIG' });
  // ~/ resolves against the user's home directory, as OpenSSH does.
  const home = new FakeSsh();
  const viaHome = await connectSftp({ ...fileDefinition, privateKeyPath: '~/id_ed25519' }, undefined, limits, { homeDir: directory, createSession: () => home });
  assert.deepEqual(home.config?.authHandler, ['publickey']);
  assert.match(viaHome.identity, /^sftp:private-key-path:deploy:/u);
  await viaHome.close();
});

test('SFTP privateKeyPath on Windows applies OpenSSH for Windows ACL rules', { skip: process.platform !== 'win32' ? 'Requires Windows file ACLs.' : false }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'remote-private-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const keyFile = path.join(directory, 'id_ed25519');
  await writeFile(keyFile, plainKey);
  const fileDefinition: SFTPDefinition = { type: 'sftp', host: 'sftp.example.test', root: '/project', hostKeySha256: fingerprint, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: keyFile };
  // A file in the user's temporary directory inherits access for this user, SYSTEM and Administrators only.
  const fake = new FakeSsh();
  await (await connectSftp(fileDefinition, undefined, limits, { createSession: () => fake })).close();
  assert.deepEqual(fake.config?.authHandler, ['publickey']);
  // Granting Everyone read access is refused, as OpenSSH for Windows does.
  await new Promise<void>((resolve, reject) => execFile('icacls', [keyFile, '/grant', '*S-1-1-0:R'], error => error ? reject(error) : resolve()));
  await assert.rejects(connectSftp(fileDefinition, undefined, limits, { createSession: never }), { code: 'ACCESS_DENIED' });
});

test('SFTP reports a rejected identity as an access error naming the method, never the secret', async () => {
  const rejecting = new FakeSsh();
  rejecting.failure = Object.assign(new Error(`All configured authentication methods failed ${credential.password}`), { level: 'client-authentication' });
  await assert.rejects(connectSftp(definition, credential, limits, { createSession: () => rejecting }),
    (error: RemoteError) => error.code === 'ACCESS_DENIED' && /password/.test(error.message) && !error.message.includes(credential.password));
  const refused = new FakeSsh();
  refused.failure = Object.assign(new Error('connect ECONNREFUSED'), { level: 'client-socket' });
  await assert.rejects(connectSftp(definition, credential, limits, { createSession: () => refused }),
    (error: RemoteError) => error.code === 'IO_ERROR' && /host, port/.test(error.message));
});

test('SFTP rejects traversal, protocol control bytes and malformed listing names', async () => {
  const { sftp, remote } = await fixture();
  const before = sftp.operations.length;
  for (const name of ['../outside', '/absolute', 'a\\b', 'a\r\nb', 'a\0b', 'a//b']) {
    await assert.rejects(async () => remote.read(name), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(sftp.operations.length, before);
  sftp.put('file', 'text'); sftp.invalidListingName = '../escape';
  await assert.rejects(remote.list());
  assert.equal(sftp.operations.some((item) => item.includes('escape')), false);
  await remote.close();
});

test('SFTP lstat and canonical checks reject links in roots, parents and target entries', async () => {
  const fake = new FakeSsh();
  fake.sftpServer.nodes.set('/project/link', { type: 'link', data: Buffer.alloc(0), mode: 0o777, target: '/outside' });
  const { remote } = await fixture(fake);
  await assert.rejects(remote.read('link'), { code: 'ACCESS_DENIED' });
  await assert.rejects(remote.read('link/secret'), { code: 'ACCESS_DENIED' });
  await assert.rejects(remote.list(), { code: 'ACCESS_DENIED' });
  await remote.close();
  const root = new FakeSsh(); root.sftpServer.nodes.set('/linked', { type: 'link', data: Buffer.alloc(0), mode: 0o777, target: '/project' });
  await assert.rejects(fixture(root, limits, { ...definition, root: '/linked' }), { code: 'ACCESS_DENIED' });
  assert.equal(root.disposed, true);
});

test('SFTP reads exact bounded bytes and lists using bounded directory handles', async () => {
  const { sftp, remote } = await fixture();
  sftp.put('z.bin', Buffer.from([0, 255, 1, 2, 13, 10])); sftp.put('a.txt', 'a');
  sftp.nodes.set('/project/empty', { type: 'directory', data: Buffer.alloc(0), mode: 0o755 });
  sftp.emptyInitialBatch = true;
  const listing = await remote.list();
  assert.deepEqual(listing.files.map((entry) => entry.path), ['a.txt', 'z.bin']);
  assert.deepEqual(listing.directories, ['empty']);
  const read = await remote.read('z.bin');
  assert.deepEqual(read.data, Buffer.from([0, 255, 1, 2, 13, 10]));
  assert.match(read.revision, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(sftp.handles.size, 0);
  await remote.close();
});

test('SFTP enforces both declared and actual byte limits and closes read handles', async () => {
  const { sftp, remote } = await fixture();
  sftp.put('large', 'x'.repeat(1025));
  await assert.rejects(remote.read('large'), { code: 'LIMIT_EXCEEDED' });
  sftp.nodes.get('/project/large')!.size = 1;
  await assert.rejects(remote.read('large'), { code: 'LIMIT_EXCEEDED' });
  assert.equal(sftp.handles.size, 0);
  await remote.close();
  const crowded = new FakeSsh(); crowded.sftpServer.put('a', '1'); crowded.sftpServer.put('b', '2'); crowded.sftpServer.put('c', '3');
  const bounded = await fixture(crowded, { ...limits, maxFiles: 1 });
  await assert.rejects(bounded.remote.list(), { code: 'LIMIT_EXCEEDED' });
  assert.equal(bounded.sftp.handles.size, 0);
  await bounded.remote.close();
});

test('SFTP stages exclusive temporary files and preserves existing permission bits on overwrite', async () => {
  const { sftp, remote } = await fixture(); sftp.put('old.txt', 'old', 0o640);
  const old = await remote.read('old.txt');
  const result = await remote.commit([
    { path: 'old.txt', data: Buffer.from('replacement'), expectedRevision: old.revision },
    { path: 'new/sub/file', data: Buffer.from('created'), expectedRevision: null },
  ], {});
  assert.deepEqual(result.writtenPaths, ['old.txt', 'new/sub/file']);
  assert.equal(sftp.nodes.get('/project/old.txt')!.data.toString(), 'replacement');
  assert.equal(sftp.nodes.get('/project/old.txt')!.mode, 0o640);
  assert.equal(sftp.nodes.get('/project/new/sub/file')!.data.toString(), 'created');
  assert.equal([...sftp.nodes.keys()].some((name) => name.includes('.remote-mcp-')), false);
  assert.ok(sftp.operations.filter((item) => item.includes('.remote-mcp-')).every((item) => item.startsWith('open wx')));
  await remote.close();
});

test('SFTP stale guards run before staging and again immediately before rename', async () => {
  const { sftp, remote } = await fixture(); sftp.put('file', 'old');
  const prior = await remote.read('file');
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('new'), expectedRevision: null }], {}), { code: 'CONFLICT' });
  sftp.put('file', 'changed');
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('new'), expectedRevision: prior.revision }], {}), { code: 'CONFLICT' });
  assert.equal(sftp.writeCount, 0);
  const current = await remote.read('file');
  sftp.afterUpload = () => sftp.put('file', 'external update');
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('new'), expectedRevision: current.revision }], {}), { code: 'CONFLICT' });
  assert.equal(sftp.nodes.get('/project/file')!.data.toString(), 'external update');
  assert.equal(sftp.renameCount, 0);
  assert.equal([...sftp.nodes.keys()].some((name) => name.includes('.remote-mcp-')), false);
  await remote.close();
});

test('SFTP never deletes a target to emulate missing atomic-overwrite support', async () => {
  const { sftp, remote } = await fixture(); sftp.put('file', 'original'); sftp.supportsOverwrite = false;
  const prior = await remote.read('file');
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('replacement'), expectedRevision: prior.revision }], {}), { code: 'NOT_SUPPORTED' });
  assert.equal(sftp.nodes.get('/project/file')!.data.toString(), 'original');
  assert.ok(sftp.removed.every((name) => name.includes('.remote-mcp-')));
  assert.equal(sftp.handles.size, 0);
  await remote.close();
});

test('SFTP cleanup never removes an exclusive-create collision owned by someone else', async () => {
  const { sftp, remote } = await fixture(); sftp.forceTempCollision = true;
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('new'), expectedRevision: null }], {}), { code: 'IO_ERROR' });
  assert.equal(sftp.removed.length, 0);
  assert.equal([...sftp.nodes].find(([name]) => name.includes('.remote-mcp-'))?.[1].data.toString(), 'unrelated');
  await remote.close();
});

test('SFTP partial commits expose progress and uncertainty while sanitizing protocol errors', async () => {
  const { sftp, remote } = await fixture(); sftp.failRenameAt = 2;
  await assert.rejects(remote.commit([
    { path: 'a', data: Buffer.from('a'), expectedRevision: null },
    { path: 'b', data: Buffer.from('b'), expectedRevision: null },
  ], {}), (error: PartialCommitError) => {
    assert.deepEqual(error.writtenPaths, ['a']); assert.equal(error.uncertainPath, 'b');
    assert.equal(error.message.includes(credential.password), false); return true;
  });
  assert.equal(sftp.nodes.get('/project/a')!.data.toString(), 'a');
  assert.equal(sftp.nodes.has('/project/b'), false);
  await remote.close();
});

test('SFTP cancellation and timeout destroy connections and prevent further requests', async () => {
  const { fake, sftp, remote } = await fixture(); sftp.put('file', 'text'); sftp.hangRead = true;
  const controller = new AbortController(); sftp.onRead = () => controller.abort();
  await assert.rejects(remote.read('file', controller.signal), { code: 'CANCELLED' });
  assert.equal(fake.destroyed, true);
  await assert.rejects(remote.list(), { code: 'IO_ERROR' });
  const slow = new FakeSsh(); slow.sftpServer.put('file', 'text'); slow.sftpServer.hangRead = true;
  const timed = await fixture(slow, { ...limits, timeoutMs: 20 });
  await assert.rejects(timed.remote.read('file'), { code: 'IO_ERROR' });
  assert.equal(slow.destroyed, true);
});

test('SFTP timeout after an applied rename reports its uncertain path', async () => {
  const fake = new FakeSsh(); fake.sftpServer.loseRenameAt = 1;
  const { remote, sftp } = await fixture(fake, { ...limits, timeoutMs: 20 });
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('new'), expectedRevision: null }], {}), (error: PartialCommitError) => {
    assert.deepEqual(error.writtenPaths, []); assert.equal(error.uncertainPath, 'file'); return true;
  });
  assert.equal(sftp.nodes.get('/project/file')!.data.toString(), 'new');
  assert.equal(fake.destroyed, true);
});
