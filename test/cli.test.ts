import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = path.join(root, 'plugin', 'dist', 'remote.mjs');
// Commands that store or read credentials run the same CLI code through a test entry with a file-backed test key
// protector, so the suite never writes to the developer's or CI runner's real OS credential store.
const testEntry = fileURLToPath(new URL('./helpers/cli-entry.js', import.meta.url));
type Entry = 'bundle' | 'test';

interface Output { readonly status: number; readonly stdout: string; readonly stderr: string }

async function fixture(t: TestContext, secrets: readonly string[] = []) {
  // Canonicalize macOS's /tmp symlink and avoid a writable checkout ancestor.
  // The operator profile and approved workspace are separate private siblings.
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote mcp cli '));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'working project');
  await mkdir(workspace, { mode: 0o700 });
  const profile = path.join(base, 'private profile');
  const config = path.join(profile, 'custom policy.json');
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: '' };
  for (const key of Object.keys(env)) if (key.startsWith('REMOTE_MCP_')) delete env[key];
  delete env.NODE_OPTIONS;
  // A regression must never route a loopback fixture through an external proxy.
  Object.assign(env, { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost,::1', NODE_USE_ENV_PROXY: '0' });
  env.TEST_KEY_PROTECTOR_DIR = path.join(base, 'test key protector');

  async function run(args: readonly string[], input = '', entry: Entry = 'bundle'): Promise<Output> {
    const output = await new Promise<Output>((resolve, reject) => {
      const child = execFile(process.execPath, [entry === 'bundle' ? bundle : testEntry, '--config', config, ...args], {
        cwd: workspace, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1_048_576, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ status: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
        // Commands that reject arguments before reading stdin can close the pipe.
        if (error.code !== 'EPIPE') reject(error);
      });
      child.stdin?.end(input);
    });
    for (const secret of secrets) {
      assert(!output.stdout.includes(secret), 'CLI stdout must not disclose a submitted secret');
      assert(!output.stderr.includes(secret), 'CLI stderr must not disclose a submitted secret');
    }
    return output;
  }

  async function success(args: readonly string[], input = '', entry: Entry = 'bundle'): Promise<Record<string, unknown>> {
    const result = await run(args, input, entry);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '', 'Successful CLI commands emit no unexpected diagnostics');
    return JSON.parse(result.stdout) as Record<string, unknown>;
  }

  return { base, workspace, profile, config, run, success };
}

