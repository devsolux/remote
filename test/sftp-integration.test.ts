import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import ssh2 from 'ssh2';
import { RemoteError } from '../src/errors.js';
import { connectSftp } from '../src/remote/sftp.js';
import type { RemoteLimits, SFTPDefinition } from '../src/remote/types.js';
import { generateEd25519, startSftpServer, type SftpFixture } from './helpers/sftp-server.js';

type Json = Record<string, unknown>;
interface Output { readonly status: number; readonly stdout: string; readonly stderr: string }
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

// push/pull --apply emit separate complete JSON objects for preview and outcome.
function frames(text: string): Json[] {
  const result: Json[] = [];
  let depth = 0; let start = 0; let quoted = false; let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') { if (depth++ === 0) start = index; }
    else if (char === '}' && --depth === 0) result.push(JSON.parse(text.slice(start, index + 1)) as Json);
  }
  assert.equal(depth, 0, 'The CLI must emit complete JSON objects');
  assert.equal(quoted, false);
  assert(result.length > 0, 'The CLI must report its result');
  return result;
}

function data(output: unknown): Json {
  const result = output as CallToolResult;
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent?.ok, true);
  return result.structuredContent?.data as Json;
}

async function fixture(t: TestContext, badPin = false) {
  // Private canonical OS temp roots satisfy production ancestor checks on Linux
  // and macOS. No profile, credentials or approved workspace lives in the checkout.
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote-mcp-sftp-'));
  let server: SftpFixture | undefined;
  t.after(async () => {
    try { await server?.close(); }
    finally { await rm(base, { recursive: true, force: true }); }
  });
  const workspace = path.join(base, 'working project');
  const serverRoot = path.join(base, 'server');
  const remoteProject = path.join(serverRoot, 'project');
  const installation = path.join(base, 'distribution');
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(serverRoot, { mode: 0o700 });
  await mkdir(remoteProject, { mode: 0o700 });
  await mkdir(installation, { mode: 0o700 });
  await mkdir(path.join(installation, 'dist'), { mode: 0o700 });
  const bundle = path.join(installation, 'dist', 'remote.mjs');
  // Running a lone copied bundle outside node_modules exposes missing bundled
  // dependencies or accidental reliance on the development checkout. Preserve
  // the distributed dist/ layout so installation protection covers its own tree.
  await copyFile(path.join(repository, 'plugin', 'dist', 'remote.mjs'), bundle);
  const config = path.join(base, 'private profile', 'config.json');
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: '' };
  for (const key of Object.keys(env)) if (key.startsWith('REMOTE_MCP_')) delete env[key];
  delete env.NODE_OPTIONS;
  delete env.SSH_AUTH_SOCK;
  Object.assign(env, { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost,::1', NODE_USE_ENV_PROXY: '0' });
  server = await startSftpServer(serverRoot);
  const provider = server;
  // The distributed bundle authenticates with an operator-managed private key file (privateKeyPath), so these tests
  // exercise the real bundle without touching the OS credential store of the machine running them.
  const keyDirectory = path.join(base, 'ssh keys');
  await mkdir(keyDirectory, { mode: 0o700 });
  const privateKeyPath = path.join(keyDirectory, 'id_ed25519');
  await writeFile(privateKeyPath, provider.clientPrivateKey, { mode: 0o600 });

  async function run(args: readonly string[], input = ''): Promise<Output> {
    const result = await new Promise<Output>((resolve, reject) => {
      const child = execFile(process.execPath, [bundle, '--config', config, ...args], {
        cwd: workspace, env, encoding: 'utf8', timeout: 30_000, maxBuffer: 1_048_576, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ status: typeof error?.code === 'number' ? error.code : 0, stdout, stderr });
      });
      child.stdin?.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error); });
      child.stdin?.end(input);
    });
    for (const secret of [provider.password, provider.clientPrivateKey.split('\n')[1]!]) {
      assert(!result.stdout.includes(secret), 'The bundle must not print key material');
      assert(!result.stderr.includes(secret), 'The bundle must not disclose key material in errors');
    }
    return result;
  }
  async function success(args: readonly string[], input = ''): Promise<Json[]> {
    const output = await run(args, input);
    assert.equal(output.status, 0, `${output.stderr}; fixture errors: ${provider.failures.join(', ')}`);
    assert.equal(output.stderr, '', 'Successful distributed commands emit no unexpected diagnostics');
    return frames(output.stdout);
  }
  await success(['init', '--allow-write']);
  await success(['remote', 'add', 'origin'], JSON.stringify({
    type: 'sftp', host: provider.host, port: provider.port, root: '/project',
    auth: 'privateKeyPath', username: provider.username, privateKeyPath,
    hostKeySha256: badPin ? `SHA256:${randomBytes(32).toString('base64').replace(/=$/u, '')}` : provider.hostKeySha256,
  }));
  await success(['project', 'add', 'sample', '--local', workspace, '--remote', 'origin', '--allow-push']);
  assert.equal(provider.counts.connections, 0, 'Administrative commands must not initiate an SFTP connection');
  return { base, workspace, remoteProject, bundle, config, env, provider, run, success };
}

