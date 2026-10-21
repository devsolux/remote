import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { root, readJSON, sha256, fail, collectFiles, zipFiles, PLUGIN_ENTRIES, RELEASE_ENTRIES } from './common.mjs';
import { checkPackages } from './packages.mjs';
import { checkManifest } from './manifest.mjs';

const OUT = resolve(root, '.build');
const MARKER = '.remote-build';

/** .build/ belongs to this script only when it carries the marker; anything else there is never adopted or deleted. */
async function output(create) {
  const info = await lstat(OUT).catch(() => undefined);
  if (!info) {
    if (!create) return false;
    await mkdir(OUT);
    await writeFile(join(OUT, MARKER), 'Created by scripts/archive.mjs; make clean removes this directory.\n');
    return true;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Refusing to use .build: it is not a real directory.');
  if (!(await lstat(join(OUT, MARKER)).catch(() => undefined))?.isFile()) throw new Error(`Refusing to use .build: the ${MARKER} marker is missing, so it was not created by this script.`);
  return true;
}

async function archive(kind) {
  const { version } = await readJSON('package.json');
  // Refuse stale runtimes, manifests and source records; full tests run via make check.
  for (const [script, ...args] of [['build.mjs', '--check'], ['validate-packaging.mjs']]) {
    execFileSync(process.execPath, [resolve(root, 'scripts', script), ...args], { stdio: 'inherit', cwd: root });
  }
  await checkPackages();
  if (kind === 'source') await checkManifest();
  const files = await collectFiles(kind === 'plugin' ? PLUGIN_ENTRIES : RELEASE_ENTRIES);
  const prefix = `remote-${kind}-${version}`;
  const bytes = await zipFiles(files, prefix);
  const digest = sha256(bytes);
  await output(true);
  const file = join(OUT, `${prefix}.zip`);
  await writeFile(`${file}.tmp`, bytes);
  await rename(`${file}.tmp`, file);
  await writeFile(`${file}.sha256`, `${digest}  ${prefix}.zip\n`);
  console.log(`.build/${prefix}.zip: ${files.length} files, sha256 ${digest}. Local package only; nothing was signed, published or installed.`);
}

/** A directory is removed only while it holds nothing but TypeScript compiler output. */
async function compilerOutput(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) { if (!await compilerOutput(path)) return false; }
    else if (!item.isFile() || !/\.(?:js|js\.map|d\.ts|d\.ts\.map|json)$/u.test(item.name)) return false;
  }
  return true;
}

async function clean() {
  const removed = []; const kept = [];
  if (await output(false)) { await rm(OUT, { recursive: true }); removed.push('.build/'); }
  // .test-build/ is tsc output; dist/ holds the tracked standalone runtime that marketplace installs execute.
  for (const name of ['.test-build', 'dist']) {
    const directory = resolve(root, name); const info = await lstat(directory).catch(() => undefined);
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Refusing to remove ${name}/: it is not a real directory.`);
    if (await compilerOutput(directory)) { await rm(directory, { recursive: true }); removed.push(`${name}/`); }
    else kept.push(`${name}/`);
  }
  console.log(`${removed.length ? `Removed ${removed.join(' and ')}` : 'Nothing to clean'}${kept.length ? `; kept ${kept.join(' and ')} (not compiler-only output)` : ''}. node_modules, probe/ and REMOTE_DB_DIR are untouched.`);
}

const command = process.argv[2];
if (process.argv.length !== 3 || !['plugin', 'source', 'clean'].includes(command)) fail('Usage: node scripts/archive.mjs plugin|source|clean');
else await (command === 'clean' ? clean() : archive(command)).catch(error => fail(error.message));
