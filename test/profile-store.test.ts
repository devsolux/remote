import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { runAdminCommand } from '../src/admin-cli.js';
import { loadStartupConfig } from '../src/config.js';
import { RemoteError } from '../src/errors.js';
import {
  CredentialStore, ensurePrivateDirectory, readPrivateJson, validateCredential,
  writePrivateJson,
} from '../src/profile-store.js';

const fixtureRoot = fileURLToPath(new URL('../', import.meta.url));

test('typed credentials stay in a private separate store and list metadata only', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-credentials-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDirectory = path.join(base, 'private');
  const store = new CredentialStore(dataDirectory);
  assert.deepEqual(await store.list(), []);
  await assert.rejects(lstat(dataDirectory), { code: 'ENOENT' });
  await store.set('github-one', { type: 'github', token: 'test-secret-never-output' });
  await store.set('s3-one', { type: 's3', accessKeyId: 'test-key', secretAccessKey: 'test-access-secret' });
  assert.deepEqual(await store.list(), [{ name: 'github-one', type: 'github' }, { name: 's3-one', type: 's3' }]);
  assert(!JSON.stringify(await store.list()).includes('test-secret-never-output'));
  const github = await store.read('github-one', 'github');
  assert.equal(github.token, 'test-secret-never-output');
  assert(Object.isFrozen(github));
  await assert.rejects(store.read('github-one', 'ftp'), /does not match/);
  await assert.rejects(store.read('missing'), /not found/);
  if (process.platform !== 'win32') {
    assert.equal((await lstat(dataDirectory)).mode & 0o777, 0o700);
    assert.equal((await lstat(store.filePath)).mode & 0o777, 0o600);
  }
  await store.set('github-one', { type: 'github', token: 'rotated-test-secret' });
  assert.equal((await store.read('github-one', 'github')).token, 'rotated-test-secret');
  assert.equal(await store.remove('github-one'), true);
  assert.equal(await store.remove('github-one'), false);
  assert.deepEqual(await readdir(dataDirectory), ['credentials.json']);
});

test('credential validation rejects ambiguous authentication and never echoes input values', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-credential-validation-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const store = new CredentialStore(path.join(base, 'private'));
  const sentinel = 'credential-secret-sentinel';
  for (const input of [
    { type: 'github', token: sentinel, unexpected: sentinel },
    { type: sentinel, token: sentinel }, { type: 'github', token: 'space is forbidden' },
    { type: 'ftp', username: 'alice', password: 'first\r\nPASS injected' },
    { type: 'sftp', username: 'alice' },
    { type: 'sftp', username: 'alice', password: '' },
    { type: 'ftp', username: 'x'.repeat(257), password: sentinel },
    { type: 'github', token: 'x'.repeat(8193) },
    { type: 'sftp', username: 'alice', password: sentinel, privateKey: sentinel },
    { type: 'sftp', username: 'alice', password: sentinel, passphrase: sentinel },
    { type: 's3', accessKeyId: sentinel },
  ]) {
    await assert.rejects(store.set('example', input), (error: unknown) => error instanceof RemoteError
      && error.code === 'INVALID_CONFIG' && !error.message.includes(sentinel));
  }
  assert.equal(validateCredential({ type: 'sftp', username: 'alice', privateKey: 'fixture-key\ncontents', passphrase: sentinel }).type, 'sftp');
  assert.equal(validateCredential({ type: 'ftp', username: 'anonymous', password: '' }).type, 'ftp');
  await assert.rejects(store.set('../escape', { type: 'github', token: sentinel }), /Profile names/);
  await assert.rejects(store.set('constructor', { type: 'github', token: sentinel }), /Profile names/);
  await assert.rejects(store.set('CON', { type: 'github', token: sentinel }), /Profile names/);
  await assert.rejects(lstat(store.dataDirectory), { code: 'ENOENT' });
});

