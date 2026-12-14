import assert from 'node:assert/strict';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, type RuntimeConfig } from '../src/config.js';
import { PathPolicy } from '../src/path-policy.js';
import { validateRemotePath } from '../src/remote/paths.js';
import type { RemoteLimits } from '../src/remote/types.js';
import { assertPortableTree } from '../src/sync.js';
import { LocalWorkspace, privateKeyContent, ProjectFilter, sha256 } from '../src/workspace.js';

const limits: RemoteLimits = { maxFiles: 32, maxFileBytes: 262_144, maxTotalBytes: 524_288, timeoutMs: 1000 };
const includeAll = () => new ProjectFilter([], '', '');

async function fixture(t: TestContext, overrides: Partial<RuntimeConfig> = {}, limitOverrides: Partial<RemoteLimits> = {}) {
  const base = await realpath(await mkdtemp(path.join(fileURLToPath(new URL('../', import.meta.url)), 'remote-mcp-workspace-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const config: RuntimeConfig = {
    ...await loadConfig({ REMOTE_MCP_ROOTS: JSON.stringify([root]), REMOTE_MCP_ALLOW_WRITE: 'true' }),
    ...overrides,
  };
  const policy = new PathPolicy(config);
  const configuredLimits = { ...limits, ...limitOverrides };
  return { base, root, outside, config, policy, limits: configuredLimits, workspace: new LocalWorkspace(root, policy, configuredLimits) };
}

test('workspace snapshots hash exact binary bytes and traverse deterministically', async (t) => {
  const f = await fixture(t);
  const binary = Buffer.from([0, 255, 13, 10, 128, 65]);
  await mkdir(path.join(f.root, 'nested'));
  await writeFile(path.join(f.root, 'z.bin'), binary);
  await writeFile(path.join(f.root, 'nested', 'a.txt'), '\uFEFFone\r\ntwo');
  await writeFile(path.join(f.root, 'empty.txt'), '');
  const read = await f.workspace.read('z.bin');
  assert.deepEqual(read.data, binary);
  assert.equal(read.hash, sha256(binary));
  const first = await f.workspace.snapshot(includeAll());
  const second = await f.workspace.snapshot(includeAll());
  assert.deepEqual([...first.files], [...second.files]);
  assert.deepEqual([...first.files.keys()].sort(), ['empty.txt', 'nested/a.txt', 'z.bin']);
  assert.deepEqual(first.files.get('z.bin'), { hash: sha256(binary), size: binary.length });
  assert.deepEqual(first.files.get('empty.txt'), { hash: sha256(''), size: 0 });
});

test('mandatory secret and generated-file exclusions survive negation and case aliases', () => {
  const filter = new ProjectFilter(['!**/*', '!.env', '!.ENV', '!node_modules/', '!.devsolux/'], '', '');
  for (const name of [
    '.env', '.env.production', 'nested/.env.local', '.ENV', 'nested/.EnV.prod',
    '.git/config', 'nested/.Git/config', 'node_modules/module.js', 'NODE_MODULES/module.js',
    '.devsolux/credentials/main.json', '.DEVSOLUX/state/baseline.json',
    '.remote-mcp-123.tmp', 'nested/.REMOTE-MCP-123.TMP',
  ]) assert.equal(filter.excludes(name), true, name);
  assert.equal(filter.excludes('environment.txt'), false);
  assert.equal(filter.excludes('src/app.ts'), false);
});

test('common credential files are mandatory exclusions in any directory and letter case', () => {
  const filter = new ProjectFilter(['!.npmrc', '!**/*.pem', '!.ssh/'], '!.netrc\n', '!*.key\n');
  for (const name of [
    '.npmrc', 'packages/web/.npmrc', '.NPMRC', '.netrc', '_netrc', '.git-credentials',
    '.ssh/config', 'home/.SSH/known_hosts', '.aws/credentials', 'deploy/.aws/config',
    'id_rsa', 'keys/id_ed25519', 'id_ecdsa_sk', 'ID_DSA', 'certs/server.pem', 'tls/site.KEY', 'putty/deploy.ppk',
  ]) assert.equal(filter.excludes(name), true, name);
  assert.equal(filter.excludes('.ssh', true), true, 'directories are pruned before traversal');
  for (const name of ['id_rsa.pub', 'keys/id_ed25519.pub', 'keyboard.ts', 'docs/pem-format.md', 'monkey.txt', 'npmrc.md', 'aws/notes.txt']) {
    assert.equal(filter.excludes(name), false, name);
  }
});

test('key stores and tool credential files are mandatory exclusions too', () => {
  const filter = new ProjectFilter(['!**/*'], '', '');
  for (const name of [
    'certs/client.p12', 'win/site.PFX', 'android/release.jks', 'android/debug.keystore', 'vault/passwords.kdbx',
    '.my.cnf', '.s3cfg', '.boto', '.dockercfg', '.terraformrc', 'ops/terraform.rc', '.vault-token',
  ]) assert.equal(filter.excludes(name), true, name);
  for (const name of ['docs/p12-format.md', 'keystore.md', 'my.cnf.example', 'terraform.tfvars.example', 'vault-token.md']) {
    assert.equal(filter.excludes(name), false, name);
  }
});

test('private keys are recognized by their contents, not by quoted headers', () => {
  const pem = (label: string) => Buffer.from(`-----BEGIN ${label}-----\nMIIBfixture\n-----END ${label}-----\n`);
  for (const label of ['OPENSSH PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'DSA PRIVATE KEY', 'PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'PGP PRIVATE KEY BLOCK']) {
    assert.equal(privateKeyContent(pem(label)), true, label);
  }
  assert.equal(privateKeyContent(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('\r\n  '), pem('OPENSSH PRIVATE KEY')])), true, 'BOM and leading whitespace');
  assert.equal(privateKeyContent(Buffer.from('PuTTY-User-Key-File-3: ssh-ed25519\nEncryption: none\n')), true, 'PuTTY');
  for (const [name, data] of [
    ['public key', Buffer.from('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIfixture deploy@host\n')],
    ['PEM public key', pem('PUBLIC KEY')], ['certificate', pem('CERTIFICATE')],
    ['quoted in docs', Buffer.from('Paste the key:\n\n```\n-----BEGIN OPENSSH PRIVATE KEY-----\n```\n')],
    ['empty', Buffer.alloc(0)], ['binary', Buffer.from([0, 1, 2, 255])],
  ] as const) assert.equal(privateKeyContent(data), false, name);
});

