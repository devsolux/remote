import assert from 'node:assert/strict';
import { lstat, readFile, realpath, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// These are repository invariants, not a replacement for either host's validator.
// Run from any working directory; marketplace paths resolve from the repository.
const root = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

async function packageFile(path) {
  const file = resolve(root, path);
  assert((await lstat(file)).isFile(), `${path} must be a regular file`);
  assert.equal(await realpath(file), file, `${path} traverses a symbolic link`);
  return file;
}

async function readJson(path) {
  const source = await readFile(await packageFile(path), 'utf8');
  const data = JSON.parse(source);
  // The parser already checked JSON syntax. Scan complete string tokens and
  // object boundaries to catch keys that JSON.parse silently overwrites.
  const objects = [];
  for (const [token, quotedString, colon] of source.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/gsu)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const key = JSON.parse(quotedString);
      const keys = objects.at(-1);
      assert(!keys.has(key), `${path} has duplicate key ${JSON.stringify(key)}`);
      keys.add(key);
    }
  }
  return data;
}

function exactKeys(value, expected, label) {
  assert.deepEqual(Object.keys(value).sort(), [...expected].sort(), `Unexpected keys in ${label}`);
}

const unsupportedComponents = new Set([
  '.antigravity-plugin', '.app.json', '.codex-plugin', '.cursor-plugin', '.dsh', '.lsp.json', '.plugin',
  'agents', 'auth.json', 'channels', 'commands', 'hooks', 'hooks.json', 'lsp', 'monitors',
  'output-styles', 'rules', 'settings.json', 'skills',
]);
for (const item of await readdir(root)) {
  const name = item.toLowerCase();
  assert(!unsupportedComponents.has(name) && !name.startsWith('com.'), `Unexpected plugin component: ${item}`);
}

const [pkg, portable, claude, codexMarketplace, claudeMarketplace, codexMcp, claudeMcp] =
  await Promise.all([
    readJson('package.json'),
    readJson('plugin.json'),
    readJson('.claude-plugin/plugin.json'),
    readJson('.agents/plugins/marketplace.json'),
    readJson('.claude-plugin/marketplace.json'),
    readJson('mcp.json'),
    readJson('.mcp.json'),
  ]);

assert.equal(pkg.name, '@devsolux/remote');
assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i);
for (const manifest of [portable, claude]) {
  assert.equal(manifest.name, 'remote');
  assert.equal(manifest.version, pkg.version, 'Plugin and npm versions must agree');
  assert.equal(manifest.author.name, 'Devsolux');
  assert.equal(manifest.repository, 'https://github.com/devsolux/remote');
}
for (const field of ['name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords']) {
  assert.deepEqual(claude[field], portable[field], `${field} must agree across host manifests`);
}
assert.equal(portable.author.name, pkg.author);
assert.equal(portable.homepage, pkg.homepage);
assert.equal(portable.license, pkg.license);
assert.equal(portable.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
exactKeys(portable.extensions, ['com.openai'], 'portable extensions');
const openai = portable.extensions['com.openai'];
exactKeys(openai, ['interface'], 'OpenAI extension');
exactKeys(openai.interface, ['displayName', 'shortDescription', 'developerName', 'category', 'capabilities', 'websiteURL'], 'OpenAI interface');
assert.equal(openai.interface.displayName, 'Remote MCP');
assert.equal(openai.interface.developerName, pkg.author);
assert.equal(openai.interface.category, 'Productivity');
assert.equal(openai.interface.websiteURL, pkg.homepage);
assert.deepEqual(openai.interface.capabilities, ['Read', 'Write']);
assert.equal(typeof openai.interface.shortDescription, 'string');
assert(openai.interface.shortDescription.trim(), 'OpenAI short description is required');
exactKeys(claude, ['name', 'displayName', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords'], 'Claude manifest');
assert.equal(claude.displayName, 'Remote MCP');
assert.equal(claudeMarketplace.version, pkg.version);
assert.equal(claudeMarketplace.owner.name, 'Devsolux');
exactKeys(claudeMarketplace, ['name', 'version', 'description', 'owner', 'plugins'], 'Claude marketplace');
exactKeys(codexMarketplace, ['name', 'interface', 'plugins'], 'Codex marketplace');

for (const marketplace of [codexMarketplace, claudeMarketplace]) {
  assert.equal(marketplace.name, 'devsolux-remote');
  assert.equal(marketplace.plugins.length, 1);
  const entry = marketplace.plugins[0];
  assert.equal(entry.name, portable.name);
  const source = typeof entry.source === 'string' ? entry.source : entry.source.path;
  assert.equal(source, './', 'The marketplace must install the complete plugin root');
  assert.equal(resolve(root, source), root);
  assert.equal(entry.category, 'Productivity');
}
exactKeys(claudeMarketplace.plugins[0], ['name', 'source', 'description', 'category'], 'Claude marketplace entry');
assert.equal(claudeMarketplace.plugins[0].source, './');
exactKeys(codexMarketplace.plugins[0], ['name', 'source', 'policy', 'category'], 'Codex marketplace entry');
assert.deepEqual(codexMarketplace.plugins[0].source, { source: 'local', path: './' });
assert.deepEqual(codexMarketplace.plugins[0].policy, {
  installation: 'AVAILABLE',
  authentication: 'ON_INSTALL',
});

assert.equal(codexMcp.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
exactKeys(codexMcp, ['$schema', 'mcpServers'], 'portable MCP configuration');
exactKeys(claudeMcp, ['mcpServers'], 'Claude MCP configuration');
for (const [config, placeholder] of [
  [codexMcp, '${PLUGIN_ROOT}'],
  [claudeMcp, '${CLAUDE_PLUGIN_ROOT}'],
]) {
  assert.deepEqual(Object.keys(config.mcpServers), ['remote']);
  assert.deepEqual(config.mcpServers.remote, {
    type: 'stdio',
    command: 'node',
    args: [`${placeholder}/dist/remote.mjs`],
  }, 'Both hosts must launch the same bundled server directly');
}

const bundle = await packageFile('dist/remote.mjs');
const syntax = spawnSync(process.execPath, ['--check', bundle], { encoding: 'utf8' });
assert.equal(syntax.status, 0, syntax.stderr || 'Bundled server failed the Node.js syntax check');

console.log(`Remote MCP ${pkg.version}: both marketplace entries and host launch configurations are consistent.`);
