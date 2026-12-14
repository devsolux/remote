import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { loadConfig } from '../src/config.js';
import type { RuntimeConfig } from '../src/config.js';
import { FileService } from '../src/files.js';
import { PathPolicy } from '../src/path-policy.js';

async function fixture(t: TestContext, overrides: Partial<RuntimeConfig> = {}) {
  const base = await realpath(await mkdtemp(path.join(fileURLToPath(new URL('../', import.meta.url)), 'remote-mcp-files-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'approved');
  const outside = path.join(base, 'outside');
  await mkdir(root);
  await mkdir(outside);
  const config: RuntimeConfig = { ...await loadConfig({ REMOTE_MCP_ROOTS: JSON.stringify([root]), REMOTE_MCP_ALLOW_WRITE: 'true' }), ...overrides };
  const policy = new PathPolicy(config);
  return { base, root, outside, config, policy, files: new FileService(config, policy) };
}
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

test('paths are rooted explicitly and reject traversal, sibling prefixes and unconfigured access', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'ok.txt'), 'ok');
  await writeFile(path.join(f.outside, 'secret.txt'), 'secret');
  await mkdir(`${f.root}-sibling`);
  assert.equal(await f.policy.resolve('ok.txt'), path.join(f.root, 'ok.txt'));
  await assert.rejects(f.policy.resolve('../outside/secret.txt'), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.policy.resolve(`${f.root}-sibling`), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.policy.resolve('bad\0name'), { code: 'INVALID_ARGUMENT' });
  const unconfigured = new PathPolicy({ ...f.config, roots: [] });
  await assert.rejects(unconfigured.resolve('ok.txt'), { code: 'ACCESS_DENIED' });
});

test('path comparisons preserve POSIX case', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const caseDifferent = path.join(f.base, 'APPROVED');
  await mkdir(caseDifferent, { recursive: true });
  if ((await stat(caseDifferent)).ino === (await stat(f.root)).ino) { t.skip('The filesystem is case-insensitive.'); return; }
  await writeFile(path.join(caseDifferent, 'secret.txt'), 'secret');
  await assert.rejects(f.policy.resolve(path.join(caseDifferent, 'secret.txt')), { code: 'ACCESS_DENIED' });
});

test('on macOS, private and credential locations are refused in any letter case or Unicode form', async (t) => {
  const f = await fixture(t);
  const home = path.join(f.root, 'home');
  const sensitive = [path.join(home, '.aws'), path.join(home, 'Caf\u00e9', '.ssh')];
  const config = { ...f.config, sensitivePaths: sensitive, protectedPaths: sensitive };
  // Pure path comparisons, so this runs on every OS: a credential folder created after startup as .AWS is .aws on macOS.
  const mac = new PathPolicy(config, 'darwin');
  for (const candidate of [path.join(home, '.AWS', 'credentials'), path.join(home, '.aws', 'config'), path.join(home, 'Cafe\u0301', '.SSH', 'id_ed25519')]) {
    assert.equal(mac.isSensitive(candidate), true, candidate);
    assert.throws(() => mac.assertWritable(candidate), { code: 'ACCESS_DENIED' }, candidate);
  }
  assert.equal(mac.isSensitive(path.join(home, 'aws-notes', 'readme.txt')), false);
  // Elsewhere the exact spelling still decides, as case-sensitive filesystems do.
  assert.equal(new PathPolicy(config, 'linux').isSensitive(path.join(home, '.AWS', 'credentials')), false);
  if (process.platform !== 'darwin') return;
  // The real bypass: the folder did not exist at startup and was then created with other letter case.
  await mkdir(path.join(home, '.AWS'), { recursive: true });
  await writeFile(path.join(home, '.AWS', 'credentials'), '[default]');
  const live = new PathPolicy(config);
  await assert.rejects(live.resolve(path.join(home, '.aws', 'credentials')), { code: 'ACCESS_DENIED' });
  await assert.rejects(live.resolve(path.join(home, '.AWS', 'credentials')), { code: 'ACCESS_DENIED' });
});

test('path policy snapshots mutable configuration arrays', async (t) => {
  const f = await fixture(t);
  const roots = [f.root];
  const protectedPaths = [path.join(f.root, 'policy.json')];
  const config = { ...f.config, roots, protectedPaths };
  const policy = new PathPolicy(config);
  roots.push(f.outside);
  protectedPaths.length = 0;
  await assert.rejects(policy.resolve(f.outside), { code: 'ACCESS_DENIED' });
  assert.throws(() => policy.assertWritable(path.join(f.root, 'policy.json')), { code: 'ACCESS_DENIED' });
});