test('gitignore, remoteignore and operator exclusions have deterministic precedence', () => {
  const filter = new ProjectFilter(
    ['operator-only.txt', '!operator.log'],
    '*.log\ncache/\n.gitignore-only.txt\n',
    '!allowed.log\n!operator-only.txt\nremote-only.txt\n!cache/keep.txt\n',
  );
  assert.equal(filter.excludes('debug.log'), true);
  assert.equal(filter.excludes('allowed.log'), false);
  assert.equal(filter.excludes('operator.log'), false);
  assert.equal(filter.excludes('operator-only.txt'), true);
  assert.equal(filter.excludes('remote-only.txt'), true);
  assert.equal(filter.excludes('.gitignore-only.txt'), true);
  assert.equal(filter.excludes('cache', true), true);
  assert.equal(filter.excludes('cache/keep.txt'), true); // A child cannot re-include an excluded parent.
  assert.equal(filter.fingerprint, new ProjectFilter(['operator-only.txt', '!operator.log'], '*.log\ncache/\n.gitignore-only.txt\n', '!allowed.log\n!operator-only.txt\nremote-only.txt\n!cache/keep.txt\n').fingerprint);
  assert.notEqual(filter.fingerprint, new ProjectFilter(['operator-only.txt'], '*.log\ncache/\n.gitignore-only.txt\n', '!allowed.log\n!operator-only.txt\nremote-only.txt\n!cache/keep.txt\n').fingerprint);
});