test('concurrent credential updates preserve both values and leave no staging files', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-credential-concurrent-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDirectory = path.join(base, 'private');
  const first = new CredentialStore(dataDirectory);
  const second = new CredentialStore(dataDirectory);
  // Establish ACLs before racing two separate store instances.
  await ensurePrivateDirectory(dataDirectory);
  await Promise.all([
    first.set('alpha', { type: 'github', token: 'alpha-test-token' }),
    second.set('beta', { type: 'github', token: 'beta-test-token' }),
  ]);
  assert.deepEqual((await first.list()).map(entry => entry.name), ['alpha', 'beta']);
  assert.deepEqual(await readdir(dataDirectory), ['credentials.json']);
});

test('private JSON rejects malformed, oversized and multiply linked credential files', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-private-json-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const store = new CredentialStore(path.join(base, 'private'));
  await store.set('example', { type: 'github', token: 'test-sentinel' });
  await writeFile(store.filePath, '{"test-sentinel":');
  await assert.rejects(store.list(), (error: unknown) => error instanceof RemoteError
    && error.code === 'INVALID_CONFIG' && !error.message.includes('test-sentinel'));
  await writeFile(store.filePath, 'x'.repeat(65));
  await assert.rejects(readPrivateJson(store.filePath, 64), /byte limit/);
  await assert.rejects(writePrivateJson(store.filePath, { oversized: 'x'.repeat(100) }, 64), /byte limit/);
  await unlink(store.filePath);
  const original = path.join(store.dataDirectory, 'original.json');
  await writePrivateJson(original, { example: { type: 'github', token: 'test-sentinel' } });
  await link(original, store.filePath);
  await assert.rejects(store.list(), /singly linked/);
  await assert.rejects(store.set('example', { type: 'github', token: 'replacement' }), /singly linked/);
  assert((await readFile(original, 'utf8')).includes('test-sentinel'));
  assert(!(await readdir(store.dataDirectory)).some(name => name.endsWith('.tmp') || name === '.profile.lock'));
});

test('private JSON and credential stdin accept a UTF-8 BOM written by Windows tools', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-private-bom-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const store = new CredentialStore(path.join(base, 'private'));
  await store.set('example', { type: 'github', token: 'original-test-token' });
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  await writeFile(store.filePath, Buffer.concat([bom, await readFile(store.filePath)]));
  assert.deepEqual(await store.list(), [{ name: 'example', type: 'github' }]);
  const output: string[] = [];
  await runAdminCommand(['credential', 'set', 'second'], {
    dataDirectory: store.dataDirectory, env: {}, stdin: Readable.from([Buffer.concat([bom, Buffer.from('{"type":"github","token":"bom-test-token"}')])]),
    stdout: { write: (chunk: string) => { output.push(chunk); } },
  });
  assert.deepEqual((await store.list()).map(item => item.name), ['example', 'second']);
  assert(!output.join('').includes('bom-test-token'));
});

test('remote add refuses a saved credential of another type', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-credential-type-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDirectory = path.join(base, 'private');
  const options = { dataDirectory, env: {}, stdout: { write: () => undefined } };
  await runAdminCommand(['init'], options);
  await new CredentialStore(dataDirectory).set('shared', { type: 'github', token: 'type-test-token' });
  const remote = { type: 's3', bucket: 'fixture-bucket', region: 'us-east-1', credential: 'shared' };
  await assert.rejects(runAdminCommand(['remote', 'add', 'storage'], { ...options, stdin: Readable.from([JSON.stringify(remote)]) }),
    (error: unknown) => error instanceof RemoteError && error.code === 'INVALID_CONFIG' && /different type/u.test(error.message));
  const listed: string[] = [];
  await runAdminCommand(['remote', 'list'], { ...options, stdout: { write: (chunk: string) => { listed.push(chunk); } } });
  assert.deepEqual(JSON.parse(listed.join('')).remotes, []);
});