test('existing and dangling symlink escapes are denied', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.outside, 'secret.txt'), 'secret');
  await symlink(f.outside, path.join(f.root, 'escape'));
  await symlink(path.join(f.outside, 'missing'), path.join(f.root, 'dangling'));
  await assert.rejects(f.files.readFile({ path: 'escape/secret.txt' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.writeFile({ path: 'escape/new.txt', content: 'no' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.writeFile({ path: 'dangling/new.txt', content: 'no' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.createDirectory({ path: 'dangling/new' }), { code: 'ACCESS_DENIED' });
  assert.deepEqual(await readdir(f.outside), ['secret.txt']);
});

test('in-root symlinks can be read but create-only writes and moves cannot replace a dangling link', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'real.txt'), 'real');
  await symlink('real.txt', path.join(f.root, 'alias.txt'));
  await symlink('missing.txt', path.join(f.root, 'dangling.txt'));
  assert.equal((await f.files.readFile({ path: 'alias.txt' })).text, 'real');
  await assert.rejects(f.files.writeFile({ path: 'dangling.txt', content: 'no' }), { code: 'CONFLICT' });
  await assert.rejects(f.files.moveFile({ source: 'real.txt', destination: 'dangling.txt' }), { code: 'CONFLICT' });
  await assert.rejects(f.files.moveFile({ source: 'alias.txt', destination: 'moved.txt' }), { code: 'NOT_SUPPORTED' });
  assert.equal((await lstat(path.join(f.root, 'dangling.txt'))).isSymbolicLink(), true);
});

test('read-only policy denies all mutation entrypoints', async (t) => {
  const f = await fixture(t, { allowWrite: false });
  await writeFile(path.join(f.root, 'old.txt'), 'old');
  await assert.rejects(f.files.writeFile({ path: 'new.txt', content: 'new' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.editBlock({ path: 'old.txt', old_text: 'old', new_text: 'new', expected_hash: digest('old') }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.createDirectory({ path: 'new' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.moveFile({ source: 'old.txt', destination: 'new.txt' }), { code: 'ACCESS_DENIED' });
  assert.equal(await readFile(path.join(f.root, 'old.txt'), 'utf8'), 'old');
});

test('configuration and installation paths are protected through exact, ancestor and symlink targets', async (t) => {
  const f = await fixture(t);
  const protectedFile = path.join(f.root, '.config', 'config.json');
  const runtime = path.join(f.root, 'runtime');
  await mkdir(path.dirname(protectedFile));
  await mkdir(runtime);
  await writeFile(protectedFile, '{}');
  await writeFile(path.join(runtime, 'remote.mjs'), 'runtime');
  const config = { ...f.config, protectedPaths: [protectedFile, runtime] };
  const files = new FileService(config, new PathPolicy(config));
  await assert.rejects(files.writeFile({ path: protectedFile, content: '[]', expected_hash: digest('{}') }), { code: 'ACCESS_DENIED' });
  await assert.rejects(files.editBlock({ path: protectedFile, old_text: '{}', new_text: '[]', expected_hash: digest('{}') }), { code: 'ACCESS_DENIED' });
  await assert.rejects(files.createDirectory({ path: '.config' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(files.writeFile({ path: 'runtime/new.mjs', content: 'no' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(files.moveFile({ source: protectedFile, destination: 'moved.json' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(files.moveFile({ source: 'runtime/remote.mjs', destination: 'moved.mjs' }), { code: 'ACCESS_DENIED' });
  if (process.platform !== 'win32') {
    await symlink(protectedFile, path.join(f.root, 'policy-alias'));
    await assert.rejects(files.writeFile({ path: 'policy-alias', content: '[]', expected_hash: digest('{}') }), { code: 'ACCESS_DENIED' });
  }
  assert.equal(await readFile(protectedFile, 'utf8'), '{}');
});

test('reads preserve byte hashes, BOM, CRLF and line pagination', async (t) => {
  const f = await fixture(t);
  const original = '\uFEFFone\r\ntwo\r\nthree';
  await writeFile(path.join(f.root, 'text.txt'), original);
  const full = await f.files.readFile({ path: 'text.txt' });
  assert.equal(full.text, original);
  assert.equal(full.sha256, digest(Buffer.from(original)));
  assert.equal(full.bytes, Buffer.byteLength(original));
  const page = await f.files.readFile({ path: 'text.txt', offset: 1, length: 1 });
  assert.equal(page.text, 'two\r');
  assert.equal(page.next_offset, 2);
  assert.equal(page.truncated, true);
  assert.equal(page.sha256, full.sha256);
  await writeFile(path.join(f.root, 'empty.txt'), '');
  assert.equal((await f.files.readFile({ path: 'empty.txt' })).total_lines, 0);
});

test('file reads reject invalid UTF-8, binary, oversized and nonregular files', async (t) => {
  const f = await fixture(t, { maxFileBytes: 1024 });
  await writeFile(path.join(f.root, 'invalid.bin'), Buffer.from([0xff, 0xfe]));
  await writeFile(path.join(f.root, 'binary.bin'), Buffer.from([65, 0, 66]));
  await writeFile(path.join(f.root, 'huge.txt'), 'a'.repeat(1025));
  await assert.rejects(f.files.readFile({ path: 'invalid.bin' }), { code: 'NOT_SUPPORTED' });
  await assert.rejects(f.files.readFile({ path: 'binary.bin' }), { code: 'NOT_SUPPORTED' });
  await assert.rejects(f.files.readFile({ path: 'huge.txt' }), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(f.files.readFile({ path: '.' }));
  await assert.rejects(f.files.writeFile({ path: 'new.txt', content: '\ud800' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.files.writeFile({ path: 'new.txt', content: 'a'.repeat(1025) }), { code: 'LIMIT_EXCEEDED' });
});

test('output bounds preserve Unicode and report partial results', async (t) => {
  const f = await fixture(t, { maxOutputBytes: 1024 });
  const original = '😀'.repeat(2000);
  await writeFile(path.join(f.root, 'long.txt'), original);
  const result = await f.files.readFile({ path: 'long.txt' });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 1024);
  assert.equal(result.truncated, true);
  assert.equal(result.stop_reason, 'output_limit');
  assert.equal(result.sha256, digest(original));
  assert.ok(original.startsWith(String(result.text)));
  assert.equal(String(result.text).includes('\uFFFD'), false);
  assert.equal(Buffer.from(String(result.text)).toString('utf8'), result.text);
  const batch = await f.files.readMultipleFiles({ paths: ['long.txt', 'missing.txt'] });
  assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= 1024);
  assert.equal(batch.truncated, true);
});

test('batch reads retain individual errors without hiding successful files', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'ok.txt'), 'ok');
  const result = await f.files.readMultipleFiles({ paths: ['ok.txt', 'missing.txt', '../outside/no.txt'] });
  const files = result.files as Array<Record<string, unknown>>;
  assert.equal(files[0]!.text, 'ok');
  assert.deepEqual(files[1]!.error, { code: 'NOT_FOUND', message: 'The requested file or directory does not exist.' });
  assert.equal((files[2]!.error as Record<string, unknown>).code, 'ACCESS_DENIED');
});

test('create-only and hash-guarded writes prevent accidental overwrite and preserve mode', async (t) => {
  const f = await fixture(t);
  const created = await f.files.writeFile({ path: 'file.txt', content: 'original' });
  assert.equal(created.created, true);
  assert.equal(created.sha256, digest('original'));
  await chmod(path.join(f.root, 'file.txt'), 0o640);
  const mode = (await stat(path.join(f.root, 'file.txt'))).mode & 0o777;
  await assert.rejects(f.files.writeFile({ path: 'file.txt', content: 'wrong' }), { code: 'CONFLICT' });
  await assert.rejects(f.files.writeFile({ path: 'file.txt', content: 'wrong', expected_hash: digest('stale') }), { code: 'CONFLICT' });
  const updated = await f.files.writeFile({ path: 'file.txt', content: 'updated', expected_hash: String(created.sha256) });
  assert.equal(updated.created, false);
  assert.equal(await readFile(path.join(f.root, 'file.txt'), 'utf8'), 'updated');
  assert.equal((await stat(path.join(f.root, 'file.txt'))).mode & 0o777, mode);
  assert.deepEqual(await readdir(f.root), ['file.txt']);
});

test('concurrent writers across service instances serialize and reject a stale second update', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'file.txt'), 'original');
  const other = new FileService(f.config, new PathPolicy(f.config));
  const results = await Promise.allSettled([
    f.files.writeFile({ path: 'file.txt', content: 'first', expected_hash: digest('original') }),
    other.writeFile({ path: 'file.txt', content: 'second', expected_hash: digest('original') }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.equal(rejected?.reason.code, 'CONFLICT');
  assert.equal(await readFile(path.join(f.root, 'file.txt'), 'utf8'), 'first');
});

test('exact edits reject ambiguity, stale data and oversized expansion', async (t) => {
  const f = await fixture(t, { maxFileBytes: 1024 });
  await writeFile(path.join(f.root, 'file.txt'), 'one one');
  await assert.rejects(f.files.editBlock({ path: 'file.txt', old_text: 'one', new_text: 'two', expected_hash: digest('one one') }), { code: 'CONFLICT' });
  await assert.rejects(f.files.editBlock({ path: 'file.txt', old_text: 'ONE', new_text: 'two', expected_hash: digest('one one') }), { code: 'CONFLICT' });
  await assert.rejects(f.files.editBlock({ path: 'file.txt', old_text: 'one', new_text: 'two', expected_hash: digest('stale') }), { code: 'CONFLICT' });
  await assert.rejects(f.files.editBlock({ path: 'file.txt', old_text: 'one', new_text: 'x'.repeat(1024), expected_replacements: 2, expected_hash: digest('one one') }), { code: 'LIMIT_EXCEEDED' });
  const result = await f.files.editBlock({ path: 'file.txt', old_text: 'one', new_text: 'two', expected_replacements: 2, expected_hash: digest('one one') });
  assert.equal(result.replacements, 2);
  assert.equal(await readFile(path.join(f.root, 'file.txt'), 'utf8'), 'two two');
});

test('directories can be created within roots and moves never overwrite destinations', async (t) => {
  const f = await fixture(t);
  await f.files.createDirectory({ path: 'a/b' });
  assert.equal((await stat(path.join(f.root, 'a/b'))).isDirectory(), true);
  await writeFile(path.join(f.root, 'source.txt'), 'source');
  await writeFile(path.join(f.root, 'existing.txt'), 'existing');
  await assert.rejects(f.files.moveFile({ source: 'source.txt', destination: 'existing.txt' }), { code: 'CONFLICT' });
  assert.equal(await readFile(path.join(f.root, 'existing.txt'), 'utf8'), 'existing');
  await f.files.moveFile({ source: 'source.txt', destination: 'a/b/moved.txt' });
  await assert.rejects(lstat(path.join(f.root, 'source.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(f.root, 'a/b/moved.txt'), 'utf8'), 'source');
  await assert.rejects(f.files.moveFile({ source: 'a', destination: 'new-a' }), { code: 'NOT_SUPPORTED' });
  await assert.rejects(f.files.createDirectory({ path: '.' }), { code: 'ACCESS_DENIED' });
});

test('directory listing is sorted, bounded by depth and never descends into symlinks', async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, 'alpha'));
  await mkdir(path.join(f.root, 'beta'));
  await writeFile(path.join(f.root, 'zeta.txt'), 'z');
  await writeFile(path.join(f.root, 'alpha/a.txt'), 'a');
  await writeFile(path.join(f.root, 'beta/b.txt'), 'b');
  if (process.platform !== 'win32') await symlink(f.outside, path.join(f.root, 'escape'));
  const shallow = await f.files.listDirectory({ path: '.', depth: 1 });
  assert.ok((shallow.entries as Array<{ depth: number }>).every((entry) => entry.depth === 1));
  const deep = await f.files.listDirectory({ path: '.', depth: 2 });
  const names = (deep.entries as Array<{ relative_path: string }>).map((entry) => entry.relative_path);
  const top = process.platform === 'win32' ? ['alpha', 'beta', 'zeta.txt'] : ['alpha', 'beta', 'escape', 'zeta.txt'];
  // Relative paths are portable POSIX paths on every OS, like sync paths.
  assert.deepEqual(names, [...top, 'alpha/a.txt', 'beta/b.txt']);
  const found = await f.files.searchFiles({ path: '.', pattern: 'alpha/a', search_type: 'files' });
  assert.deepEqual((found.matches as Array<{ relative_path: string }>).map((match) => match.relative_path), ['alpha/a.txt']);
  const limited = await f.files.listDirectory({ path: '.', limit: 1 });
  assert.equal((limited.entries as unknown[]).length, 1);
  assert.equal(limited.stop_reason, 'result_limit');
});

test('literal search handles case, skips binary files and exposes scan and output limits', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'alpha.txt'), 'needle.\nneedlex\nNEEDLE.');
  await writeFile(path.join(f.root, 'binary.bin'), Buffer.from([0, 65]));
  await writeFile(path.join(f.root, 'zeta.txt'), 'nothing');
  const content = await f.files.searchFiles({ path: '.', pattern: 'needle.', search_type: 'content', ignore_case: true });
  assert.deepEqual((content.matches as Array<{ line: number }>).map((match) => match.line), [1, 3]);
  assert.equal(content.skipped_files, 1);
  const paths = await f.files.searchFiles({ path: '.', pattern: '.txt' });
  assert.equal((paths.matches as unknown[]).length, 2);
  const limited = await f.files.searchFiles({ path: '.', pattern: '.txt', max_results: 1 });
  assert.equal(limited.stop_reason, 'result_limit');
  const boundedConfig = { ...f.config, maxSearchEntries: 1 };
  const bounded = new FileService(boundedConfig, new PathPolicy(boundedConfig));
  const scan = await bounded.searchFiles({ path: '.', pattern: '.txt' });
  assert.equal(scan.stop_reason, 'entry_limit');
  assert.ok(Number(scan.examined) <= 1);
  const expiredConfig = { ...f.config, maxSearchMs: 0 };
  const expired = new FileService(expiredConfig, new PathPolicy(expiredConfig));
  assert.equal((await expired.searchFiles({ path: '.', pattern: '.txt' })).stop_reason, 'time_limit');
});

test('pre-cancelled operations do not read, traverse or mutate', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, 'old.txt'), 'old');
  const signal = AbortSignal.abort();
  await assert.rejects(f.files.readFile({ path: 'old.txt' }, signal), { code: 'CANCELLED' });
  await assert.rejects(f.files.searchFiles({ path: '.', pattern: 'old' }, signal), { code: 'CANCELLED' });
  await assert.rejects(f.files.listDirectory({ path: '.' }, signal), { code: 'CANCELLED' });
  await assert.rejects(f.files.writeFile({ path: 'new.txt', content: 'new' }, signal), { code: 'CANCELLED' });
  assert.deepEqual(await readdir(f.root), ['old.txt']);
});

test('file tools refuse Git internals and agent-host command settings but keep ordinary project files writable', async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.root, '.git', 'hooks'), { recursive: true });
  await writeFile(path.join(f.root, '.git', 'config'), '[core]\n');
  await writeFile(path.join(f.root, 'hook.txt'), 'echo fixture');
  // Each of these runs commands during ordinary git use or agent sessions, so a write grant would act as an exec grant.
  for (const target of ['.git/config', '.git/hooks/pre-commit', '.GIT/info/exclude', 'nested/.git', '.git./config', '.claude/settings.json',
    '.claude/settings.local.json', '.Claude/hooks/run.sh', '.codex/config.toml', '.mcp.json', 'nested/.mcp.json',
    '.vscode/mcp.json', '.cursor/mcp.json', '.Cursor/MCP.json', '.gemini/settings.json', 'apps/web/.vscode/mcp.json']) {
    await assert.rejects(f.files.writeFile({ path: target, content: 'fixture' }), { code: 'ACCESS_DENIED' }, target);
  }
  await assert.rejects(f.files.editBlock({ path: '.git/config', old_text: '[core]', new_text: '[core]\n\tfsmonitor = fixture', expected_hash: digest('[core]\n') }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.moveFile({ source: 'hook.txt', destination: '.git/hooks/post-checkout' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(f.files.createDirectory({ path: '.claude/hooks' }), { code: 'ACCESS_DENIED' });
  assert.equal(await readFile(path.join(f.root, '.git', 'config'), 'utf8'), '[core]\n');
  assert.deepEqual(await readdir(path.join(f.root, '.git', 'hooks')), []);
  for (const allowed of ['.gitignore', '.github/workflows/ci.yml', '.claude/agents/reviewer.md', 'scripts/build.sh', '.vscode/settings.json', '.gemini/GEMINI.md']) {
    await mkdir(path.dirname(path.join(f.root, allowed)), { recursive: true });
    assert.equal((await f.files.writeFile({ path: allowed, content: 'fixture' })).created, true, allowed);
  }
});

test('new files follow the process umask instead of private staging permissions', { skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const mask = process.umask();
  await f.files.writeFile({ path: 'created.txt', content: 'new' });
  assert.equal((await stat(path.join(f.root, 'created.txt'))).mode & 0o777, 0o666 & ~mask);
  assert.deepEqual(await readdir(f.root), ['created.txt'], 'no temporary link remains');
  assert.equal((await f.files.readFile({ path: 'created.txt' })).text, 'new');
});
