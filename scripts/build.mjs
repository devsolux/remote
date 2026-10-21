import { build } from 'esbuild';
import { readFile, mkdir, writeFile, readdir, chmod } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';
import assert from 'node:assert/strict';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

// ssh2 works without either accelerator. Explicit throwing stubs exercise its
// existing fallback paths and keep optional platform binaries out of releases.
// Match only the two upstream probes, so unrelated missing imports still fail.
const pureJavaScriptSsh = {
  name: 'ssh2-without-optional-native-acceleration',
  setup(builder) {
    builder.onResolve({ filter: /^(?:cpu-features|\.\/crypto\/build\/Release\/sshcrypto\.node)$/ }, args => {
      const importer = args.importer.replaceAll('\\', '/');
      if ((args.path === 'cpu-features' && importer.endsWith('/node_modules/ssh2/lib/protocol/constants.js'))
        || (args.path === './crypto/build/Release/sshcrypto.node' && importer.endsWith('/node_modules/ssh2/lib/protocol/crypto.js'))) {
        return { path: args.path, namespace: 'ssh2-optional-native' };
      }
    });
    builder.onLoad({ filter: /.*/, namespace: 'ssh2-optional-native' }, () => ({
      contents: 'throw new Error("Optional SSH native acceleration is not included in this standalone build.");',
      loader: 'js',
    }));
  },
};

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/index.ts'],
  outfile: 'dist/remote.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22.12',
  format: 'esm',
  write: false,
  metafile: true,
  legalComments: 'eof',
  minify: true,
  plugins: [pureJavaScriptSsh],
  banner: {
    // ssh2's JavaScript Poly1305 implementation embeds its WASM as a data URL.
    // Its CommonJS loader still reads these globals; no asset is read from disk.
    js: '#!/usr/bin/env node\n'
      + 'import { createRequire as __createRequire } from "node:module";\n'
      + 'import { fileURLToPath as __fileURLToPath } from "node:url";\n'
      + 'import { dirname as __pathDirname } from "node:path";\n'
      + 'const require = __createRequire(import.meta.url);\n'
      + 'const __filename = __fileURLToPath(import.meta.url);\n'
      + 'const __dirname = __pathDirname(__filename);',
  },
});

// A release must never depend on an installed npm package or a native sidecar.
// Check the linker output, rather than assuming that bundle: true guarantees it.
assert.equal(result.outputFiles.length, 1, 'The runtime must be a single-file bundle');
for (const output of Object.values(result.metafile.outputs)) {
  for (const dependency of output.imports) {
    assert(!dependency.external || isBuiltin(dependency.path), `Unexpected runtime dependency: ${dependency.path}`);
  }
}

// Use the innermost node_modules package for each contributing input. A scoped
// package can contain another version of a dependency in its own node_modules.
const packages = new Set();
for (const output of Object.values(result.metafile.outputs)) {
  for (const [input, contribution] of Object.entries(output.inputs)) {
    if (contribution.bytesInOutput === 0) continue;
    const normalized = input.replaceAll('\\', '/');
    const matches = [...normalized.matchAll(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+/g)];
    const innermost = matches.at(-1);
    if (innermost) packages.add(normalized.slice(0, innermost.index + innermost[0].length));
  }
}
const notices = ['Remote MCP bundled third-party licenses\nGenerated from the locked dependency tree.\n'];
// These exact published AWS packages omit their repository's LICENSE file.
// @aws-sdk/core distributes that same shared license, including attribution:
// https://github.com/aws/aws-sdk-js-v3/blob/main/LICENSE
// Keep this allowlist versioned so a dependency update requires another review.
const sharedAwsLicense = new Set([
  '@aws-sdk/credential-provider-http@3.972.77',
  '@aws-sdk/credential-provider-login@3.972.82',
  '@aws-sdk/nested-clients@3.997.49',
]);
for (const location of [...packages].sort()) {
  const directory = resolve(root, location);
  const pkg = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /^(?:licen[cs]e|copying|notice)(?:[._-]|$)/i.test(entry.name))
    .map(entry => entry.name).sort();
  const usesSharedLicense = files.length === 0 && sharedAwsLicense.has(`${pkg.name}@${pkg.version}`)
    && pkg.license === 'Apache-2.0' && pkg.repository?.url === 'https://github.com/aws/aws-sdk-js-v3.git';
  assert(files.length > 0 || usesSharedLicense, `Missing license text for bundled package ${location}`);
  const licenseType = license => typeof license === 'string' ? license : license?.type;
  const license = licenseType(pkg.license) ?? pkg.licenses?.map(licenseType).filter(Boolean).join(', ') ?? 'see below';
  notices.push(`\n${'='.repeat(72)}\n${pkg.name}@${pkg.version} (${license})\nSource: ${location}\n${'='.repeat(72)}\n`);
  for (const file of files) notices.push(`--- ${file} ---\n${await readFile(resolve(directory, file), 'utf8')}`);
  if (usesSharedLicense) {
    notices.push('--- Shared AWS SDK repository LICENSE, distributed by @aws-sdk/core ---\n'
      + 'Upstream: https://github.com/aws/aws-sdk-js-v3/blob/main/LICENSE\n'
      + await readFile(resolve(root, 'node_modules/@aws-sdk/core/LICENSE'), 'utf8'));
  }
}
const outputs = [
  ['dist/remote.mjs', result.outputFiles[0].contents],
  ['dist/THIRD_PARTY_LICENSES.txt', Buffer.from(notices.join('\n'))],
];
for (const [file, bytes] of outputs) {
  const absolute = resolve(root, file);
  if (check) assert((await readFile(absolute)).equals(Buffer.from(bytes)), `${file} is stale; run npm run build`);
  else {
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, bytes);
  }
}
if (!check) await chmod(resolve(root, 'dist/remote.mjs'), 0o755);
console.log(check ? 'Tracked runtime bundle and licenses match the source.'
  : `Built standalone dist/remote.mjs (${result.outputFiles[0].contents.length} bytes) and ${packages.size} bundled dependency licenses.`);
