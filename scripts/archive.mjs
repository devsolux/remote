import { execFileSync } from 'node:child_process';
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { root, readJSON, sha256, fail, collectFiles, zipFiles, PLUGIN_ENTRIES, RELEASE_ENTRIES } from './common.mjs';
import { checkPackages } from './packages.mjs';
import { checkManifest } from './manifest.mjs';

const OUT = resolve(root, '.build');
const MARKER = '.remote-build';
// plugin/dist/ is committed (the repository installs directly from GitHub) and is never cleaned; a root dist/
// is stale output from before the plugin moved into plugin/.
const CLEAN_DIRECTORIES = [
  '.test-build', 'build', 'dist', 'artifacts', 'coverage', '.cache', '.npm', '.npm-cache',
  'node_modules/.cache', 'probe/node_modules/.cache',
];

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
  for (const [script, ...args] of [['build.mjs', '--check'], ['validate-packaging.mjs'], ['validate-portable.mjs']]) {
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

async function clean() {
  const project = await realpath(root);
  const directories = await output(false) ? ['.build'] : [];
  for (const name of CLEAN_DIRECTORIES) {
    const directory = resolve(project, name);
    const info = await lstat(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) continue;
    if (!info.isDirectory() || await realpath(directory) !== directory) {
      throw new Error(`Refusing to remove ${name}/: it is not a real repository directory.`);
    }
    directories.push(name);
  }
  for (const name of directories) await rm(resolve(project, name), { recursive: true, force: true });
  console.log(directories.length ? `Removed ${directories.map(name => `${name}/`).join(', ')}.` : 'Nothing to clean.');
}

const command = process.argv[2];
if (process.argv.length !== 3 || !['plugin', 'source', 'clean'].includes(command)) fail('Usage: node scripts/archive.mjs plugin|source|clean');
else await (command === 'clean' ? clean() : archive(command)).catch(error => fail(error.message));
