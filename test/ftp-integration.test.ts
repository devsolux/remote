import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FTP_ROOT, startFtpServer, TEST_CA_PEM, type FtpTestServer } from './helpers/ftp-server.js';

// FTP always needs a saved credential, so these runs use the CLI test entry with a file-backed test key protector
// instead of the bundle, which would write to the machine's real OS credential store. The bundle itself is
// exercised end to end by the SFTP, CLI and MCP suites.
const entry = fileURLToPath(new URL('./helpers/cli-entry.js', import.meta.url));
type Output = { status: number; stdout: string; stderr: string };

async function operator(t: TestContext, server: FtpTestServer, options: { secure: boolean; trustCertificate?: boolean }) {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote ftp protocol '));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'working files');
  await mkdir(workspace, { mode: 0o700 });
  const config = path.join(base, 'private profile', 'config.json');
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: '' };
  for (const key of Object.keys(env)) if (key.startsWith('REMOTE_MCP_')) delete env[key];
  delete env.NODE_OPTIONS;
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  env.REMOTE_MCP_REMOTE_TIMEOUT_MS = '8000';
  env.TEST_KEY_PROTECTOR_DIR = path.join(base, 'test key protector');
  if (options.trustCertificate) {
    const authority = path.join(base, 'test authority.pem');
    await writeFile(authority, TEST_CA_PEM);
    env.NODE_EXTRA_CA_CERTS = authority;
  }
  async function run(args: string[], input = ''): Promise<Output> {
    const result = await new Promise<Output>((resolve, reject) => {
      const child = execFile(process.execPath, [entry, '--config', config, ...args], {
        cwd: workspace, env, timeout: 30_000, encoding: 'utf8', maxBuffer: 1_048_576, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ status: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error); });
      child.stdin?.end(input);
    });
    assert(!result.stdout.includes(server.password), 'Protocol credentials must not appear in CLI stdout');
    assert(!result.stderr.includes(server.password), 'Protocol credentials must not appear in CLI stderr');
    return result;
  }
  async function success(args: string[], input = ''): Promise<string> {
    const result = await run(args, input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '', 'Successful FTP commands emit no transport diagnostics');
    return result.stdout;
  }
  await success(['init', '--allow-write']);
  await success(['remote', 'add', 'loopback'], JSON.stringify({
    type: 'ftp', host: '127.0.0.1', port: server.port, root: FTP_ROOT, credential: 'ftp-local',
    ...(options.secure ? {} : { secure: false, allowInsecure: true }),
  }));
  await success(['credential', 'set', 'ftp-local'], JSON.stringify({ type: 'ftp', username: server.username, password: server.password }));
  await success(['project', 'add', 'sample', '--local', workspace, '--remote', 'loopback', '--allow-push']);
  return { workspace, run, success };
}

function bytes(length: number, seed: number): Buffer {
  return Buffer.from(Array.from({ length }, (_, index) => (index * 37 + seed) & 255));
}

async function applied(invoke: (args: string[]) => Promise<string>, direction: 'push' | 'pull'): Promise<void> {
  const output = await invoke([direction, 'sample', '--apply']);
  assert.match(output, /"event": "plan"/);
  assert.match(output, /"event": "applied"/);
  assert.match(output, /"baseline_saved": true/);
}

