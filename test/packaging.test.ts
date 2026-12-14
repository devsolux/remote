import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';

// Tests compile to .test-build/test; the release lives two directories above.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The release package mirrors the repository: marketplaces at the root, the installable plugin in plugin/.
const packageFiles = [
  'package.json', 'LICENSE', 'NOTICE', '.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json',
  'scripts/validate-packaging.mjs', 'plugin/plugin.json', 'plugin/mcp.json', 'plugin/.mcp.json',
  'plugin/.claude-plugin/plugin.json', 'plugin/LICENSE', 'plugin/NOTICE', 'plugin/dist/remote.mjs',
  'plugin/dist/THIRD_PARTY_LICENSES.txt',
];

async function isolatedPackage(t: TestContext): Promise<string> {
  // A sibling avoids accidentally resolving dependencies from the source repo.
  const destination = await mkdtemp(join(dirname(root), '.remote-mcp-package with spaces-'));
  t.after(() => rm(destination, { recursive: true, force: true }));
  for (const file of packageFiles) {
    const target = join(destination, file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(root, file), target);
  }
  return destination;
}

function execute(cwd: string, args: string[], settings: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: '' };
  for (const key of Object.keys(env)) if (key.startsWith('REMOTE_MCP_')) delete env[key];
  Object.assign(env, settings);
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    env,
  });
  assert.equal(result.error, undefined, result.error?.message);
  return result;
}

