import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// These are repository invariants, not a replacement for either host's validator.
// Run from any working directory; marketplace paths resolve from the repository.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (path) => JSON.parse(await readFile(resolve(root, path), 'utf8'));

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
assert.equal(portable.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
assert.equal(portable.extensions['com.openai'].interface.displayName, 'Remote MCP');
assert.equal(portable.extensions['com.openai'].requires_local_executor, true);
assert.equal(claude.displayName, 'Remote MCP');
assert.equal(claudeMarketplace.version, pkg.version);
assert.equal(claudeMarketplace.owner.name, 'Devsolux');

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
assert.equal(codexMarketplace.plugins[0].source.source, 'local');
assert.deepEqual(codexMarketplace.plugins[0].policy, {
  installation: 'AVAILABLE',
  authentication: 'ON_INSTALL',
});

assert.equal(codexMcp.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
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

const bundle = resolve(root, 'dist/remote.mjs');
assert((await stat(bundle)).isFile(), 'Build and include dist/remote.mjs before distributing');
const syntax = spawnSync(process.execPath, ['--check', bundle], { encoding: 'utf8' });
assert.equal(syntax.status, 0, syntax.stderr || 'Bundled server failed the Node.js syntax check');

console.log(`Remote MCP ${pkg.version}: both marketplace entries and host launch configurations are consistent.`);
