import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, readJSON, fail, PLUGIN_DIR } from './common.mjs';

// package.json is the version and identity authority (docs/releasing.md); host manifests are generated from it.
const PLUGIN = 'remote';
const MARKETPLACE = 'devsolux-remote';
const DESCRIPTION = 'Remote MCP: named projects, guarded push/pull over FTP, SFTP, S3 and GitHub, plus local file and process tools.';
const KEYWORDS = ['mcp', 'filesystem', 'sftp', 'ftp', 's3', 'github', 'sync', 'developer-tools'];

/** JSON with two-space objects and one-line scalar arrays, matching the hand-reviewed manifests. */
function format(value, indent = '') {
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.every(item => item === null || typeof item !== 'object')) return `[${value.map(item => JSON.stringify(item)).join(', ')}]`;
    return `[\n${value.map(item => inner + format(item, inner)).join(',\n')}\n${indent}]`;
  }
  if (value && typeof value === 'object') {
    const fields = Object.entries(value);
    if (fields.length === 0) return '{}';
    return `{\n${fields.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${format(item, inner)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(value);
}

export async function packageFiles() {
  const pkg = await readJSON('package.json');
  if (pkg.name !== '@devsolux/remote' || typeof pkg.author !== 'string' || !/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/iu.test(pkg.version)) throw new Error('package.json identity drift.');
  const homepage = new URL(pkg.homepage);
  if (homepage.protocol !== 'https:' || homepage.search || homepage.hash) throw new Error('package.json homepage must be a plain HTTPS URL.');
  const author = { name: pkg.author, url: new URL('.', homepage).href.replace(/\/$/u, '') };
  const identity = { homepage: pkg.homepage, repository: pkg.homepage, license: pkg.license, keywords: KEYWORDS };
  const launch = placeholder => ({ type: 'stdio', command: 'node', args: [`${placeholder}/dist/remote.mjs`] });
  const source = `./${PLUGIN_DIR}`;
  const result = {
    [`${PLUGIN_DIR}/plugin.json`]: {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: PLUGIN, version: pkg.version, description: DESCRIPTION, author, ...identity,
      extensions: { 'com.openai': { interface: {
        displayName: 'Remote MCP', shortDescription: 'Project sync over FTP, SFTP, S3 and GitHub', developerName: pkg.author,
        category: 'Productivity', capabilities: ['Read', 'Write'], websiteURL: pkg.homepage,
      } } },
    },
    [`${PLUGIN_DIR}/.claude-plugin/plugin.json`]: { name: PLUGIN, displayName: 'Remote MCP', version: pkg.version, description: DESCRIPTION, author, ...identity },
    '.claude-plugin/marketplace.json': {
      name: MARKETPLACE, version: pkg.version, description: 'Remote MCP for Claude Code: named projects and guarded remote filesystem sync.', owner: author,
      plugins: [{ name: PLUGIN, source, description: DESCRIPTION, category: 'Productivity' }],
    },
    '.agents/plugins/marketplace.json': {
      name: MARKETPLACE, interface: { displayName: `Remote MCP by ${pkg.author}` },
      plugins: [{ name: PLUGIN, source: { source: 'local', path: source }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }],
    },
    [`${PLUGIN_DIR}/mcp.json`]: { $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', mcpServers: { [PLUGIN]: launch('${PLUGIN_ROOT}') } },
    [`${PLUGIN_DIR}/.mcp.json`]: { mcpServers: { [PLUGIN]: launch('${CLAUDE_PLUGIN_ROOT}') } },
  };
  const files = Object.fromEntries(Object.entries(result).map(([path, value]) => [path, `${format(value)}\n`]));
  // Hosts copy only the plugin directory, so it carries exact copies of the license and notice.
  for (const name of ['LICENSE', 'NOTICE']) files[`${PLUGIN_DIR}/${name}`] = await readFile(resolve(root, name), 'utf8');
  return files;
}

/** The lockfile root mirrors package.json; npm writes it as two-space JSON, so a rewrite changes only these fields. */
async function lockfile(write) {
  const pkg = await readJSON('package.json'); const lock = await readJSON('package-lock.json');
  if (lock.name === pkg.name && lock.version === pkg.version && lock.packages?.['']?.version === pkg.version) return false;
  if (!write) throw new Error('package-lock.json root name or version differs from package.json; run npm run packages:generate.');
  lock.name = pkg.name; lock.version = pkg.version; lock.packages[''] = { ...lock.packages[''], name: pkg.name, version: pkg.version };
  await writeFile(resolve(root, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  return true;
}

export async function checkPackages(write = false) {
  const files = await packageFiles();
  const changed = [];
  for (const [path, text] of Object.entries(files)) {
    const current = await readFile(resolve(root, path), 'utf8').catch(() => null);
    if (current === text) continue;
    if (!write) throw new Error(`Generated package drift: ${path}; review package.json then run npm run packages:generate.`);
    await mkdir(dirname(resolve(root, path)), { recursive: true });
    await writeFile(resolve(root, path), text); changed.push(path);
  }
  if (await lockfile(write)) changed.push('package-lock.json');
  console.log(write
    ? `${Object.keys(files).length} host package files generated from package.json (${changed.length ? `updated: ${changed.join(', ')}` : 'already current'}).`
    : `${Object.keys(files).length} host package files and the lockfile root match package.json. Native host validation is separate.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3 || !['--write', '--check'].includes(process.argv[2])) fail('Usage: node scripts/packages.mjs --write|--check');
  else await checkPackages(process.argv[2] === '--write').catch(error => fail(error.message));
}
