import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, FileInfo, FileType, type AccessOptions } from 'basic-ftp';
import type { Readable, Writable } from 'node:stream';
import path from 'node:path';
import { connectFtp } from '../src/remote/ftp.js';
import type { FTPDefinition, RemoteLimits, PartialCommitError } from '../src/remote/types.js';

type Node = { type: FileType; data: Buffer; reportedSize?: number };
const limits: RemoteLimits = { maxFiles: 20, maxFileBytes: 1024, maxTotalBytes: 4096, timeoutMs: 1000 };
const definition: FTPDefinition = { type: 'ftp', host: 'files.example.test', root: '/project', credential: 'test' };
const credential = { type: 'ftp' as const, username: 'user', password: 'test-secret-never-log' };
const response = { code: 250, message: 'ok' };

class FakeFtp {
  readonly ftp = { verbose: true };
  readonly nodes = new Map<string, Node>([['/', { type: FileType.Directory, data: Buffer.alloc(0) }], ['/project', { type: FileType.Directory, data: Buffer.alloc(0) }]]);
  readonly commands: string[] = [];
  readonly removed: string[] = [];
  options: AccessOptions | undefined;
  closed = false;
  cwd = '/';
  uploadCount = 0;
  renameCount = 0;
  failRenameAt = 0;
  lostRenameAt = 0;
  hangDownload = false;
  onDownload: (() => void) | undefined;
  afterUpload: (() => void) | undefined;
  listing: FileInfo[] | undefined;

  put(name: string, content: string | Buffer): void { this.nodes.set(`/project/${name}`, { type: FileType.File, data: Buffer.from(content) }); }
  async access(options: AccessOptions) { this.options = options; this.commands.push('access'); return response; }
  async cd(directory: string) { this.commands.push(`cd ${directory}`); if (this.nodes.get(directory)?.type !== FileType.Directory) throw new Error('server error'); this.cwd = directory; return response; }
  async pwd() { return this.cwd; }
  async list(directory: string) {
    this.commands.push(`list ${directory}`);
    if (directory === '/project' && this.listing) return this.listing;
    return [...this.nodes].filter(([name]) => name !== directory && path.posix.dirname(name) === directory).map(([name, node]) => {
      const entry = new FileInfo(path.posix.basename(name));
      entry.type = node.type; entry.size = node.reportedSize ?? node.data.length;
      return entry;
    }).reverse();
  }
  async downloadTo(destination: Writable, remotePath: string) {
    this.commands.push(`download ${remotePath}`);
    this.onDownload?.();
    if (this.hangDownload) await new Promise(() => undefined);
    const node = this.nodes.get(remotePath)!;
    destination.on('error', () => undefined);
    for (let offset = 0; offset < node.data.length; offset += 3) {
      await new Promise<void>((resolve, reject) => destination.write(node.data.subarray(offset, offset + 3), (error) => error ? reject(error) : resolve()));
    }
    await new Promise<void>((resolve) => destination.end(resolve));
    return response;
  }
  async uploadFrom(source: Readable, remotePath: string) {
    const chunks: Buffer[] = [];
    for await (const chunk of source) chunks.push(Buffer.from(chunk));
    this.nodes.set(remotePath, { type: FileType.File, data: Buffer.concat(chunks) });
    this.uploadCount++;
    this.afterUpload?.();
    return response;
  }
  async rename(source: string, destination: string) {
    this.renameCount++;
    if (this.renameCount === this.failRenameAt) throw new Error(`server echoed ${credential.password}`);
    this.nodes.set(destination, this.nodes.get(source)!); this.nodes.delete(source);
    if (this.renameCount === this.lostRenameAt) await new Promise(() => undefined);
    return response;
  }
  async remove(remotePath: string) { this.removed.push(remotePath); this.nodes.delete(remotePath); return response; }
  async send(command: string) {
    this.commands.push(command);
    assert.ok(command.startsWith('MKD /project/'));
    this.nodes.set(command.slice(4), { type: FileType.Directory, data: Buffer.alloc(0) });
    return response;
  }
  close() { this.closed = true; }
}

async function fixture(fake = new FakeFtp(), configured: RemoteLimits = limits, def: FTPDefinition = definition) {
  const remote = await connectFtp(def, credential, configured, { createClient: () => fake as unknown as Client });
  return { fake, remote };
}

