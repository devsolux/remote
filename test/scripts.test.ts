import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, lstat, readFile, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Tests compile to .test-build/test; the maintenance scripts live two directories above.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
interface Common {
  collectFiles(entries: readonly string[]): Promise<string[]>;
  jsonDocuments(text: string, options?: { lenient?: boolean }): Record<string, unknown>[];
  zipFiles(files: readonly string[], prefix: string): Promise<Buffer>;
  unzip(bytes: Buffer): Array<{ name: string; data: Buffer; mode: number }>;
}
const common = async () => await import(pathToFileURL(path.join(root, 'scripts', 'common.mjs')).href) as Common;
const script = (name: string, args: readonly string[]) => spawnSync(process.execPath, [path.join(root, 'scripts', name), ...args], { cwd: root, encoding: 'utf8', timeout: 60_000 });

async function scratch(t: TestContext): Promise<string> {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote-mcp-scripts-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}
/** The exact shape `remote-mcp push PROJECT` prints: one pretty JSON document per event. */
function preview(planId: string, entries: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): string {
  const kinds = (kind: string) => entries.filter(entry => entry.kind === kind).length;
  return `${JSON.stringify({
    event: 'plan', plan_id: planId, project: 'site', direction: 'push', expires_at: '2026-10-21T12:10:00.000Z',
    can_apply: kinds('conflict') === 0, change_count: kinds('change'), conflict_count: kinds('conflict'),
    overwrite_count: entries.filter(entry => entry.resolves_conflict === true).length, skipped_count: kinds('skipped'), transfer_bytes: 10,
    deletions_propagated: false, capabilities: { atomicBatch: true }, entries: { items: entries, total: entries.length, offset: 0 }, ...extra,
  }, null, 2)}\n`;
}
const change = (file: string, source: string, extra: Record<string, unknown> = {}) => ({
  path: file, action: 'create', bytes: 5, source_hash: source.repeat(64), target_hash: null, resolves_conflict: false, kind: 'change', ...extra,
});

test('release archives round-trip with fixed modes and refuse unsafe entry names', async () => {
  const { collectFiles, zipFiles, unzip } = await common();
  await assert.rejects(collectFiles(['README.md', 'readme.md']), /case-insensitive filesystems/);
  const archive = await zipFiles(['package.json', 'plugin/dist/remote.mjs'], 'remote-test');
  assert.deepEqual(await zipFiles(['package.json', 'plugin/dist/remote.mjs'], 'remote-test'), archive, 'archives are deterministic');
  const entries = unzip(archive);
  assert.deepEqual(entries.map(entry => entry.name), ['remote-test/package.json', 'remote-test/plugin/dist/remote.mjs']);
  assert.deepEqual(entries[0]?.data, await readFile(path.join(root, 'package.json')));
  assert.equal(entries[1]?.mode, 0o755); assert.equal(entries[0]?.mode, 0o644);
  assert.throws(() => unzip(Buffer.from('not a zip')), /end-of-central-directory/);
  const escaping = Buffer.from(await zipFiles(['package.json'], '..'));
  assert.throws(() => unzip(escaping), /Unsafe ZIP entry name/);
  // Header (30 bytes) and name come first; flip a byte of the first entry's compressed data.
  const dataStart = 30 + Buffer.byteLength('remote-test/package.json');
  const corrupt = Buffer.from(archive); corrupt[dataStart + 4] = (corrupt[dataStart + 4] ?? 0) ^ 0xff;
  assert.throws(() => unzip(corrupt));
});

test('clean removes generated directories and leaves installed packages, configuration and the committed runtime intact', async t => {
  const project = await scratch(t);
  const scripts = path.join(project, 'scripts');
  await mkdir(scripts);
  for (const name of ['archive.mjs', 'common.mjs', 'packages.mjs', 'manifest.mjs']) {
    await copyFile(path.join(root, 'scripts', name), path.join(scripts, name));
  }
  const generated = ['.build', '.test-build', 'build', 'dist', 'artifacts', 'coverage', '.cache', '.npm', '.npm-cache', 'node_modules/.cache', 'probe/node_modules/.cache'];
  for (const name of generated) {
    await mkdir(path.join(project, name), { recursive: true });
    await writeFile(path.join(project, name, 'generated'), 'output');
  }
  await writeFile(path.join(project, 'node_modules', 'installed'), 'dependency');
  await writeFile(path.join(project, '.env'), 'fixture');
  // The committed runtime in plugin/dist/ is not build output that clean may delete; a root dist/ is.
  await mkdir(path.join(project, 'plugin', 'dist'), { recursive: true });
  await writeFile(path.join(project, 'plugin', 'dist', 'remote.mjs'), 'committed runtime');

  const clean = () => spawnSync(process.execPath, [path.join(scripts, 'archive.mjs'), 'clean'], { encoding: 'utf8' });
  const unmarked = clean();
  assert.notEqual(unmarked.status, 0);
  assert.match(unmarked.stderr, /marker is missing/);
  await writeFile(path.join(project, '.build', '.remote-build'), 'fixture');

  if (process.platform !== 'win32') {
    const external = await scratch(t);
    const link = path.join(project, 'coverage');
    await rm(link, { recursive: true });
    await symlink(external, link, 'dir');
    const unsafe = clean();
    assert.notEqual(unsafe.status, 0);
    assert.match(unsafe.stderr, /not a real repository directory/);
    assert.equal(await readFile(path.join(project, '.build', 'generated'), 'utf8'), 'output');
    await unlink(link);
    await mkdir(link);
  }

  const result = clean();
  assert.equal(result.status, 0, result.stderr);
  for (const name of generated) await assert.rejects(lstat(path.join(project, name)), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(project, '.env'), 'utf8'), 'fixture');
  assert.equal(await readFile(path.join(project, 'node_modules', 'installed'), 'utf8'), 'dependency');
  assert.equal(await readFile(path.join(project, 'plugin', 'dist', 'remote.mjs'), 'utf8'), 'committed runtime');
  assert.equal(clean().stdout.trim(), 'Nothing to clean.');
});