test('both host manifests launch a relocated package without node_modules', async (t) => {
  const destination = await isolatedPackage(t);
  await assert.rejects(stat(join(destination, 'node_modules')), { code: 'ENOENT' });
  const pkg = JSON.parse(await readFile(join(destination, 'package.json'), 'utf8')) as { version: string };

  const pluginRoot = join(destination, 'plugin');
  for (const [file, placeholder] of [
    ['plugin/mcp.json', '${PLUGIN_ROOT}'],
    ['plugin/.mcp.json', '${CLAUDE_PLUGIN_ROOT}'],
  ] as const) {
    const definition = JSON.parse(await readFile(join(destination, file), 'utf8')) as {
      mcpServers: { remote: { command: string; args: string[] } };
    };
    assert.equal(definition.mcpServers.remote.command, 'node');
    const args = definition.mcpServers.remote.args.map((arg) => arg.replace(placeholder, pluginRoot));
    const result = execute(destination, [...args, '--version']);
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
    assert(result.stdout.includes(pkg.version), `${file} reports the release version`);
    assert.equal(result.stderr, '', `${file} has no startup errors`);
  }

  const help = execute(destination, [join(destination, 'plugin/dist/remote.mjs'), '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Remote MCP/);
  assert.match(help.stdout, /--config/);

  // This executes configuration loading after all provider imports, including
  // ssh2's asynchronous embedded-WASM initialization, without contacting a host.
  // An absent default profile grants no access and needs no fixture writes in
  // the user's actual profile or a directory with platform-specific private ACLs.
  const absentProfile = join(parse(destination).root, `remote-mcp-absent-${randomUUID()}`);
  await assert.rejects(stat(absentProfile), { code: 'ENOENT' });
  const checked = execute(destination, [join(destination, 'plugin/dist/remote.mjs'), '--check-config'], {
    REMOTE_MCP_HOME: absentProfile,
  });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stderr, '', 'Bundled providers initialize without native or npm dependencies');
  const config = JSON.parse(checked.stdout) as Record<string, unknown>;
  assert.equal(config.name, 'Remote MCP');
  assert.equal(config.version, pkg.version);
  assert.equal(config.file_writes_allowed, false);
  assert.equal(config.execution_allowed, false);
  assert.deepEqual(config.roots, []);

  const licenses = await readFile(join(destination, 'plugin/dist/THIRD_PARTY_LICENSES.txt'), 'utf8');
  for (const dependency of ['@aws-sdk/client-s3', '@modelcontextprotocol/sdk', 'basic-ftp', 'ssh2', 'bcrypt-pbkdf', 'tweetnacl']) {
    assert(licenses.includes(`\n${dependency}@`), `The standalone release includes the ${dependency} license`);
  }

  const validation = execute(destination, ['scripts/validate-packaging.mjs']);
  assert.equal(validation.status, 0, validation.stderr);
  assert.match(validation.stdout, /both marketplace entries/);
});

test('packaging validation rejects version drift and a missing release bundle', async (t) => {
  const destination = await isolatedPackage(t);
  const manifestPath = join(destination, 'plugin/plugin.json');
  const original = await readFile(manifestPath, 'utf8');
  const changed = JSON.parse(original) as { version: string };
  changed.version = '0.0.0-invalid';
  await writeFile(manifestPath, JSON.stringify(changed));

  const drift = execute(destination, ['scripts/validate-packaging.mjs']);
  assert.notEqual(drift.status, 0);
  assert.match(drift.stderr, /Plugin and npm versions must agree/);
  await writeFile(manifestPath, original);

  await rm(join(destination, 'plugin/dist/remote.mjs'));
  const missing = execute(destination, ['scripts/validate-packaging.mjs']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /plugin\/dist must hold exactly remote\.mjs/);
});

test('packaging validation rejects ambiguous manifests and changes to host discovery', async (t) => {
  const destination = await isolatedPackage(t);
  const mutations = [
    ['plugin/plugin.json', (source: string) => source.replace('{', '{ "na\\u006de": "other",'), /duplicate key "name"/],
    ['plugin/plugin.json', (source: string) => source.replace('"interface": {', '"requires_local_executor": true, "interface": {'), /Unexpected keys in OpenAI extension/],
    ['.claude-plugin/marketplace.json', (source: string) => source.replace('"category":', '"mcpServers": {}, "category":'), /Unexpected keys in Claude marketplace entry/],
    ['.agents/plugins/marketplace.json', (source: string) => source.replace('"AVAILABLE"', '"INSTALLED_BY_DEFAULT"'), /INSTALLED_BY_DEFAULT/],
    ['.agents/plugins/marketplace.json', (source: string) => source.replace('"./plugin"', '"./"'), /must install the plugin directory/],
    ['.claude-plugin/marketplace.json', (source: string) => source.replace('"./plugin"', '"./"'), /must install the plugin directory/],
  ] as const;
  for (const [file, mutate, expected] of mutations) {
    const target = join(destination, file);
    const original = await readFile(target, 'utf8');
    await writeFile(target, mutate(original));
    const result = execute(destination, ['scripts/validate-packaging.mjs']);
    assert.notEqual(result.status, 0, file);
    assert.match(result.stderr, expected);
    await writeFile(target, original);
  }

  await mkdir(join(destination, 'plugin', '.antigravity-plugin'));
  const shadowed = execute(destination, ['scripts/validate-packaging.mjs']);
  assert.notEqual(shadowed.status, 0);
  assert.match(shadowed.stderr, /Unexpected plugin component: \.antigravity-plugin/);
});

test('the plugin directory never holds npm manifests, lockfiles or stray files, and the root holds no plugin', async (t) => {
  const destination = await isolatedPackage(t);
  assert.equal(execute(destination, ['scripts/validate-packaging.mjs']).status, 0);
  // Claude Code installs npm packages into every copy of a plugin whose root has a package.json and a lockfile.
  for (const [file, expected] of [
    ['plugin/package.json', /plugin\/package\.json must not exist: hosts would install npm packages/],
    ['plugin/package-lock.json', /plugin\/package-lock\.json must not exist/],
    ['plugin/bun.lock', /plugin\/bun\.lock must not exist/],
    ['plugin/README.md', /must hold only the host manifests, the bundled runtime and its notices/],
    ['plugin/dist/extra.js', /plugin\/dist must hold exactly remote\.mjs/],
    ['plugin.json', /plugin\.json belongs in plugin\/, not the marketplace root/],
    ['.mcp.json', /\.mcp\.json belongs in plugin\//],
  ] as const) {
    const target = join(destination, file);
    await writeFile(target, '{}');
    const result = execute(destination, ['scripts/validate-packaging.mjs']);
    assert.notEqual(result.status, 0, file);
    assert.match(result.stderr, expected);
    await rm(target);
  }
  await writeFile(join(destination, 'plugin', 'NOTICE'), 'edited');
  const notice = execute(destination, ['scripts/validate-packaging.mjs']);
  assert.notEqual(notice.status, 0);
  assert.match(notice.stderr, /plugin\/NOTICE must be an exact copy of NOTICE/);
});

test('pinned schemas reject schema removal, native keys and an incompatible MCP schema', async (t) => {
  const destination = await isolatedPackage(t);
  const validator = join(root, 'scripts', 'validate-portable.mjs');
  const mutations = [
    ['plugin/plugin.json', (source: string) => source.replace(/^  "\$schema":.*\n/mu, ''), /required property '\$schema'/],
    ['plugin/plugin.json', (source: string) => source.replace('{', '{ "skills": "./skills",'), /must NOT have additional properties/],
    ['plugin/mcp.json', (source: string) => source.replace('/1.0.0/', '/1.1.0/'), /must be equal to constant/],
  ] as const;
  for (const [file, mutate, expected] of mutations) {
    const target = join(destination, file);
    const original = await readFile(target, 'utf8');
    await writeFile(target, mutate(original));
    const result = execute(destination, [validator, join(destination, 'plugin')]);
    assert.notEqual(result.status, 0, file);
    assert.match(result.stderr, expected);
    await writeFile(target, original);
  }
});
