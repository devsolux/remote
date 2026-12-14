import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAdminCommand } from '../src/admin-cli.js';
import { runDoctor } from '../src/doctor.js';
import { CredentialStore, resolveProfilePaths } from '../src/profile-store.js';
import type { HelperRunner } from '../src/subprocess.js';
import { MemoryProtector } from './helpers/test-protector.js';

test('doctor reports states, never secrets, and points at the next operator action', async t => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'remote-doctor-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDirectory = path.join(base, 'home');
  const workspace = path.join(base, 'project');
  await mkdir(workspace);
  const protector = new MemoryProtector();
  const output: string[] = [];
  const options = { dataDirectory, env: {}, protector, stdout: { write: (chunk: string) => { output.push(chunk); } } };
  await runAdminCommand(['init'], options);
  const secrets = ['doctor-github-token-value', 'doctor-ftp-password-value', 'doctor-sftp-password-value'];
  await runAdminCommand(['credential', 'set', 'repo-token'], { ...options, stdin: JSON.stringify({ type: 'github', token: secrets[0] }) });
  await runAdminCommand(['credential', 'set', 'ftp-login'], { ...options, stdin: JSON.stringify({ type: 'ftp', username: 'deploy', password: secrets[1] }) });
  const fingerprint = `SHA256:${Buffer.alloc(32, 3).toString('base64').replace(/=$/u, '')}`;
  for (const [name, remote] of Object.entries({
    gh: { type: 'github', owner: 'example', repo: 'site', branch: 'main' },
    api: { type: 'github', owner: 'example', repo: 'site', branch: 'main', transport: 'api', credential: 'repo-token' },
    files: { type: 'ftp', host: 'ftp.example.test', root: '/', credential: 'ftp-login' },
    gone: { type: 'ftp', host: 'ftp.example.test', root: '/', credential: 'never-saved' },
    shell: { type: 'sftp', host: 'ssh.example.test', root: '/', hostKeySha256: fingerprint, auth: 'agent', username: 'deploy' },
  })) await runAdminCommand(['remote', 'add', name], { ...options, stdin: JSON.stringify(remote) });

  // gh present at a configured path, but not logged in.
  const gh = path.join(base, 'bin', 'gh');
  await mkdir(path.dirname(gh));
  await writeFile(gh, '', { mode: 0o755 }); await chmod(gh, 0o755);
  const calls: (readonly string[])[] = [];
  const run: HelperRunner = async (_executable, args) => {
    calls.push(args);
    if (args[0] === '--version') return { code: 0, stdout: Buffer.from('gh version 2.107.0 (2026-11-01)\n'), stderr: '' };
    return { code: 1, stdout: Buffer.from(`token ${secrets[0]}`), stderr: 'You are not logged into any GitHub hosts.' };
  };
  const locations = resolveProfilePaths({}, { dataDirectory });
  // On Windows gh is trusted only under install locations named by the environment; base is in the user's temp directory.
  const env = process.platform === 'win32' ? { LOCALAPPDATA: process.env.LOCALAPPDATA, USERPROFILE: process.env.USERPROFILE } : {};
  const report = await runDoctor(locations, { store: new CredentialStore(dataDirectory, { protector }), env, cli: { configuredPath: gh, run } });
  const text = JSON.stringify(report);
  for (const secret of secrets) assert(!text.includes(secret), 'doctor output contains no secret values');
  assert.equal(report.ok, false);
  const githubCli = report.github_cli as Record<string, unknown>;
  assert.equal(githubCli.state, 'found');
  assert.equal(githubCli.version, '2.107.0');
  assert.deepEqual(githubCli.auth, [{ hostname: 'github.com', state: 'not_authenticated', guidance: (githubCli.auth as { guidance: string }[])[0]!.guidance }]);
  assert.match(text, /gh auth login --hostname github\.com/);
  assert.deepEqual(calls.filter(args => args[0] === 'auth'), [['auth', 'status', '--hostname', 'github.com', '--active']], 'only the host that uses gh login is checked, read-only');
  const remotes = Object.fromEntries((report.remotes as { name: string }[]).map(item => [item.name, item as Record<string, unknown>]));
  assert.equal(remotes.gh!.transport, 'cli');
  assert.equal(remotes.api!.transport, 'api');
  assert.equal(remotes.files!.credential_state, 'present');
  assert.equal(remotes.gone!.credential_state, 'missing');
  const problems = report.problems as string[];
  assert(problems.some(problem => /never-saved is missing/.test(problem)));
  if (process.platform === 'win32') {
    // Windows agents are reached through the OpenSSH named pipe (or Pageant), not SSH_AUTH_SOCK.
    assert.equal(remotes.shell!.agent, 'named_pipe');
  } else {
    assert.equal(remotes.shell!.agent, 'not_configured');
    assert(problems.some(problem => /SSH agent/.test(problem)));
  }

  for (const chunk of output) for (const secret of secrets) assert(!chunk.includes(secret));
});
