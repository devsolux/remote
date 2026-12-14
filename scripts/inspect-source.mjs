import { lstat, readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fail, sha256, unzip } from './common.mjs';

const REQUIRED = ['package.json', 'plugin/plugin.json', 'plugin/mcp.json', 'plugin/.mcp.json', 'plugin/.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json', 'plugin/dist/remote.mjs', 'plugin/dist/THIRD_PARTY_LICENSES.txt',
  'plugin/LICENSE', 'plugin/NOTICE', 'LICENSE', 'NOTICE'];

/** Unpacks a single-root release archive and checks the files every installation needs. */
export function releaseContents(bytes) {
  const entries = unzip(bytes);
  const roots = new Set(entries.map(entry => entry.name.split('/')[0]));
  if (roots.size !== 1 || entries.some(entry => !entry.name.includes('/'))) throw new Error('A release archive must contain exactly one top-level directory.');
  const [prefix] = roots;
  const files = new Map(entries.map(entry => [entry.name.slice(prefix.length + 1), entry]));
  const problems = REQUIRED.filter(name => !files.has(name)).map(name => `missing ${name}`);
  const json = name => { try { return JSON.parse(files.get(name)?.data.toString('utf8') ?? 'null'); } catch { problems.push(`${name} is not valid JSON`); return null; } };
  const pkg = json('package.json');
  if (pkg?.name !== '@devsolux/remote' || typeof pkg?.version !== 'string') problems.push('package.json is not the Remote MCP package');
  for (const name of ['plugin/plugin.json', 'plugin/.claude-plugin/plugin.json', '.claude-plugin/marketplace.json']) if (files.has(name) && json(name)?.version !== pkg?.version) problems.push(`${name} version differs from package.json`);
  if (files.has('plugin/dist/remote.mjs') && !(files.get('plugin/dist/remote.mjs').mode & 0o111)) problems.push('plugin/dist/remote.mjs is not executable');
  let sourceManifest = 'absent (plugin package)';
  if (files.has('SOURCE-MANIFEST.json')) {
    const manifest = json('SOURCE-MANIFEST.json');
    const recorded = manifest?.files ?? {};
    const mismatched = Object.entries(recorded).filter(([name, digest]) => !files.has(name) || sha256(files.get(name).data) !== digest).map(([name]) => name);
    const unrecorded = [...files.keys()].filter(name => name !== 'SOURCE-MANIFEST.json' && !Object.hasOwn(recorded, name));
    if (manifest?.version !== pkg?.version) problems.push('SOURCE-MANIFEST.json version differs from package.json');
    if (mismatched.length) problems.push(`SOURCE-MANIFEST.json mismatch: ${mismatched.slice(0, 10).join(', ')}`);
    if (unrecorded.length) problems.push(`files missing from SOURCE-MANIFEST.json: ${unrecorded.slice(0, 10).join(', ')}`);
    sourceManifest = `${Object.keys(recorded).length} recorded files checked`;
  }
  const kind = /^remote-(plugin|source)-/u.exec(prefix)?.[1] ?? (prefix === 'remote' ? 'source' : 'unknown');
  return { prefix, kind, files, version: pkg?.version ?? null, problems, sourceManifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { db: { type: 'string' } }, strict: true });
    if (!values.db) throw new Error('Usage: npm run source:inspect -- --db /path/remote-plugin-<version>.zip. Offline; it approves, installs and rewrites nothing.');
    const file = resolve(values.db);
    if (!(await lstat(file).catch(() => undefined))?.isFile()) throw new Error(`No release archive at ${values.db}; run make dist first or pass SKILLS_DB=/path/file.zip.`);
    const bytes = await readFile(file); const digest = sha256(bytes);
    const pin = (await readFile(`${file}.sha256`, 'utf8').catch(() => null))?.split(/\s+/u)[0] ?? null;
    const release = releaseContents(bytes);
    if (pin !== null && pin !== digest) release.problems.unshift('the .sha256 sidecar does not match the archive bytes');
    const report = {
      status: release.problems.length ? 'REJECTED' : 'CANDIDATE_REQUIRES_HUMAN_REVIEW',
      proposed_pin: { file: basename(file), sha256: digest, version: release.version, kind: release.kind, entries: release.files.size },
      checks: { sha256_sidecar: pin === null ? 'absent' : pin === digest ? 'matches' : 'MISMATCH', zip_integrity: 'CRC-32 and sizes verified for every entry',
        source_manifest: release.sourceManifest, sigstore_bundle: Boolean(await lstat(`${file}.sigstore.json`).catch(() => undefined)) },
      problems: release.problems,
      required_next_step: 'Review the archive contents independently; if approved, keep its .sha256 pin beside it and install with make setup-confined SKILLS_DB=<file> REMOTE_DB_DIR=/absolute/dir.',
    };
    console.log(JSON.stringify(report, null, 2));
    if (release.problems.length) process.exitCode = 1;
  } catch (error) { fail(error.message); }
}