test('workspace loads root ignore files and rejects malformed or oversized policy text', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.workspace.filter([])).excludes('a.txt'), false);
  await writeFile(path.join(f.root, '.gitignore'), '*.log\n');
  await writeFile(path.join(f.root, '.remoteignore'), '!keep.log\nprivate/\n');
  const filter = await f.workspace.filter(['operator.txt']);
  assert.equal(filter.excludes('debug.log'), true);
  assert.equal(filter.excludes('keep.log'), false);
  assert.equal(filter.excludes('private/file.txt'), true);
  assert.equal(filter.excludes('operator.txt'), true);
  await writeFile(path.join(f.root, '.remoteignore'), Buffer.from([0xff]));
  await assert.rejects(f.workspace.filter([]), { code: 'INVALID_CONFIG' });
  await writeFile(path.join(f.root, '.remoteignore'), 'x'.repeat(65_537));
  await assert.rejects(f.workspace.filter([]), { code: 'LIMIT_EXCEEDED' });
});

test('ignored directories and sensitive paths are excluded before their contents are read', async (t) => {
  const f = await fixture(t, {}, { maxFiles: 2, maxFileBytes: 16, maxTotalBytes: 16 });
  await mkdir(path.join(f.root, 'node_modules'));
  await mkdir(path.join(f.root, 'private-store'));
  await mkdir(path.join(f.root, 'generated'));
  await writeFile(path.join(f.root, 'node_modules', 'too-large.bin'), Buffer.alloc(200));
  await writeFile(path.join(f.root, 'generated', 'too-large.bin'), Buffer.alloc(200));
  await writeFile(path.join(f.root, 'private-store', 'secret.json'), 'secret');
  await writeFile(path.join(f.root, '.ENV'), 'secret');
  await writeFile(path.join(f.root, 'keep.txt'), 'ok');
  const policy = new PathPolicy({ ...f.config, sensitivePaths: [path.join(f.root, 'private-store')] });
  const workspace = new LocalWorkspace(f.root, policy, f.limits);
  const snapshot = await workspace.snapshot(new ProjectFilter(['generated/'], '', ''));
  assert.deepEqual([...snapshot.files.keys()], ['keep.txt']);
  await assert.rejects(workspace.read('private-store/secret.json'), { code: 'ACCESS_DENIED' });
  await assert.rejects(workspace.write('private-store/new.json', Buffer.from('no'), null), { code: 'ACCESS_DENIED' });
  assert.equal(await readFile(path.join(f.root, 'private-store', 'secret.json'), 'utf8'), 'secret');
});