test('standalone distributed bundle pins a real SSH server and pushes, reads, replaces and pulls binary files', { timeout: 120_000 }, async t => {
  const f = await fixture(t);
  const original = Buffer.from(Array.from({ length: 70_013 }, (_, index) => (index * 131 + 17) % 256));
  const localFile = path.join(f.workspace, 'assets', 'payload.bin');
  const remoteFile = path.join(f.remoteProject, 'assets', 'payload.bin');
  const note = 'Remote MCP\nUTF-8 preview: π\n';
  await mkdir(path.dirname(localFile));
  await writeFile(localFile, original);
  await writeFile(path.join(f.workspace, 'README.txt'), note);

  const [preview] = await f.success(['push', 'sample']);
  assert.equal(preview?.event, 'plan');
  assert.equal(preview?.can_apply, true);
  assert.equal(preview?.change_count, 2);
  assert.equal(f.provider.counts.writes, 0, 'A preview performs no remote file writes');
  assert.deepEqual(await readdir(f.remoteProject), []);

  const pushed = await f.success(['push', 'sample', '--apply']);
  assert.deepEqual(pushed.map(item => item.event), ['plan', 'applied']);
  assert.equal(pushed[1]?.files_changed, 2);
  assert.equal(pushed[1]?.baseline_saved, true);
  assert.equal(pushed[1]?.atomic_batch, false);
  assert.deepEqual(await readFile(remoteFile), original, 'Binary upload crosses the actual SSH/SFTP connection unchanged');
  assert.equal(await readFile(path.join(f.remoteProject, 'README.txt'), 'utf8'), note);
  assert.deepEqual(await readdir(path.dirname(remoteFile)), ['payload.bin'], 'Successful remote uploads leave no temporary files');

  const [status] = await f.success(['status', 'sample']);
  assert.equal((status?.counts as Json).synced, 2);
  const rows = (status?.files as { items: Json[] }).items;
  const binary = rows.find(item => item.path === 'assets/payload.bin');
  assert(binary);
  assert.equal((binary.remote as Json).hash, digest(original), 'Status reads and hashes actual binary content, not only metadata');
  assert.equal((binary.remote as Json).revision, `sha256:${digest(original)}`);
  assert(f.provider.counts.reads > 1, 'The wire fixture forces multiple short reads');

  // Exercise the distributed MCP read surface as well as CLI synchronization.
  const client = new Client({ name: 'sftp-integration', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [f.bundle, '--config', f.config], cwd: f.workspace, stderr: 'pipe',
    env: Object.fromEntries(Object.entries(f.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  });
  let diagnostics = '';
  transport.stderr?.on('data', chunk => { diagnostics += String(chunk); });
  try {
    await client.connect(transport);
    const read = data(await client.callTool({ name: 'remote_read_file', arguments: { project: 'sample', path: 'README.txt' } }));
    assert.equal(read.text, note);
    assert.equal(read.sha256, digest(note));
    const binaryPreview = await client.callTool({ name: 'remote_read_file', arguments: { project: 'sample', path: 'assets/payload.bin' } });
    assert.equal(binaryPreview.isError, true, 'Binary synchronization remains supported without treating binary bytes as text');
    assert.match(JSON.stringify(binaryPreview), /NOT_SUPPORTED/);
  } finally { await client.close(); }
  assert.equal(diagnostics, '');

  await chmod(remoteFile, 0o640);
  const mode = (await stat(remoteFile)).mode & 0o777;
  const replacement = Buffer.concat([Buffer.from([255, 0, 128]), original.subarray(11), Buffer.from([0, 254])]);
  await writeFile(localFile, replacement);
  const renames = f.provider.counts.posixRenames;
  const overwritten = await f.success(['push', 'sample', '--apply']);
  assert.equal(overwritten[1]?.files_changed, 1);
  assert.equal(f.provider.counts.posixRenames, renames + 1, 'An existing-file replacement uses a real POSIX rename extension request');
  assert.deepEqual(await readFile(remoteFile), replacement);
  assert.equal((await stat(remoteFile)).mode & 0o777, mode, 'SFTP replacement preserves the existing file permission bits');
  assert.deepEqual(await readdir(path.dirname(remoteFile)), ['payload.bin']);

  const downloaded = Buffer.concat([Buffer.from([0, 255, 127, 128]), replacement.subarray(0, 42_013)]);
  const remoteOnly = Buffer.from([0, 255, 254, 13, 10, 128]);
  await writeFile(remoteFile, downloaded);
  await writeFile(path.join(f.remoteProject, 'remote-only.bin'), remoteOnly);
  await writeFile(path.join(f.workspace, 'local-only.txt'), 'keep this local file');
  const writesBeforePull = f.provider.counts.writes;
  const pulled = await f.success(['pull', 'sample', '--apply']);
  assert.equal(pulled[1]?.files_changed, 2);
  assert.equal(pulled[1]?.baseline_saved, true);
  assert.equal(pulled[1]?.deletions_propagated, false);
  assert.deepEqual(await readFile(localFile), downloaded, 'Pull replaces a local file with exact remote binary bytes');
  assert.deepEqual(await readFile(path.join(f.workspace, 'remote-only.bin')), remoteOnly, 'Pull creates a missing binary file');
  assert.equal(await readFile(path.join(f.workspace, 'local-only.txt'), 'utf8'), 'keep this local file');
  assert.equal(f.provider.counts.writes, writesBeforePull, 'Pull does not write to the remote');
  assert.deepEqual(await readdir(path.dirname(localFile)), ['payload.bin']);
  const [final] = await f.success(['status', 'sample']);
  assert.equal((final?.counts as Json).synced, 3);
  assert.equal((final?.counts as Json).local_only, 1);
  assert(f.provider.counts.authentications > 0, 'The pinned real host completed public-key authentication');
  assert(f.provider.accepted.every(method => method === 'publickey'), 'Only the configured identity was offered');
  assert.deepEqual(f.provider.failures, []);
});

test('standalone distributed bundle rejects an incorrect real SSH host pin before authentication or file access', { timeout: 60_000 }, async t => {
  const f = await fixture(t, true);
  await writeFile(path.join(f.workspace, 'private.txt'), 'This file must not be uploaded.');
  const result = await f.run(['push', 'sample', '--apply']);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '', 'A failed host pin cannot produce an applicable plan');
  assert.match(result.stderr, /IO_ERROR:.*(?:SSH|SFTP)/u);
  assert(f.provider.counts.connections > 0, 'The rejection follows a real loopback SSH handshake');
  assert.equal(f.provider.counts.authentications, 0, 'No identity is ever offered to a host with the wrong pin');
  assert.equal(f.provider.counts.requests, 0, 'A rejected host receives no SFTP file requests');
  assert.equal(f.provider.counts.writes, 0);
  assert.deepEqual(await readdir(f.remoteProject), []);
  assert.deepEqual(f.provider.failures, []);
});

const limits: RemoteLimits = { maxFiles: 50, maxFileBytes: 1_048_576, maxTotalBytes: 4_194_304, timeoutMs: 10_000 };

/** A real SSH agent wire protocol server holding one key, signing exactly what the SSH client asks. */
async function startAgent(t: TestContext, socketPath: string, privateKey: string) {
  const key = ssh2.utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error('fixture key');
  let signatures = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    const protocol = new ssh2.AgentProtocol(false);
    protocol.on('identities', request => protocol.getIdentitiesReply(request, [key]));
    protocol.on('sign', (request, _publicKey, data) => { signatures++; protocol.signReply(request, key.sign(data)); });
    socket.pipe(protocol).pipe(socket);
    socket.on('error', () => undefined);
  });
  // A listen failure (such as a socket path over the OS limit) must fail the test, never leave it waiting.
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
  });
  t.after(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
  return { socketPath, get signatures() { return signatures; } };
}