test('private JSON and credential stdin reject malformed UTF-8 without replacing secret bytes', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-private-encoding-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const store = new CredentialStore(path.join(base, 'private'));
  await store.set('example', { type: 'github', token: 'original-test-token' });
  const invalidToken = Buffer.concat([Buffer.from('secret-sentinel-'), Buffer.from([0xc3, 0x28])]);
  const invalidStore = Buffer.concat([
    Buffer.from('{"example":{"type":"github","token":"'), invalidToken, Buffer.from('"}}'),
  ]);
  await writeFile(store.filePath, invalidStore);
  await assert.rejects(store.list(), (error: unknown) => error instanceof RemoteError
    && error.code === 'INVALID_CONFIG' && /UTF-8/u.test(error.message) && !error.message.includes('secret-sentinel'));
  const invalidInput = Buffer.concat([Buffer.from('{"type":"github","token":"'), invalidToken, Buffer.from('"}')]);
  const output: string[] = [];
  await assert.rejects(runAdminCommand(['credential', 'set', 'example'], {
    dataDirectory: store.dataDirectory, env: {}, stdin: Readable.from([invalidInput]),
    stdout: { write: (chunk: string) => { output.push(chunk); } },
  }), (error: unknown) => error instanceof RemoteError && error.code === 'INVALID_ARGUMENT'
    && /UTF-8/u.test(error.message) && !error.message.includes('secret-sentinel'));
  assert.deepEqual(output, []);
  assert.deepEqual(await readFile(store.filePath), invalidStore, 'rejected input must not alter the store');
});

test('private store refuses symlinked directories and files', { skip: process.platform === 'win32' ? 'POSIX symlink checks; Windows uses reparse-point checks and NTFS ACL verification.' : false }, async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-private-links-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const directory = path.join(base, 'private');
  await ensurePrivateDirectory(directory);
  const alias = path.join(base, 'alias');
  await symlink(directory, alias, 'dir');
  await assert.rejects(new CredentialStore(alias).list(), /symbolic links/);
  const outside = path.join(base, 'outside.json');
  await writeFile(outside, '{"sentinel":"untouched"}', { mode: 0o600 });
  await symlink(outside, path.join(directory, 'credentials.json'), 'file');
  const store = new CredentialStore(directory);
  await assert.rejects(store.list(), /symbolic links/);
  await assert.rejects(store.set('example', { type: 'github', token: 'secret' }), /symbolic links/);
  assert.equal(await readFile(outside, 'utf8'), '{"sentinel":"untouched"}');
});

test('unsafe POSIX ownership permissions fail without silently repairing stored secrets', { skip: process.platform === 'win32' ? 'POSIX permission bits; Windows is checked with native ACL APIs.' : false }, async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-private-permissions-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const store = new CredentialStore(path.join(base, 'private'));
  await store.set('example', { type: 'github', token: 'test-secret' });
  await chmod(store.filePath, 0o644);
  await assert.rejects(store.list(), /0700.*0600/);
  await assert.rejects(store.set('example', { type: 'github', token: 'replacement' }), /0700.*0600/);
  assert.equal((await lstat(store.filePath)).mode & 0o777, 0o644);
  await chmod(store.filePath, 0o600);
  await chmod(store.dataDirectory, 0o755);
  await assert.rejects(store.list(), /0700.*0600/);
  await chmod(store.dataDirectory, 0o700);
  assert.equal((await store.read('example', 'github')).token, 'test-secret');
});

test('Windows accepts an editor atomic save inheriting only the protected parent identities', { skip: process.platform !== 'win32' ? 'Requires Windows filesystem ownership and ACL execution.' : false }, async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-windows-editor-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const store = new CredentialStore(path.join(base, 'private'));
  await store.set('example', { type: 'github', token: 'initial-test-token' });
  const replacement = path.join(store.dataDirectory, 'editor-save.tmp');
  await writeFile(replacement, JSON.stringify({ example: { type: 'github', token: 'edited-test-token' } }), { mode: 0o600 });
  await rename(replacement, store.filePath);
  assert.equal((await store.read('example', 'github')).token, 'edited-test-token');
});

