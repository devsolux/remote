import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { root, readJSON, fail, onPath } from './common.mjs';

// Report only: nothing is installed, started, contacted or executed; CLIs are located on PATH, never run.
const exists = async path => Boolean(await lstat(isAbsolute(path) ? path : resolve(root, path)).catch(() => undefined));
const version = async name => (await readJSON(name).catch(() => null))?.version ?? null;
const parse = text => text.replace(/^v/u, '').split('.').map(Number);
const compare = (a, b) => { for (let i = 0; i < 3; i++) { const delta = (a[i] ?? 0) - (b[i] ?? 0); if (delta) return Math.sign(delta); } return 0; };
/** Enough of the semver range grammar for package.json engines: `||` alternatives of space-separated comparators. */
const satisfies = (current, range) => range.split('||').some(part => part.trim().split(/\s+/u).every(term => {
  const [, operator, bound] = /^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2})$/u.exec(term) ?? [];
  if (!bound) return false;
  const order = compare(parse(current), parse(bound));
  return { '>=': order >= 0, '<=': order <= 0, '>': order > 0, '<': order < 0 }[operator] ?? order === 0;
}));

try {
  const pkg = await readJSON('package.json');
  // Mirrors resolveProfilePaths(): REMOTE_MCP_HOME, else the directory of REMOTE_MCP_CONFIG, else ~/.devsolux/remote.
  const config = process.env.REMOTE_MCP_CONFIG;
  const home = process.env.REMOTE_MCP_HOME ?? (config ? resolve(config, '..') : join(homedir(), '.devsolux', 'remote'));
  const configFile = config ?? join(home, 'config.json');
  const installDir = process.env.REMOTE_DB_DIR;
  const clis = {};
  for (const name of ['claude', 'codex', 'gh', 'git', 'cosign']) clis[name] = await onPath(name);
  console.log(JSON.stringify({
    status: 'REPORT_ONLY',
    runtime: { node: process.version, platform: process.platform, arch: process.arch, engines: pkg.engines.node, supported: satisfies(process.version, pkg.engines.node) },
    toolchain: { typescript: await version('node_modules/typescript/package.json'), esbuild: await version('node_modules/esbuild/package.json'), installed_from_lockfile: await exists('node_modules/.package-lock.json') },
    build: { bundle: await exists('plugin/dist/remote.mjs'), licenses: await exists('plugin/dist/THIRD_PARTY_LICENSES.txt'), tool_schemas: await exists('schemas/tools.json'), source_manifest: await exists('SOURCE-MANIFEST.json'), packages: await exists('.build/.remote-build') },
    sdk_probe: { locked: await exists('probe/package-lock.json'), installed: await version('probe/node_modules/@modelcontextprotocol/sdk/package.json') },
    profile: {
      home, home_source: process.env.REMOTE_MCP_HOME ? 'REMOTE_MCP_HOME' : config ? 'REMOTE_MCP_CONFIG' : 'default', config_present: await exists(configFile),
      credential_vault_present: await exists(join(home, 'credentials.vault.json')),
    },
    confined_install: { remote_db_dir: installDir ?? null, absolute: installDir ? isAbsolute(installDir) : null, present: installDir && isAbsolute(installDir) ? await exists(installDir) : null },
    clis,
    limitation: 'Nothing was installed, started or contacted, and no profile file was read. CLI entries are PATH lookups, not version checks or host acceptance. For runtime checks of the OS credential store, GitHub CLI login and SSH agent, run: node plugin/dist/remote.mjs doctor',
  }, null, 2));
} catch (error) { fail(error.message); }