test('real SSH handshakes: agent, password, wrong identity and host-key mismatch', { timeout: 60_000, skip: process.platform === 'win32' ? 'Unix-domain agent socket; Windows uses the OpenSSH agent named pipe.' : false }, async t => {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote-mcp-sftp-auth-'));
  const serverRoot = path.join(base, 'server');
  await mkdir(path.join(serverRoot, 'project'), { recursive: true, mode: 0o700 });
  const provider = await startSftpServer(serverRoot);
  t.after(async () => { await provider.close(); await rm(base, { recursive: true, force: true }); });
  const target: SFTPDefinition = { type: 'sftp', host: provider.host, port: provider.port, root: '/project', hostKeySha256: provider.hostKeySha256 };

  // Unix socket paths are limited to about 104 bytes, so both agents listen directly in the short temporary directory.
  t.diagnostic('agent authentication');
  const agent = await startAgent(t, path.join(base, 'agent.sock'), provider.clientPrivateKey);
  const viaAgent = await connectSftp({ ...target, auth: 'agent', username: provider.username }, undefined, limits, { env: { SSH_AUTH_SOCK: agent.socketPath } });
  assert.deepEqual(await viaAgent.list(), { files: [], directories: [] });
  await viaAgent.close();
  assert.equal(agent.signatures, 1, 'The agent signed the authentication request; no key left the agent');
  assert.deepEqual(provider.accepted, ['publickey']);

  t.diagnostic('password authentication');
  const viaPassword = await connectSftp({ ...target, credential: 'saved' }, { type: 'sftp', username: provider.username, password: provider.password }, limits);
  await viaPassword.close();
  assert.deepEqual(provider.accepted, ['publickey', 'password']);

  // An agent holding a different key: rejected as an access error, and no password is tried instead.
  t.diagnostic('agent with a different identity');
  const stranger = await startAgent(t, path.join(base, 'stranger.sock'), generateEd25519().private);
  await assert.rejects(connectSftp({ ...target, auth: 'agent', username: provider.username }, undefined, limits, { env: { SSH_AUTH_SOCK: stranger.socketPath } }),
    (error: unknown) => error instanceof RemoteError && error.code === 'ACCESS_DENIED' && /SSH agent/.test(error.message));
  t.diagnostic('wrong password');
  await assert.rejects(connectSftp({ ...target, credential: 'saved' }, { type: 'sftp', username: provider.username, password: 'wrong-fixture-password' }, limits),
    (error: unknown) => error instanceof RemoteError && error.code === 'ACCESS_DENIED' && !error.message.includes('wrong-fixture-password'));
  assert.deepEqual(provider.accepted, ['publickey', 'password'], 'failed attempts authenticated nothing');

  t.diagnostic('host-key mismatch');
  const before = provider.counts.authentications;
  const wrongPin = `SHA256:${randomBytes(32).toString('base64').replace(/=$/u, '')}`;
  await assert.rejects(connectSftp({ ...target, hostKeySha256: wrongPin, auth: 'agent', username: provider.username }, undefined, limits, { env: { SSH_AUTH_SOCK: agent.socketPath } }),
    (error: unknown) => error instanceof RemoteError && error.code === 'IO_ERROR');
  assert.equal(agent.signatures, 1, 'the agent is never asked to sign for a host with the wrong key');
  assert.equal(provider.counts.authentications, before);
  assert.deepEqual(provider.failures, []);
});
