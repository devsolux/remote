import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { RemoteError } from '../src/errors.js';
import { CredentialStore, writePrivateJson } from '../src/profile-store.js';
import {
  CredentialStoreError, defaultKeyProtector, MacKeychainProtector, PRODUCTION_BACKENDS, SecretServiceProtector, WindowsDpapiProtector,
} from '../src/secure-store.js';
import type { HelperOptions, HelperResult } from '../src/subprocess.js';
import { MemoryProtector } from './helpers/test-protector.js';

const fixtureRoot = fileURLToPath(new URL('../', import.meta.url));
const state = (expected: string) => (error: unknown) => error instanceof CredentialStoreError && error.state === expected;

async function home(t: test.TestContext, label: string) {
  const base = await mkdtemp(path.join(fixtureRoot, `remote-${label}-`));
  t.after(() => rm(base, { recursive: true, force: true }));
  return path.join(base, 'private');
}

test('tampered, swapped or foreign vault entries fail integrity checks without revealing values', async t => {
  const directory = await home(t, 'vault-integrity');
  const protector = new MemoryProtector();
  const store = new CredentialStore(directory, { protector });
  await store.set('alpha', { type: 'github', token: 'alpha-secret-token' });
  await store.set('beta', { type: 'github', token: 'beta-secret-token' });
  const original = JSON.parse(await readFile(store.vaultPath, 'utf8')) as { credentials: Record<string, Record<string, string>> };

  // Entries are bound to their names: swapping ciphertexts is detected, not silently accepted.
  const swapped = structuredClone(original);
  swapped.credentials.alpha = original.credentials.beta!;
  await writePrivateJson(store.vaultPath, swapped);
  await assert.rejects(store.read('alpha', 'github'), (error: unknown) => state('invalid')(error) && !String((error as Error).message).includes('secret'));

  const flipped = structuredClone(original);
  const bytes = Buffer.from(flipped.credentials.alpha!.ciphertext!, 'base64');
  bytes[0] = bytes[0]! ^ 1;
  flipped.credentials.alpha!.ciphertext = bytes.toString('base64');
  await writePrivateJson(store.vaultPath, flipped);
  await assert.rejects(store.read('alpha', 'github'), state('invalid'));

  // A different key (another machine, a replaced keychain item) is recognised before decryption.
  await writePrivateJson(store.vaultPath, original);
  const [homeId] = protector.keys.keys();
  protector.keys.set(homeId!, Buffer.alloc(32, 9));
  await assert.rejects(store.read('beta', 'github'), state('invalid'));
  protector.keys.delete(homeId!);
  await assert.rejects(store.read('beta', 'github'), (error: unknown) => state('missing')(error) && (error as RemoteError).code === 'NOT_FOUND');
  // Listing needs no key and keeps working, so operators can see what must be re-added.
  assert.deepEqual((await store.list()).map(item => item.name), ['alpha', 'beta']);
  assert.equal((await store.status()).vault_key, 'missing');

  // A vault made by another backend (here: a different test backend) is never opened by this one.
  await assert.rejects(new CredentialStore(directory, { protector: new MemoryProtector('test-other') }).list(), state('invalid'));
});

test('locked and unavailable OS stores fail closed and never fall back to plaintext', async t => {
  const directory = await home(t, 'vault-locked');
  const protector = new MemoryProtector();
  const store = new CredentialStore(directory, { protector });
  protector.state = 'unavailable';
  await assert.rejects(store.set('example', { type: 'github', token: 'never-written-token' }), (error: unknown) => state('unavailable')(error) && (error as RemoteError).code === 'NOT_SUPPORTED');
  assert.deepEqual((await readdir(directory)).filter(name => name !== '.profile.lock'), [], 'no vault or plaintext file was created');
  protector.state = 'available';
  await store.set('example', { type: 'github', token: 'stored-token' });
  protector.state = 'locked';
  await assert.rejects(store.read('example', 'github'), (error: unknown) => state('locked')(error) && (error as RemoteError).code === 'ACCESS_DENIED');
  await assert.rejects(store.set('other', { type: 'github', token: 'locked-token' }), state('locked'));
  assert.deepEqual((await store.list()).map(item => item.name), ['example']);
  const status = await store.status();
  assert.equal(status.backend.state, 'locked'); assert.equal(status.vault_key, 'locked');
  // Removing an entry needs no key, so cleanup works even while the store is locked.
  assert.equal(await store.remove('example'), true);
  for (const name of await readdir(directory)) assert(!(await readFile(path.join(directory, name), 'utf8')).includes('token'));
});

