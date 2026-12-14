import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Client, ConnectConfig, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import { connectSftp } from '../src/remote/sftp.js';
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

class FakeSsh extends EventEmitter {
  readonly sftpServer = new FakeSftp();
  config: ConnectConfig | undefined;
  destroyed = false;
  suppliedHostKey = hostKey;
  connect(config: ConnectConfig) {
    this.config = config;
    queueMicrotask(() => {
      const verify = config.hostVerifier as ((key: Buffer) => boolean);
      if (!verify(this.suppliedHostKey)) this.emit('error', new Error(`key rejected ${credential.password}`));
      else this.emit('ready');
    });
    return this;
  }
  sftp(callback: Callback<SFTPWrapper>) { callback(undefined, this.sftpServer as unknown as SFTPWrapper); }
  destroy() { if (!this.destroyed) { this.destroyed = true; queueMicrotask(() => this.emit('close')); } return this; }
}

async function fixture(fake = new FakeSsh(), configured: RemoteLimits = limits, def: SFTPDefinition = definition) {
  const remote = await connectSftp(def, credential, configured, { createClient: () => fake as unknown as Client });
  return { fake, sftp: fake.sftpServer, remote };
}

test('SFTP requires an exact pinned SHA256 host key and keeps credentials out of errors', async () => {
  let created = false;
  await assert.rejects(connectSftp({ ...definition, hostKeySha256: '' }, credential, limits, { createClient: () => { created = true; return new FakeSsh() as unknown as Client; } }), { code: 'INVALID_CONFIG' });
  assert.equal(created, false);
  const wrong = new FakeSsh(); wrong.suppliedHostKey = Buffer.from('different key');
  await assert.rejects(fixture(wrong), (error: Error) => { assert.equal(error.message.includes(credential.password), false); return true; });
  assert.equal(wrong.destroyed, true);
  const { fake, remote } = await fixture();
  assert.equal(fake.config?.tryKeyboard, false);
  assert.equal(fake.config?.password, credential.password);
  assert.equal(fake.config?.hostHash, undefined, 'the verifier receives raw host key bytes');
  assert.deepEqual(remote.capabilities, { conditionalWrites: false, atomicBatch: false });
  await remote.close();
});

test('SFTP accepts private-key credentials and rejects mixed authentication modes before connecting', async () => {
  const fake = new FakeSsh();
  const remote = await connectSftp(definition, { type: 'sftp', username: 'user', privateKey: 'private-key-pem', passphrase: 'passphrase' }, limits, { createClient: () => fake as unknown as Client });
  assert.equal(fake.config?.privateKey, 'private-key-pem');
  assert.equal(fake.config?.passphrase, 'passphrase');
  await remote.close();
  await assert.rejects(connectSftp(definition, { ...credential, privateKey: 'also-a-key' }, limits), { code: 'INVALID_CONFIG' });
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
  assert.equal(root.destroyed, true);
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