test('FTP defaults to certificate-verified TLS and uses explicit operator selection', async () => {
  const { fake, remote } = await fixture();
  assert.equal(fake.options?.secure, true);
  assert.equal(fake.options?.secureOptions?.rejectUnauthorized, true);
  assert.equal(fake.options?.secureOptions?.servername, definition.host);
  assert.equal(fake.options?.user, credential.username);
  assert.equal(fake.ftp.verbose, false);
  assert.deepEqual(remote.capabilities, { conditionalWrites: false, atomicBatch: false });
  await remote.close();
  assert.equal(fake.closed, true);
});

test('plain FTP and invalid command credentials are rejected before creating a connection', async () => {
  let created = 0;
  const dependencies = { createClient: () => { created++; return new FakeFtp() as unknown as Client; } };
  await assert.rejects(connectFtp({ ...definition, secure: false }, credential, limits, dependencies), { code: 'ACCESS_DENIED' });
  await assert.rejects(connectFtp(definition, { ...credential, username: 'user\r\nDELE secret' }, limits, dependencies), { code: 'INVALID_CONFIG' });
  assert.equal(created, 0);
  const plain = await fixture(new FakeFtp(), limits, { ...definition, secure: false, allowInsecure: true });
  assert.equal(plain.fake.options?.secure, false);
  await plain.remote.close();
  const implicit = await fixture(new FakeFtp(), limits, { ...definition, secure: 'implicit' });
  assert.equal(implicit.fake.options?.port, 990);
  await implicit.remote.close();
});