test('a key created for a vault that could not be written is removed again', async t => {
  const directory = await home(t, 'vault-rollback');
  const protector = new MemoryProtector();
  // Simulate a failure after the OS item exists: the private directory becomes unsafe before the vault write.
  protector.onCreate = async () => { if (process.platform !== 'win32') await chmod(directory, 0o755); };
  const store = new CredentialStore(directory, { protector });
  if (process.platform === 'win32') { t.skip('POSIX permission fault injection'); return; }
  await assert.rejects(store.set('example', { type: 'github', token: 'rollback-token' }), /0700/);
  assert.equal(protector.keys.size, 0);
  assert(protector.calls.includes('remove'));
  await chmod(directory, 0o700);
  await assert.rejects(lstat(store.vaultPath), { code: 'ENOENT' });
});

test('production key protectors are chosen by platform only; unsupported platforms fail closed', async () => {
  assert.equal(defaultKeyProtector('darwin').backend, 'macos-keychain');
  assert.equal(defaultKeyProtector('linux').backend, 'linux-secret-service');
  assert.equal(defaultKeyProtector('win32').backend, 'windows-dpapi');
  for (const platform of ['darwin', 'linux', 'win32'] as const) assert(PRODUCTION_BACKENDS.includes(defaultKeyProtector(platform).backend));
  assert(!PRODUCTION_BACKENDS.includes(new MemoryProtector().backend));
  const unsupported = defaultKeyProtector('aix');
  assert.equal((await unsupported.status()).state, 'unavailable');
  await assert.rejects(unsupported.read({ homeId: '00000000-0000-4000-8000-000000000000', dataDirectory: os.tmpdir() }), state('unavailable'));
  const bundle = await readFile(fileURLToPath(new URL('../../plugin/dist/remote.mjs', import.meta.url)), 'utf8');
  assert(!bundle.includes('test-memory') && !bundle.includes('TEST_KEY_PROTECTOR_DIR'), 'test protectors are not part of the distributed bundle');
});

interface Recorded { executable: string; args: readonly string[]; options: HelperOptions }
function fakeRunner(respond: (call: Recorded) => Partial<HelperResult>) {
  const calls: Recorded[] = [];
  const run = async (executable: string, args: readonly string[], options: HelperOptions): Promise<HelperResult> => {
    const call = { executable, args, options };
    calls.push(call);
    return { code: 0, stdout: Buffer.alloc(0), stderr: '', ...respond(call) };
  };
  return { calls, run };
}
const reference = { homeId: '12345678-1234-4123-8123-123456789abc', dataDirectory: os.tmpdir() };
const key = Buffer.alloc(32, 0x5a);

