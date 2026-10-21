import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, readJSON, sha256, fail, collectFiles, RELEASE_ENTRIES } from './common.mjs';

export const MANIFEST = 'SOURCE-MANIFEST.json';
/** Every source release file except the manifest itself; no Git checkout is required. */
export const sourceFiles = () => collectFiles(RELEASE_ENTRIES.filter(entry => entry !== MANIFEST));

export async function checkManifest(write = false) {
  const pkg = await readJSON('package.json');
  const files = {};
  for (const name of await sourceFiles()) files[name] = sha256(await readFile(resolve(root, name)));
  const expected = `${JSON.stringify({ name: pkg.name, version: pkg.version, algorithm: 'sha256', files }, null, 2)}\n`;
  if (write) {
    await writeFile(resolve(root, MANIFEST), expected);
    console.log(`${MANIFEST}: ${Object.keys(files).length} files recorded.`);
    return;
  }
  const current = await readFile(resolve(root, MANIFEST), 'utf8').catch(() => null);
  if (current === null) throw new Error(`${MANIFEST} is missing; run npm run manifest:write (or make build) after reviewing the tree.`);
  if (current !== expected) {
    let recorded = {};
    try { recorded = JSON.parse(current).files ?? {}; } catch { /* reported as drift below */ }
    const drift = [...Object.keys(files).filter(name => recorded[name] !== files[name]), ...Object.keys(recorded).filter(name => !(name in files))];
    throw new Error(`${MANIFEST} is stale for: ${drift.length ? `${drift.slice(0, 10).join(', ')}${drift.length > 10 ? ', ...' : ''}` : 'its name, version or format'}; run npm run manifest:write (or make build) after reviewing the changes.`);
  }
  console.log(`${MANIFEST}: ${Object.keys(files).length} files match their recorded SHA-256.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3 || !['--write', '--check'].includes(process.argv[2])) fail('Usage: node scripts/manifest.mjs --write|--check');
  else await checkManifest(process.argv[2] === '--write').catch(error => fail(error.message));
}