test('bundled operator CLI manages a private project and denies push before connecting', { timeout: 120_000 }, async t => {
  const token = `cli-fixture-secret-${randomUUID()}`;
  const context = await fixture(t, [token]);
  let connections = 0;
  let requests = 0;
  const provider = createServer((_request, response) => {
    requests++;
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end('{"message":"This fixture must not be contacted."}');
  });
  provider.on('connection', () => { connections++; });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(async () => {
    const closed = new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
    provider.closeAllConnections();
    await closed;
  });
  const address = provider.address();
  assert(address && typeof address !== 'string');

  const initialized = await context.success(['init', '--allow-write']);
  assert.equal(initialized.initialized, true);
  assert.equal(initialized.configFile, context.config);
  assert.equal(initialized.dataDirectory, context.profile);
  if (process.platform !== 'win32') {
    assert.equal((await stat(context.profile)).mode & 0o777, 0o700);
    assert.equal((await stat(context.config)).mode & 0o777, 0o600);
  }

  const remote = {
    type: 'github', owner: 'example', repo: 'project', branch: 'main',
    apiUrl: `http://127.0.0.1:${address.port}`, allowInsecure: true, credential: 'fixture-gh',
  };
  const added = await context.success(['remote', 'add', 'origin'], JSON.stringify(remote));
  assert.deepEqual(added.added, { name: 'origin', type: 'github', credential: 'fixture-gh' });
  const saved = await context.success(['credential', 'set', 'fixture-gh'], JSON.stringify({ type: 'github', token }), 'test');
  assert.deepEqual(saved.saved, { name: 'fixture-gh', type: 'github', replaced: false, storage: 'test-file' });
  const listed = await context.success(['credential', 'list'], '', 'test');
  assert.deepEqual((listed.credentials as { name: string; type: string }[]).map(({ name, type }) => ({ name, type })), [{ name: 'fixture-gh', type: 'github' }]);
  for (const entry of await readdir(context.profile, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert(!(await readFile(path.join(entry.parentPath, entry.name))).includes(token), `No file in the home holds the token in plaintext: ${entry.name}`);
  }
  assert(!(await readFile(path.join(context.profile, 'credentials.vault.json'), 'utf8')).includes(token), 'The vault holds ciphertext only');
  assert(!(await readFile(context.config, 'utf8')).includes(token), 'The connection configuration contains references only');
  // The production bundle never opens a vault created by a test backend.
  const foreign = await context.run(['credential', 'list']);
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /NOT_SUPPORTED: This credential vault is protected by an unsupported backend/u);

  const project = await context.success(['project', 'add', 'sample', '--local', context.workspace, '--remote', 'origin']);
  assert.deepEqual(project.added, { name: 'sample', localPath: context.workspace, remote: 'origin', allowPull: true, allowPush: false });
  assert.deepEqual((await context.success(['project', 'list'])).projects, [project.added]);
  const checked = await context.success(['--check-config']);
  assert.equal(checked.name, 'Remote MCP');
  assert.equal(checked.config_file, context.config);
  assert.equal(checked.data_directory, context.profile);
  assert.equal(checked.file_writes_allowed, true);
  assert.equal(checked.execution_allowed, false);
  assert.deepEqual(checked.roots, [context.workspace]);
  assert.deepEqual(checked.projects, ['sample']);
  assert.deepEqual(checked.remote_providers, ['github']);

  const before = await readFile(context.config, 'utf8');
  assert.equal((await context.success(['init'])).initialized, false);
  assert.equal(await readFile(context.config, 'utf8'), before, 'Reinitialization must not overwrite existing policy');

  const denied = await context.run(['push', 'sample', '--apply']);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '', 'A denied CLI operation must not start the MCP server or print a plan');
  assert.match(denied.stderr, /ACCESS_DENIED: Push is disabled/);
  assert.equal(connections, 0, 'Permission denial precedes even a transport connection');
  assert.equal(requests, 0);

  assert.deepEqual(await context.success(['credential', 'remove', 'fixture-gh'], '', 'test'), { removed: true, name: 'fixture-gh' });
  assert.deepEqual((await context.success(['credential', 'list'], '', 'test')).credentials, []);
  assert(!(await readFile(path.join(context.profile, 'credentials.vault.json'), 'utf8')).includes(token));
  assert.equal(connections, 0, 'Administrative profile commands do not contact providers');
});

test('bundled CLI errors reject invalid secrets and unknown commands without MCP output', { timeout: 90_000 }, async t => {
  const token = `cli-invalid-secret-${randomUUID()}`;
  const context = await fixture(t, [token]);
  await context.success(['init']);

  const malformed = await context.run(['credential', 'set', 'invalid'], `{"type":"github","token":"${token}"`, 'test');
  assert.equal(malformed.status, 1);
  assert.equal(malformed.stdout, '');
  assert.match(malformed.stderr, /INVALID_ARGUMENT: Stdin must contain one valid JSON object/);

  const unsupported = await context.run(['credential', 'set', 'invalid'], JSON.stringify({ type: 'github', token, extra: token }), 'test');
  assert.equal(unsupported.status, 1);
  assert.equal(unsupported.stdout, '');
  assert.match(unsupported.stderr, /INVALID_CONFIG: The credential contains an unsupported field/);
  assert.deepEqual((await context.success(['credential', 'list'], '', 'test')).credentials, []);

  const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'unexpected-mcp-client', version: '1.0.0' },
  } });
  const unknown = await context.run(['unknown-command'], `${initialize}\n`);
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout, '', 'An unknown command must not fall back to the default MCP transport');
  assert.match(unknown.stderr, /INVALID_ARGUMENT: Unknown command/);

  // Option parsing errors name the operator's own option instead of an opaque internal error.
  for (const args of [['--bogus'], ['push', 'project', '--message'], ['status', 'project', '--nope']]) {
    const invalid = await context.run(args);
    assert.equal(invalid.status, 1, args.join(' '));
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /INVALID_ARGUMENT: .*Run remote-mcp --help for usage\./, args.join(' '));
  }
  for (const offset of ['', '0x10', '1e2']) {
    const invalid = await context.run(['status', 'project', `--offset=${offset}`]);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /INVALID_ARGUMENT: Status offset and limit must be decimal integers/);
  }
});