test('unsafe FTP paths and hostile listing names never become protocol commands', async () => {
  const { fake, remote } = await fixture();
  const calls = fake.commands.length;
  for (const name of ['../secret', '/secret', 'a\\b', 'a\r\nDELE b', 'a/./b', 'a\0b']) {
    await assert.rejects(async () => remote.read(name), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(fake.commands.length, calls);
  fake.listing = [new FileInfo('../escape')];
  await assert.rejects(remote.list());
  assert.equal(fake.commands.some((command) => command.includes('escape')), false);
  await remote.close();
});

test('FTP rejects symbolic-link files, directories and configured roots', async () => {
  const fake = new FakeFtp();
  fake.nodes.set('/project/link', { type: FileType.SymbolicLink, data: Buffer.alloc(0) });
  const { remote } = await fixture(fake);
  await assert.rejects(remote.read('link/file.txt'), { code: 'ACCESS_DENIED' });
  await assert.rejects(remote.read('link'), { code: 'ACCESS_DENIED' });
  await assert.rejects(remote.list(), { code: 'ACCESS_DENIED' });
  await remote.close();
  const badRoot = new FakeFtp();
  badRoot.nodes.set('/linked', { type: FileType.SymbolicLink, data: Buffer.alloc(0) });
  await assert.rejects(fixture(badRoot, limits, { ...definition, root: '/linked' }), { code: 'ACCESS_DENIED' });
  assert.equal(badRoot.closed, true);
});

test('FTP listing is deterministic and downloads retain exact bytes across chunks', async () => {
  const fake = new FakeFtp();
  fake.put('z.txt', 'z');
  fake.nodes.set('/project/folder', { type: FileType.Directory, data: Buffer.alloc(0) });
  fake.nodes.set('/project/empty', { type: FileType.Directory, data: Buffer.alloc(0) });
  fake.put('folder/a.bin', Buffer.from([0, 1, 2, 255, 13, 10]));
  const { remote } = await fixture(fake);
  const listing = await remote.list();
  assert.deepEqual(listing.files.map((entry) => entry.path), ['folder/a.bin', 'z.txt']);
  assert.deepEqual(listing.directories, ['empty', 'folder']);
  const result = await remote.read('folder/a.bin');
  assert.deepEqual(result.data, Buffer.from([0, 1, 2, 255, 13, 10]));
  assert.match(result.revision, /^sha256:[a-f0-9]{64}$/u);
  await remote.close();
});

test('FTP bounds listing entries, advertised sizes and actual streamed download bytes', async () => {
  const fake = new FakeFtp();
  fake.put('large.txt', 'x'.repeat(1025));
  const { remote } = await fixture(fake);
  await assert.rejects(remote.read('large.txt'), { code: 'LIMIT_EXCEEDED' });
  fake.nodes.get('/project/large.txt')!.reportedSize = 1;
  await assert.rejects(remote.read('large.txt'), { code: 'LIMIT_EXCEEDED' });
  await remote.close();
  const crowded = new FakeFtp();
  crowded.put('a', '1'); crowded.put('b', '2'); crowded.put('c', '3');
  const bounded = await fixture(crowded, { ...limits, maxFiles: 1 });
  await assert.rejects(bounded.remote.list(), { code: 'LIMIT_EXCEEDED' });
  await bounded.remote.close();
});

test('FTP creates and replaces through temporary uploads with reviewed revisions', async () => {
  const fake = new FakeFtp(); fake.put('existing.txt', 'old');
  const { remote } = await fixture(fake);
  const prior = await remote.read('existing.txt');
  const result = await remote.commit([
    { path: 'existing.txt', data: Buffer.from('new'), expectedRevision: prior.revision },
    { path: 'new/sub/file.txt', data: Buffer.from('created'), expectedRevision: null },
  ], {});
  assert.deepEqual(result.writtenPaths, ['existing.txt', 'new/sub/file.txt']);
  assert.equal(fake.nodes.get('/project/existing.txt')!.data.toString(), 'new');
  assert.equal(fake.nodes.get('/project/new/sub/file.txt')!.data.toString(), 'created');
  assert.equal([...fake.nodes.keys()].some((name) => name.includes('.remote-mcp-')), false);
  assert.equal(fake.uploadCount, 2);
  await remote.close();
});

test('FTP rejects stale or occupied destinations and rechecks after staging uploads', async () => {
  const fake = new FakeFtp(); fake.put('file.txt', 'original');
  const { remote } = await fixture(fake);
  const prior = await remote.read('file.txt');
  await assert.rejects(remote.commit([{ path: 'file.txt', data: Buffer.from('no'), expectedRevision: null }], {}), { code: 'CONFLICT' });
  fake.put('file.txt', 'changed');
  await assert.rejects(remote.commit([{ path: 'file.txt', data: Buffer.from('no'), expectedRevision: prior.revision }], {}), { code: 'CONFLICT' });
  assert.equal(fake.uploadCount, 0);
  const current = await remote.read('file.txt');
  fake.afterUpload = () => fake.put('file.txt', 'external update');
  await assert.rejects(remote.commit([{ path: 'file.txt', data: Buffer.from('our update'), expectedRevision: current.revision }], {}), { code: 'CONFLICT' });
  assert.equal(fake.nodes.get('/project/file.txt')!.data.toString(), 'external update');
  assert.equal(fake.renameCount, 0);
  assert.equal([...fake.nodes.keys()].some((name) => name.includes('.remote-mcp-')), false);
  await remote.close();
});

test('FTP reports partial and uncertain commits without leaking server errors', async () => {
  const fake = new FakeFtp(); fake.put('a', 'old-a'); fake.put('b', 'old-b'); fake.failRenameAt = 2;
  const { remote } = await fixture(fake);
  const a = await remote.read('a'); const b = await remote.read('b');
  await assert.rejects(remote.commit([
    { path: 'a', data: Buffer.from('new-a'), expectedRevision: a.revision },
    { path: 'b', data: Buffer.from('new-b'), expectedRevision: b.revision },
  ], {}), (error: PartialCommitError) => {
    assert.deepEqual(error.writtenPaths, ['a']); assert.equal(error.uncertainPath, 'b');
    assert.equal(error.message.includes(credential.password), false); return true;
  });
  assert.equal(fake.nodes.get('/project/a')!.data.toString(), 'new-a');
  assert.equal(fake.nodes.get('/project/b')!.data.toString(), 'old-b');
  assert.ok(fake.removed.every((name) => name.includes('.remote-mcp-')));
  await remote.close();
});

test('FTP cancellation and absolute timeout close stalled connections', async () => {
  const fake = new FakeFtp(); fake.put('file', 'text'); fake.hangDownload = true;
  const { remote } = await fixture(fake);
  const controller = new AbortController();
  fake.onDownload = () => controller.abort();
  await assert.rejects(remote.read('file', controller.signal), { code: 'CANCELLED' });
  assert.equal(fake.closed, true);
  const slow = new FakeFtp(); slow.put('file', 'text'); slow.hangDownload = true;
  const timed = await fixture(slow, { ...limits, timeoutMs: 20 });
  await assert.rejects(timed.remote.read('file'), { code: 'IO_ERROR' });
  assert.equal(slow.closed, true);
});

test('FTP timeout after an applied rename marks the target uncertain', async () => {
  const fake = new FakeFtp(); fake.lostRenameAt = 1;
  const { remote } = await fixture(fake, { ...limits, timeoutMs: 20 });
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('created'), expectedRevision: null }], {}), (error: PartialCommitError) => {
    assert.deepEqual(error.writtenPaths, []); assert.equal(error.uncertainPath, 'file'); return true;
  });
  assert.equal(fake.nodes.get('/project/file')!.data.toString(), 'created');
  assert.equal(fake.closed, true);
});