test('operator CLI uses real passive FTP for binary pull, push and replacement rename', { timeout: 120_000 }, async t => {
  const server = await startFtpServer({ rejectEpsv: true });
  t.after(() => server.close());
  const incoming = bytes(131_079, 3);
  const outgoing = bytes(70_001, 5);
  server.put('remote.bin', incoming);
  const cli = await operator(t, server, { secure: false });
  await mkdir(path.join(cli.workspace, 'nested folder'));
  const outgoingFile = path.join(cli.workspace, 'nested folder', 'upload.bin');
  await writeFile(outgoingFile, outgoing);

  const initial = JSON.parse(await cli.success(['status', 'sample'])) as { counts: Record<string, number> };
  assert.equal(initial.counts.local_only, 1);
  assert.equal(initial.counts.remote_only, 1);
  await applied(cli.success, 'pull');
  assert.deepEqual(await readFile(path.join(cli.workspace, 'remote.bin')), incoming);
  await applied(cli.success, 'push');
  assert.deepEqual(server.get('nested folder/upload.bin'), outgoing);

  const replacement = bytes(80_021, 91);
  await writeFile(outgoingFile, replacement);
  await applied(cli.success, 'push');
  assert.deepEqual(server.get('nested folder/upload.bin'), replacement);
  assert(server.renames.some(rename => rename.to === FTP_ROOT + '/nested folder/upload.bin' && rename.replaced), 'Replacing an existing remote file uses RNFR/RNTO');
  assert(server.renames.every(rename => path.posix.basename(rename.from).startsWith('.remote-mcp-')), 'Only completed temporary uploads are renamed into place');

  const remoteEdit = bytes(76_703, 237);
  server.put('remote.bin', remoteEdit);
  await applied(cli.success, 'pull');
  assert.deepEqual(await readFile(path.join(cli.workspace, 'remote.bin')), remoteEdit);
  const final = JSON.parse(await cli.success(['status', 'sample'])) as { counts: Record<string, number> };
  assert.equal(final.counts.synced, 2);
  assert.equal(final.counts.conflict, 0);
  assert.deepEqual(server.paths(), ['nested folder/upload.bin', 'remote.bin']);
  assert(server.commands.some(command => command.name === 'EPSV'));
  assert(server.commands.some(command => command.name === 'PASV'), 'A server without EPSV is reached through PASV');
  for (const name of ['USER', 'PASS', 'TYPE', 'MLSD', 'MKD', 'STOR', 'RETR', 'RNFR', 'RNTO']) {
    assert(server.commands.some(command => command.name === name), 'The real protocol exercised ' + name);
  }
  assert(server.stats.logins > 0);
  assert(server.stats.plainData > 0);
  assert.equal(server.stats.tlsData, 0);
  assert.deepEqual(server.failures, []);

  await cli.success(['credential', 'set', 'ftp-local'], JSON.stringify({ type: 'ftp', username: server.username, password: 'incorrect-fixture-password' }));
  const rejected = await cli.run(['status', 'sample']);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, '');
  assert.match(rejected.stderr, /IO_ERROR/);
});

test('operator CLI verifies FTPS certificates and encrypts control and binary data channels', { timeout: 120_000 }, async t => {
  const server = await startFtpServer({ tls: true });
  t.after(() => server.close());
  const incoming = bytes(65_557, 11);
  const outgoing = bytes(68_813, 193);
  server.put('remote.bin', incoming);
  const cli = await operator(t, server, { secure: true, trustCertificate: true });
  await writeFile(path.join(cli.workspace, 'upload.bin'), outgoing);
  await applied(cli.success, 'pull');
  assert.deepEqual(await readFile(path.join(cli.workspace, 'remote.bin')), incoming);
  await applied(cli.success, 'push');
  assert.deepEqual(server.get('upload.bin'), outgoing);
  assert.deepEqual(server.paths(), ['remote.bin', 'upload.bin']);
  assert(server.stats.logins > 0);
  assert.equal(server.stats.tlsLogins, server.stats.logins);
  assert(server.stats.tlsData > 0);
  assert.equal(server.stats.plainData, 0, 'PROT P protects every passive data connection');
  assert(server.commands.some(command => command.name === 'AUTH' && command.argument === 'TLS'));
  assert(server.commands.some(command => command.name === 'PROT' && command.argument === 'P'));
  assert(server.commands.some(command => command.name === 'EPSV'));
  assert(server.commands.filter(command => command.name === 'USER' || command.name === 'PASS').every(command => command.encrypted), 'Credentials are sent only after the verified TLS upgrade');
  assert.deepEqual(server.failures, []);
});

test('operator CLI FTPS rejects an untrusted issuer and a trusted certificate for the wrong host', { timeout: 120_000 }, async t => {
  for (const wrongHostname of [false, true]) {
    const server = await startFtpServer({ tls: true, wrongHostname });
    t.after(() => server.close());
    const cli = await operator(t, server, { secure: true, trustCertificate: wrongHostname });
    const result = await cli.run(['status', 'sample']);
    assert.equal(result.status, 1, wrongHostname ? 'A trusted certificate must still match the configured host' : 'An untrusted issuer must be rejected');
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /IO_ERROR/);
    assert(server.commands.some(command => command.name === 'AUTH' && command.argument === 'TLS'));
    assert.equal(server.stats.logins, 0);
    assert(!server.commands.some(command => command.name === 'USER' || command.name === 'PASS'), 'Certificate validation happens before credential submission');
    assert.equal(server.stats.plainData + server.stats.tlsData, 0);
  }
});
