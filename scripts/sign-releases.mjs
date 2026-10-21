import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { root, run, sha256, fail } from './common.mjs';

const OUT = resolve(root, '.build');
try {
  if (!(await lstat(join(OUT, '.remote-build')).catch(() => undefined))?.isFile()) throw new Error('No packages to sign: run make package source (or make release) first.');
  const archives = (await readdir(OUT)).filter(name => name.endsWith('.zip')).sort();
  if (!archives.length) throw new Error('No packages to sign in .build/: run make package source (or make release) first.');
  const files = {};
  for (const name of archives) {
    const digest = sha256(await readFile(join(OUT, name)));
    const recorded = (await readFile(join(OUT, `${name}.sha256`), 'utf8').catch(() => '')).split(/\s+/u)[0];
    if (recorded !== digest) throw new Error(`Checksum mismatch for ${name}; rebuild the packages before signing.`);
    // Keyless signing writes the signer's OIDC identity to the public Rekor log; cosign asks first unless COSIGN_YES is set.
    run('cosign', ['sign-blob', '--bundle', join(OUT, `${name}.sigstore.json`), join(OUT, name)]);
    files[name] = { sha256: digest, bundle: `${name}.sigstore.json` };
  }
  await writeFile(join(OUT, 'signatures.json'), `${JSON.stringify({ signer: 'cosign keyless (Sigstore)', files }, null, 2)}\n`);
  console.log(JSON.stringify({ status: 'SIGNED', files: archives.length, record: '.build/signatures.json',
    verify: 'cosign verify-blob --bundle <file>.sigstore.json --certificate-identity <signer> --certificate-oidc-issuer <issuer> <file>',
    limitation: 'A signature binds an identity to these bytes. It is not release approval, publication or deployment.' }, null, 2));
} catch (error) { fail(error.message); }