test('macOS Keychain helper passes the key only on stdin and maps security exit codes', async () => {
  let stored: string | undefined;
  const fake = fakeRunner(call => {
    if (call.args[0] === '-i') { stored = /-w (\S+)/u.exec(String(call.options.stdin))?.[1]; return { code: stored === undefined ? 1 : 0 }; }
    if (call.args[0] === 'find-generic-password') return stored === undefined ? { code: 44 } : { code: 0, stdout: Buffer.from(`${stored}\n`) };
    return { code: 0 };
  });
  const protector = new MacKeychainProtector({ run: fake.run, env: { HOME: '/home/test', GH_TOKEN: 'leak', SSH_AUTH_SOCK: '/tmp/agent' } });
  assert.equal(await protector.read(reference), undefined);
  await protector.create(reference, key);
  assert.deepEqual(await protector.read(reference), key);
  for (const call of fake.calls) {
    assert.equal(call.executable, '/usr/bin/security');
    assert(!call.args.join(' ').includes(key.toString('base64')), 'the key never appears in arguments');
    assert.deepEqual(Object.keys(call.options.env).sort(), ['HOME', 'PATH']);
    assert(call.args.includes('devsolux.remote') || String(call.options.stdin).includes('-s devsolux.remote'));
  }
  assert.match(String(fake.calls[1]!.options.stdin), /^add-generic-password -s devsolux\.remote -a vault-key\/12345678-1234-4123-8123-123456789abc .*-w \S+\n$/u);
  for (const [code, expected] of [[128, 'locked'], [51, 'locked'], [1, 'unavailable']] as const) {
    const failing = new MacKeychainProtector({ run: fakeRunner(() => ({ code })).run });
    await assert.rejects(failing.read(reference), state(expected));
  }
  const duplicate = new MacKeychainProtector({ run: fakeRunner(() => ({ code: 45 })).run });
  await assert.rejects(duplicate.create(reference, key), (error: unknown) => error instanceof RemoteError && error.code === 'CONFLICT');
  const timedOut = new MacKeychainProtector({ run: async () => { throw new RemoteError('IO_ERROR', 'A helper program exceeded its time limit and was stopped.'); } });
  await assert.rejects(timedOut.read(reference), (error: unknown) => state('locked')(error) && /prompt/.test((error as Error).message));
  const garbage = new MacKeychainProtector({ run: fakeRunner(() => ({ code: 0, stdout: Buffer.from('not-a-key') })).run });
  await assert.rejects(garbage.read(reference), state('invalid'));
  assert.throws(() => new MacKeychainProtector({ keychain: 'relative/path' }), /absolute/);
});