test('workspace reads, writes and traversals enforce configured count and byte bounds', async (t) => {
  const f = await fixture(t, {}, { maxFiles: 2, maxFileBytes: 4, maxTotalBytes: 6 });
  await writeFile(path.join(f.root, 'large.bin'), Buffer.alloc(5));
  await assert.rejects(f.workspace.read('large.bin'), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(f.workspace.write('new.bin', Buffer.alloc(5), null), { code: 'LIMIT_EXCEEDED' });
  await rm(path.join(f.root, 'large.bin'));
  await writeFile(path.join(f.root, 'one.txt'), '1234');
  await writeFile(path.join(f.root, 'two.txt'), '1234');
  await assert.rejects(f.workspace.snapshot(includeAll()), { code: 'LIMIT_EXCEEDED' });
  await writeFile(path.join(f.root, 'one.txt'), '1');
  await writeFile(path.join(f.root, 'two.txt'), '2');
  await writeFile(path.join(f.root, 'three.txt'), '3');
  await assert.rejects(f.workspace.snapshot(includeAll()), { code: 'LIMIT_EXCEEDED' });
  assert.deepEqual((await readdir(f.root)).sort(), ['one.txt', 'three.txt', 'two.txt']);
});

test('ignored leaves still have bounded directory-enumeration costs', async (t) => {
  const f = await fixture(t, {}, { maxFiles: 1 });
  await Promise.all(Array.from({ length: 105 }, (_, index) => writeFile(path.join(f.root, `skip-${index}.txt`), '')));
  await assert.rejects(f.workspace.snapshot(new ProjectFilter(['skip-*'], '', '')), { code: 'LIMIT_EXCEEDED' });
});

test('portable paths reject traversal, protocol controls and Windows device aliases', () => {
  for (const unsafe of [
    '', '.', '..', '../outside', '/absolute', 'one/../two', 'one//two', 'one\\two', 'C:relative',
    'name\0.txt', 'name\r\n.txt', 'name:stream', 'name?.txt', 'trailing.', 'trailing ',
    'CON', 'nul.txt', 'AUX/file', 'COM1', 'lpt9.log', 'COM¹', 'COM².txt', 'LPT³.log',
  ]) assert.throws(() => validateRemotePath(unsafe), { code: 'INVALID_ARGUMENT' }, unsafe);
  for (const safe of ['src/main.ts', '.gitignore', '中文/é.txt', 'COM10.txt', 'my-con.txt']) {
    assert.equal(validateRemotePath(safe), safe);
  }
});

test('portable trees detect case, Unicode normalization and file-directory conflicts at every level', () => {
  assert.doesNotThrow(() => assertPortableTree(['src/a.txt', 'src/b.txt', 'README.md']));
  for (const names of [
    ['A.txt', 'a.txt'], ['Folder/a.txt', 'folder/b.txt'], ['é/a.txt', 'e\u0301/b.txt'],
  ]) assert.throws(() => assertPortableTree(names), { code: 'NOT_SUPPORTED' });
  assert.throws(() => assertPortableTree(['parent', 'parent/child.txt']), { code: 'NOT_SUPPORTED' });
  assert.throws(() => assertPortableTree(['parent', 'parent/child.txt'], true), { code: 'CONFLICT' });
});

test('empty local directories participate in cross-side portability and mutation preflight', async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, 'empty'));
  await mkdir(path.join(f.root, 'Build'));
  const snapshot = await f.workspace.snapshot(includeAll());
  assert.equal(snapshot.files.size, 0);
  assert.deepEqual([...(snapshot.directories ?? [])].sort(), ['Build', 'empty']);
  assert.throws(() => assertPortableTree(['empty'], true, snapshot.directories), { code: 'CONFLICT' });
  assert.throws(() => assertPortableTree(['build/a.txt'], true, snapshot.directories), { code: 'NOT_SUPPORTED' });
  await assert.rejects(f.workspace.assertWritable('empty'), { code: 'CONFLICT' });
  await assert.rejects(f.workspace.write('empty', Buffer.from('no'), null), { code: 'CONFLICT' });
  await assert.rejects(f.workspace.assertWritable('build/a.txt'));
  await assert.rejects(f.workspace.write('build/a.txt', Buffer.from('no'), null));
  assert.deepEqual((await readdir(f.root)).sort(), ['Build', 'empty']);
  assert.deepEqual(await readdir(path.join(f.root, 'Build')), []);
});

test('workspace snapshots reject real case and Unicode filename collisions', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'File.txt'), 'one');
  await writeFile(path.join(f.root, 'file.txt'), 'two');
  if ((await stat(path.join(f.root, 'File.txt'))).ino === (await stat(path.join(f.root, 'file.txt'))).ino) {
    t.skip('This filesystem aliases case-different names.');
    return;
  }
  await assert.rejects(f.workspace.snapshot(includeAll()), { code: 'NOT_SUPPORTED' });
  await rm(path.join(f.root, 'File.txt'));
  await rm(path.join(f.root, 'file.txt'));
  await mkdir(path.join(f.root, 'é'));
  await mkdir(path.join(f.root, 'e\u0301')).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; });
  if ((await stat(path.join(f.root, 'é'))).ino === (await stat(path.join(f.root, 'e\u0301'))).ino) return;
  await writeFile(path.join(f.root, 'é', 'one.txt'), 'one');
  await writeFile(path.join(f.root, 'e\u0301', 'two.txt'), 'two');
  await assert.rejects(f.workspace.snapshot(includeAll()), { code: 'NOT_SUPPORTED' });
});