test('Windows private storage preserves Unicode paths across its native ACL subprocess', { skip: process.platform !== 'win32' ? 'Requires Windows PowerShell and native ACL execution.' : false }, async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-windows-unicode-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const store = new CredentialStore(path.join(base, 'private José 日本 🔒'));
  await store.set('example', { type: 'github', token: 'unicode-path-test-token' });
  assert.equal((await store.read('example', 'github')).token, 'unicode-path-test-token');
  assert.deepEqual(await store.list(), [{ name: 'example', type: 'github' }]);
  assert.equal(await store.remove('example'), true);
  assert.deepEqual(await readdir(store.dataDirectory), ['credentials.json']);
});

test('admin CLI creates profiles, takes secrets only on stdin and exposes no secrets in output', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-admin-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDirectory = path.join(base, 'private');
  const workspace = path.join(base, 'project');
  await mkdir(workspace);
  const chunks: string[] = [];
  const options = { env: {}, dataDirectory, stdout: { write: (chunk: string) => { chunks.push(chunk); } } };
  assert.equal(await runAdminCommand(['unrelated-command'], options), false);
  assert.equal(await runAdminCommand(['init'], options), true);
  await assert.rejects(lstat(path.join(dataDirectory, 'credentials.json')), { code: 'ENOENT' });
  assert.equal((await loadStartupConfig({}, { dataDirectory })).allowWrite, false);
  await runAdminCommand(['init', '--allow-write'], options);
  assert.equal((await loadStartupConfig({}, { dataDirectory })).allowWrite, false, 'idempotent init must not elevate an existing policy');

  const secret = 'test-token-never-print';
  await runAdminCommand(['credential', 'set', 'github-one'], { ...options, stdin: JSON.stringify({ type: 'github', token: secret }) });
  await runAdminCommand(['remote', 'add', 'origin'], { ...options, stdin: JSON.stringify({ type: 'github', owner: 'example', repo: 'project', branch: 'main', credential: 'github-one' }) });
  await runAdminCommand(['project', 'add', 'website', '--local', workspace, '--remote', 'origin', '--allow-push'], options);
  await runAdminCommand(['remote', 'list'], options);
  await runAdminCommand(['project', 'list'], options);
  await runAdminCommand(['credential', 'list'], options);
  assert(!chunks.join('').includes(secret));
  assert(!(await readFile(path.join(dataDirectory, 'config.json'), 'utf8')).includes(secret));
  const config = await loadStartupConfig({}, { dataDirectory });
  assert.deepEqual(config.roots, [workspace]);
  assert.equal(config.projects.website!.allowPull, true);
  assert.equal(config.projects.website!.allowPush, true);
  assert.equal(config.remotes.origin!.credential, 'github-one');
  await assert.rejects(runAdminCommand(['credential', 'set', 'github-one', secret], options), /Usage/);
  await assert.rejects(runAdminCommand(['credential', 'set', 'github-one'], { ...options, stdin: `{${secret}` }), (error: unknown) => error instanceof RemoteError && !error.message.includes(secret));
  await assert.rejects(runAdminCommand(['credential', 'set', 'github-one'], { ...options, stdin: JSON.stringify({ type: 'ftp', username: 'alice', password: secret }) }), /does not match/);
  await assert.rejects(runAdminCommand(['remote', 'add', 'origin'], { ...options, stdin: JSON.stringify({ type: 'github', owner: 'example', repo: 'other', branch: 'main', credential: 'github-one' }) }), /already exists/);
  await runAdminCommand(['credential', 'remove', 'github-one'], options);
  assert.deepEqual(await new CredentialStore(dataDirectory).list(), []);
  assert(!chunks.join('').includes(secret));

  const explicit = path.join(base, 'explicit-write');
  await runAdminCommand(['init', '--allow-write'], { ...options, dataDirectory: explicit });
  assert.equal((await loadStartupConfig({}, { dataDirectory: explicit })).allowWrite, true);
});