test('Secret Service helper requires a session bus, stores via stdin and never replaces an item', async () => {
  const items = new Map<string, string>();
  const fake = fakeRunner(call => {
    const account = call.args[call.args.indexOf('account') + 1]!;
    if (call.args[0] === 'lookup') return items.has(account) ? { code: 0, stdout: Buffer.from(items.get(account)!) } : { code: 1 };
    if (call.args[0] === 'store') { items.set(account, String(call.options.stdin)); return { code: 0 }; }
    return { code: 0 };
  });
  const env = { HOME: '/home/test', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', GH_TOKEN: 'leak' };
  const protector = new SecretServiceProtector({ executable: '/usr/bin/secret-tool', run: fake.run, env });
  assert.equal(await protector.read(reference), undefined);
  await protector.create(reference, key);
  assert.deepEqual(await protector.read(reference), key);
  await assert.rejects(protector.create(reference, key), (error: unknown) => error instanceof RemoteError && error.code === 'CONFLICT');
  for (const call of fake.calls) {
    assert(!call.args.join(' ').includes(key.toString('base64')));
    assert.equal(call.options.env.GH_TOKEN, undefined);
  }
  await assert.rejects(new SecretServiceProtector({ executable: '/usr/bin/secret-tool', run: fake.run, env: { HOME: '/home/test' } }).read(reference), state('unavailable'));
  await assert.rejects(new SecretServiceProtector({ executable: '/usr/bin/secret-tool', run: fakeRunner(() => ({ code: 1, stderr: 'Cannot get secret of a locked object' })).run, env }).read(reference), state('locked'));
  await assert.rejects(new SecretServiceProtector({ executable: '/usr/bin/secret-tool', run: fakeRunner(() => ({ code: 1, stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY' })).run, env }).read(reference), state('unavailable'));
});

test('Windows DPAPI helper sends data only through stdin to a fixed PowerShell script', async t => {
  const directory = await home(t, 'dpapi-fake');
  const files = new Map<string, unknown>();
  const fake = fakeRunner(call => {
    const request = JSON.parse(String(call.options.stdin)) as { action: string; data: string };
    const data = Buffer.from(request.data, 'base64');
    // A reversible stand-in for DPAPI, enough to check plumbing.
    return { code: 0, stdout: Buffer.from(Buffer.from(data.map(byte => byte ^ 0xff)).toString('base64')) };
  });
  const protector = new WindowsDpapiProtector({ run: fake.run, env: { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\test', GH_TOKEN: 'leak' },
    files: { read: async file => files.get(file), write: async (file, value) => { files.set(file, value); } } });
  const local = { ...reference, dataDirectory: directory };
  assert.equal(await protector.read(local), undefined);
  await protector.create(local, key);
  assert.deepEqual(await protector.read(local), key);
  const saved = [...files.values()][0] as { protected: string };
  assert.notEqual(saved.protected, key.toString('base64'));
  for (const call of fake.calls) {
    assert.equal(call.executable, path.win32.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    assert(!call.args.join(' ').includes(key.toString('base64')));
    assert.equal(call.options.env.GH_TOKEN, undefined);
    // The same minimal environment as the ACL helper: DPAPI follows the process token, not profile variables.
    assert.deepEqual({ ...call.options.env }, { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules' });
  }
  await assert.rejects(protector.create(local, key), (error: unknown) => error instanceof RemoteError && error.code === 'CONFLICT');
  const refusing = new WindowsDpapiProtector({ run: fakeRunner(() => ({ code: 1 })).run, env: { SystemRoot: 'C:\\Windows' }, files: { read: async () => ({ format: 'devsolux.remote.dpapi-key', version: 1, homeId: reference.homeId, protected: 'AAAA' }), write: async () => undefined } });
  await assert.rejects(refusing.read(local), state('invalid'));
});

const run = promisify(execFile);
test('real macOS Keychain round trip in a throwaway keychain file', { skip: process.platform !== 'darwin' ? 'Requires macOS and /usr/bin/security.' : false }, async t => {
  // A separate keychain file, never added to the user's search list; the login keychain is not touched.
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote-mcp-keychain-'));
  const keychain = path.join(base, 'test.keychain-db');
  const password = 'remote-mcp-test-keychain';
  t.after(async () => { await run('/usr/bin/security', ['delete-keychain', keychain]).catch(() => undefined); await rm(base, { recursive: true, force: true }); });
  await run('/usr/bin/security', ['create-keychain', '-p', password, keychain]);
  await run('/usr/bin/security', ['unlock-keychain', '-p', password, keychain]);
  const protector = new MacKeychainProtector({ keychain });
  assert.equal((await protector.status()).state, 'available');
  const store = new CredentialStore(path.join(base, 'home'), { protector });
  await store.set('repo', { type: 'github', token: 'keychain-test-token' });
  assert.equal((await store.read('repo', 'github')).token, 'keychain-test-token');
  assert(!(await readFile(store.vaultPath, 'utf8')).includes('keychain-test-token'));
  const { stdout } = await run('/usr/bin/security', ['list-keychains', '-d', 'user']);
  assert(!stdout.includes(keychain), 'the test keychain never joins the user search list');
  // Locked-keychain behaviour is covered with a fake runner above: in a desktop session macOS would show an
  // unlock prompt, which an automated test must not trigger.
  const vault = JSON.parse(await readFile(store.vaultPath, 'utf8')) as { homeId: string };
  assert.equal(await protector.remove({ homeId: vault.homeId, dataDirectory: store.dataDirectory }), true);
  await assert.rejects(store.read('repo', 'github'), state('missing'));
});

test('real Windows DPAPI round trip for the current user', { skip: process.platform !== 'win32' ? 'Requires Windows PowerShell 5.1 and DPAPI.' : false }, async t => {
  const directory = await home(t, 'dpapi-real');
  const store = new CredentialStore(directory, { protector: new WindowsDpapiProtector() });
  await store.set('repo', { type: 'github', token: 'dpapi-test-token' });
  assert.equal((await store.read('repo', 'github')).token, 'dpapi-test-token');
  for (const name of await readdir(directory)) assert(!(await readFile(path.join(directory, name), 'utf8')).includes('dpapi-test-token'));
});

test('real Secret Service round trip', { skip: process.platform !== 'linux' || !process.env.DBUS_SESSION_BUS_ADDRESS || process.env.TEST_SECRET_SERVICE !== '1'
  ? 'Opt-in (TEST_SECRET_SERVICE=1) on Linux with an unlocked Secret Service; it writes to the default collection.' : false }, async t => {
  const directory = await home(t, 'secret-service-real');
  const protector = new SecretServiceProtector();
  const store = new CredentialStore(directory, { protector });
  await store.set('repo', { type: 'github', token: 'secret-service-test-token' });
  const vault = JSON.parse(await readFile(store.vaultPath, 'utf8')) as { homeId: string };
  t.after(() => protector.remove({ homeId: vault.homeId, dataDirectory: directory }).catch(() => undefined));
  assert.equal((await store.read('repo', 'github')).token, 'secret-service-test-token');
});