test('CLI output parsing splits event documents and tolerates diagnostics only when asked', async () => {
  const { jsonDocuments } = await common();
  const text = `${JSON.stringify({ event: 'plan', note: 'braces } { and "quotes" stay text' }, null, 2)}\n${JSON.stringify({ event: 'applied' })}\n`;
  assert.deepEqual(jsonDocuments(text).map(document => document.event), ['plan', 'applied']);
  const withStderr = `${text}Remote MCP: IO_ERROR: fixture failure\n${JSON.stringify({ progress: { completed_paths: [] } })}\n`;
  assert.throws(() => jsonDocuments(withStderr), /outside a JSON document/);
  assert.equal(jsonDocuments(withStderr, { lenient: true }).length, 3);
  assert.throws(() => jsonDocuments('{"event":"plan"'), /truncated/);
});

test('run audit passes a clean preview and flags overwrites, partial pages and unreviewed applies', async t => {
  const base = await scratch(t);
  const id = '00000000-0000-4000-8000-000000000001';
  const clean = path.join(base, 'clean.json');
  await writeFile(clean, preview(id, [change('index.html', 'a'), { path: 'old.txt', status: 'local_deleted', kind: 'skipped' }]));
  const passed = script('run-audit.mjs', ['--proposal', clean, '--now', '2026-10-21T12:00:00Z']);
  assert.equal(passed.status, 0, passed.stderr);
  const report = JSON.parse(passed.stdout) as { status: string; findings: Array<{ code: string }> };
  assert.equal(report.status, 'NO_HIGH_FINDINGS');
  assert.deepEqual(report.findings.map(finding => finding.code), ['DELETIONS_NOT_PROPAGATED']);

  const risky = path.join(base, 'risky.json');
  await writeFile(risky, preview(id, [change('index.html', 'b', { action: 'update', target_hash: 'c'.repeat(64), resolves_conflict: true })], { skipped_count: 3 }));
  const flagged = script('run-audit.mjs', ['--proposal', risky, '--now', '2026-10-22T00:00:00Z']);
  assert.equal(flagged.status, 1);
  const codes = (JSON.parse(flagged.stdout) as { findings: Array<{ code: string }> }).findings.map(finding => finding.code);
  for (const code of ['INCOMPLETE_PREVIEW', 'OVERWRITES_TARGET_EDITS', 'PLAN_EXPIRED']) assert(codes.includes(code), code);

  const runs = path.join(base, 'runs');
  await mkdir(runs);
  const applied = JSON.stringify({ event: 'applied', project: 'site', direction: 'push', completed_paths: ['index.html', 'extra.js'], files_changed: 2, baseline_saved: true });
  await writeFile(path.join(runs, 'apply.json'), `${preview('00000000-0000-4000-8000-000000000002', [change('index.html', 'a'), change('extra.js', 'd')])}${applied}\n`);
  const partial = { progress: { completed_paths: ['index.html'], completed_paths_truncated: true, files_changed: 3, baseline_saved: false } };
  await writeFile(path.join(runs, 'partial.json'), `${preview(id, [change('index.html', 'a')])}${JSON.stringify(partial)}\n`);
  const drifted = script('run-audit.mjs', ['--proposal', clean, '--runs', runs, '--now', '2026-10-21T12:00:00Z']);
  assert.equal(drifted.status, 1);
  const audit = JSON.parse(drifted.stdout) as { runs: Array<{ file: string; files_changed: number }>; findings: Array<{ code: string; paths?: string[] }> };
  assert.equal(audit.runs.length, 2);
  assert.equal(audit.runs.find(run => run.file === 'partial.json')?.files_changed, 3);
  assert.deepEqual(audit.findings.find(finding => finding.code === 'APPLIED_PLAN_DIFFERS')?.paths, ['extra.js']);
  assert.notEqual(script('run-audit.mjs', ['--proposal', path.join(base, 'missing.json')]).status, 0);
});

test('generated host manifests match package.json', () => {
  const result = script('packages.mjs', ['--check']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /8 host package files and the lockfile root match package\.json/);
});
