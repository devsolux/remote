import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import metadata from '../package.json' with { type: 'json' };
import { writePrivateJson } from '../src/profile-store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = path.join(root, 'plugin', 'dist', 'remote.mjs');
// Real startup protects the installation tree; approved workspaces must be outside it.
const fixtureRoot = path.dirname(root);
// Windows refuses to remove a directory a process still uses (its working directory or an open file) and
// releases handles shortly after the process exits, so cleanup retries briefly.
const removeTree = (directory: string) => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

function resultData(result: unknown): Record<string, unknown> {
  const output = result as CallToolResult;
  assert.notEqual(output.isError, true, JSON.stringify(output));
  const envelope = output.structuredContent;
  assert.equal(envelope?.ok, true);
  return envelope?.data as Record<string, unknown>;
}

test('real stdio handshake, strict inputs, file workflow and authority gates', { timeout: 30_000 }, async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-mcp-protocol-'));
  // One cleanup hook, in order: node:test runs after-hooks in registration order and skips the rest when one
  // throws, so the server (whose working directory is base) must be stopped before base is removed.
  let client: Client | undefined;
  t.after(async () => { try { await client?.close(); } finally { await removeTree(base); } });
  const workspace = path.join(base, 'approved');
  await mkdir(workspace);
  await writeFile(path.join(workspace, 'hello.txt'), 'one\ntwo\n');
  await writeFile(path.join(base, 'outside.txt'), 'private');
  const config = path.join(base, 'private', 'config.json');
  await writePrivateJson(config, { roots: [workspace], allowWrite: true, allowExec: false });

  client = new Client({ name: 'remote-mcp-tests', version: metadata.version });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bundle, '--config', config], cwd: base, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += String(chunk); });
  await client.connect(transport);
  assert.equal(client.getServerVersion()?.name, 'remote');
  assert.equal(client.getServerVersion()?.version, metadata.version);
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 22);
  for (const name of ['project_list', 'project_status', 'remote_list', 'remote_read_file', 'sync_plan', 'sync_plan_details', 'sync_apply']) {
    assert(listed.tools.some(tool => tool.name === name), `Missing remote workflow tool: ${name}`);
  }
  assert(!listed.tools.some(tool => tool.name === 'set_config_value' || tool.name === 'kill_process'));
  // Credential administration and the internal gh runner are operator-only: no tool names them or accepts secrets.
  for (const tool of listed.tools) {
    assert(!/credential|secret|token|keychain|vault|migrate|doctor|github_cli|\bgh\b/iu.test(tool.name), tool.name);
    const properties = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
    assert(!properties.some(property => /password|token|secret|private_?key|passphrase|credential/iu.test(property)), `${tool.name} accepts no secret input`);
  }
  assert(listed.tools.every(tool => tool.inputSchema.type === 'object' && tool.outputSchema?.type === 'object'));
  const configResult = resultData(await client.callTool({ name: 'get_config', arguments: {} }));
  assert.equal(configResult.execution_allowed, false);
  assert.deepEqual(resultData(await client.callTool({ name: 'project_list', arguments: {} })).projects, []);
  const missingProject = await client.callTool({ name: 'sync_plan', arguments: { project: 'unknown', direction: 'push' } });
  assert.equal(missingProject.isError, true);
  assert.match(JSON.stringify(missingProject), /NOT_FOUND/);

  const read = resultData(await client.callTool({ name: 'read_file', arguments: { path: 'hello.txt' } }));
  assert.equal(read.text, 'one\ntwo\n');
  assert.match(String(read.sha256), /^[a-f0-9]{64}$/);
  const edit = await client.callTool({ name: 'edit_block', arguments: {
    path: 'hello.txt', old_text: 'two', new_text: 'three', expected_hash: read.sha256,
  } });
  resultData(edit);
  assert.equal(await readFile(path.join(workspace, 'hello.txt'), 'utf8'), 'one\nthree\n');
  const stale = await client.callTool({ name: 'write_file', arguments: { path: 'hello.txt', content: 'bad', expected_hash: read.sha256 } });
  assert.equal(stale.isError, true);
  assert.match(JSON.stringify(stale), /CONFLICT/);

  for (const [name, args] of [
    ['read_file', { path: '../outside.txt' }],
    ['read_file', { path: 'hello.txt', isUrl: true }],
    ['start_process', { command: process.execPath, args: ['-e', 'process.exit(0)'] }],
  ] as const) {
    const denied = await client.callTool({ name, arguments: args });
    assert.equal(denied.isError, true, JSON.stringify(denied));
  }
  assert.equal(stderr, '', 'Successful stdio serving must not emit unexpected diagnostics');
});

test('startup failure keeps stdout free of non-protocol error frames', { timeout: 10_000 }, async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-mcp-invalid-'));
  t.after(() => removeTree(base));
  // A new private directory: a temporary directory is private on POSIX (0700) but inherits open ACLs on Windows.
  const config = path.join(base, 'private', 'invalid.json');
  await writePrivateJson(config, {});
  await writeFile(config, '{broken');
  const child = spawn(process.execPath, [bundle, '--config', config], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /INVALID_CONFIG/);
});