test('workspace does not follow in-project, escaping or dangling symbolic links', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, 'real'));
  await writeFile(path.join(f.root, 'real', 'file.txt'), 'inside');
  await writeFile(path.join(f.outside, 'file.txt'), 'outside');
  await symlink('real', path.join(f.root, 'alias'));
  await symlink(f.outside, path.join(f.root, 'escape'));
  await symlink(path.join(f.outside, 'missing'), path.join(f.root, 'dangling'));
  for (const target of ['alias/file.txt', 'escape/file.txt']) {
    await assert.rejects(f.workspace.read(target), { code: 'ACCESS_DENIED' });
    await assert.rejects(f.workspace.write(target, Buffer.from('no'), null), { code: 'ACCESS_DENIED' });
  }
  await assert.rejects(f.workspace.write('dangling/file.txt', Buffer.from('no'), null), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.workspace.snapshot(includeAll()), { code: 'NOT_SUPPORTED' });
  const filtered = await f.workspace.snapshot(new ProjectFilter(['alias', 'escape', 'dangling'], '', ''));
  assert.deepEqual([...filtered.files.keys()], ['real/file.txt']);
  assert.equal(await readFile(path.join(f.outside, 'file.txt'), 'utf8'), 'outside');
  assert.deepEqual(await readdir(f.outside), ['file.txt']);
});

test('workspace refuses symbolic-link ignore files and a changed project root', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'rules.txt'), 'private/\n');
  await symlink('rules.txt', path.join(f.root, '.remoteignore'));
  await assert.rejects(f.workspace.filter([]), { code: 'ACCESS_DENIED' });
  const aliasRoot = path.join(f.base, 'root-alias');
  await symlink(f.root, aliasRoot);
  const policy = new PathPolicy({ ...f.config, roots: [f.base] });
  await assert.rejects(new LocalWorkspace(aliasRoot, policy, f.limits).assertRoot(), { code: 'CONFLICT' });
});

test('hard-linked local files cannot be read, snapshotted or overwritten by sync', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.outside, 'secret.txt'), 'original');
  await link(path.join(f.outside, 'secret.txt'), path.join(f.root, 'alias.txt'));
  await assert.rejects(f.workspace.read('alias.txt'), { code: 'NOT_SUPPORTED' });
  await assert.rejects(f.workspace.snapshot(includeAll()), { code: 'NOT_SUPPORTED' });
  await assert.rejects(f.workspace.write('alias.txt', Buffer.from('changed'), sha256('original')), { code: 'CONFLICT' });
  assert.equal(await readFile(path.join(f.outside, 'secret.txt'), 'utf8'), 'original');
});

test('read-only and protected ancestor policies deny writes before creating directories', async (t) => {
  const f = await fixture(t, { allowWrite: false });
  await writeFile(path.join(f.root, 'existing.txt'), 'original');
  await assert.rejects(f.workspace.write('new/deep/file.txt', Buffer.from('new'), null), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.workspace.write('existing.txt', Buffer.from('changed'), sha256('original')), { code: 'ACCESS_DENIED' });
  assert.deepEqual(await readdir(f.root), ['existing.txt']);
  const protectedConfig = { ...f.config, allowWrite: true, protectedPaths: [path.join(f.root, 'runtime', 'config.json')] };
  const protectedWorkspace = new LocalWorkspace(f.root, new PathPolicy(protectedConfig), f.limits);
  await assert.rejects(protectedWorkspace.write('runtime/config.json', Buffer.from('{}'), null), { code: 'ACCESS_DENIED' });
  await assert.rejects(protectedWorkspace.write('runtime', Buffer.from('no'), null), { code: 'ACCESS_DENIED' });
  assert.deepEqual(await readdir(f.root), ['existing.txt']);
});

