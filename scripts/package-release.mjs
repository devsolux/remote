import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { root, readJSON, sha256, collectFiles, zipFiles, RELEASE_ENTRIES } from './common.mjs';

const pkg = await readJSON('package.json');
// Refuse stale or incomplete distributions. Full tests run via npm run check.
for (const [script, ...args] of [['build.mjs', '--check'], ['validate-packaging.mjs'], ['validate-portable.mjs'], ['packages.mjs', '--check'], ['manifest.mjs', '--check']]) {
  execFileSync(process.execPath, [resolve(root, 'scripts', script), ...args], { stdio: 'inherit', cwd: root });
}
const files = await collectFiles(RELEASE_ENTRIES);
const archive = await zipFiles(files, 'remote');
const name = `remote-mcp-${pkg.version}.zip`;
await mkdir(resolve(root, 'artifacts'), { recursive: true });
await writeFile(resolve(root, 'artifacts', name), archive);
await writeFile(resolve(root, 'artifacts', `${name}.sha256`), `${sha256(archive)}  ${name}\n`);
console.log(`Created artifacts/${name}: ${files.length} files, ${archive.length} bytes.`);