test('local create and guarded replacement preserve bytes, modes and unrelated files', async (t) => {
  const f = await fixture(t);
  const bytes = Buffer.from([0, 1, 255, 128]);
  await writeFile(path.join(f.root, 'unrelated.txt'), 'keep');
  await f.workspace.write('nested/file.bin', bytes, null);
  assert.deepEqual(await readFile(path.join(f.root, 'nested', 'file.bin')), bytes);
  assert.equal((await lstat(path.join(f.root, 'nested', 'file.bin'))).nlink, 1);
  await chmod(path.join(f.root, 'nested', 'file.bin'), 0o640);
  const originalMode = (await stat(path.join(f.root, 'nested', 'file.bin'))).mode & 0o777;
  await f.workspace.write('nested/file.bin', Buffer.from('replacement'), sha256(bytes));
  assert.equal(await readFile(path.join(f.root, 'nested', 'file.bin'), 'utf8'), 'replacement');
  assert.equal((await stat(path.join(f.root, 'nested', 'file.bin'))).mode & 0o777, originalMode);
  assert.deepEqual(await readdir(path.join(f.root, 'nested')), ['file.bin']);
  assert.equal(await readFile(path.join(f.root, 'unrelated.txt'), 'utf8'), 'keep');
});

test('create-only and stale revision conflicts leave existing files untouched', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'target.txt'), 'current');
  await assert.rejects(f.workspace.write('target.txt', Buffer.from('new'), null), { code: 'CONFLICT' });
  await assert.rejects(f.workspace.write('target.txt', Buffer.from('new'), sha256('old')), { code: 'CONFLICT' });
  await assert.rejects(f.workspace.write('missing.txt', Buffer.from('new'), sha256('old')), { code: 'CONFLICT' });
  assert.deepEqual(await readdir(f.root), ['target.txt']);
  assert.equal(await readFile(path.join(f.root, 'target.txt'), 'utf8'), 'current');
});

test('local overwrite rechecks the target after staging and removes its temporary file on conflict', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'target.txt'), 'original');
  let firstRead = true;
  class ChangingWorkspace extends LocalWorkspace {
    override async read(relative: string, signal?: AbortSignal) {
      const result = await super.read(relative, signal);
      if (firstRead) {
        firstRead = false;
        await writeFile(path.join(f.root, relative), 'concurrent edit');
      }
      return result;
    }
  }
  const workspace = new ChangingWorkspace(f.root, f.policy, f.limits);
  await assert.rejects(workspace.write('target.txt', Buffer.from('replacement'), sha256('original')), { code: 'CONFLICT' });
  assert.equal(await readFile(path.join(f.root, 'target.txt'), 'utf8'), 'concurrent edit');
  assert.deepEqual(await readdir(f.root), ['target.txt']);
});

test('cancellation stops workspace reads, traversal and writes before mutation', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'target.txt'), 'original');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.workspace.read('target.txt', controller.signal), { code: 'CANCELLED' });
  await assert.rejects(f.workspace.snapshot(includeAll(), controller.signal), { code: 'CANCELLED' });
  await assert.rejects(f.workspace.write('new/file.txt', Buffer.from('new'), null, controller.signal), { code: 'CANCELLED' });
  await assert.rejects(f.workspace.write('target.txt', Buffer.from('new'), sha256('original'), controller.signal), { code: 'CANCELLED' });
  assert.deepEqual(await readdir(f.root), ['target.txt']);
  assert.equal(await readFile(path.join(f.root, 'target.txt'), 'utf8'), 'original');
});
