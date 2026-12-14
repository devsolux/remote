import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RemoteError } from '../src/errors.js';
import {
  githubCliAuthStatus, githubCliEnvironment, githubCliHost, githubCliRequest, githubCliVersion, locateGithubCli,
} from '../src/remote/github-cli.js';
import { runHelper } from '../src/subprocess.js';

const code = (expected: string) => (error: unknown) => error instanceof RemoteError && error.code === expected;
const posix = process.platform !== 'win32';
const github = { hostname: 'github.com', enterpriseServer: false };

async function directory(t: test.TestContext, label: string): Promise<string> {
  const created = await mkdtemp(path.join(await realpath(os.tmpdir()), `remote-gh-${label}-`));
  t.after(() => rm(created, { recursive: true, force: true }));
  return created;
}

/** A real executable standing in for gh: a Node script recording its arguments, environment and working directory. */
async function fakeGhScript(dir: string, body: string): Promise<string> {
  const file = path.join(dir, 'gh');
  await writeFile(file, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

test('gh endpoints: github.com, GHE.com tenants and GHES /api/v3 only', () => {
  assert.deepEqual(githubCliHost(new URL('https://api.github.com/')), { hostname: 'github.com', enterpriseServer: false });
  assert.deepEqual(githubCliHost(new URL('https://api.octo.ghe.com/')), { hostname: 'octo.ghe.com', enterpriseServer: false });
  assert.deepEqual(githubCliHost(new URL('https://GHE.Example.test/api/v3/')), { hostname: 'ghe.example.test', enterpriseServer: true });
  for (const url of ['http://api.github.com/', 'https://api.github.com:8443/', 'https://ghe.example.test/api/v4/', 'https://ghe.example.test/', 'https://github.com/api/v3/', 'https://u:p@api.github.com/']) {
    assert.equal(githubCliHost(new URL(url)), undefined, url);
  }
});

test('gh runs with a constructed environment: no inherited tokens, hosts, pagers, debug or prompts', () => {
  const inherited = {
    HOME: '/home/test', PATH: '/attacker/bin:/usr/bin', GH_TOKEN: 'inherited-gh', GITHUB_TOKEN: 'inherited-github', GH_ENTERPRISE_TOKEN: 'inherited-ghe',
    GITHUB_ENTERPRISE_TOKEN: 'x', GH_HOST: 'evil.example', GH_DEBUG: 'api', DEBUG: '1', GH_PAGER: 'less', PAGER: 'less', GH_EDITOR: 'vim',
    BROWSER: 'open', GH_REPO: 'evil/repo', NODE_OPTIONS: '--require evil', HTTPS_PROXY: 'http://proxy.example:3128', GH_CONFIG_DIR: '/home/test/.config/gh',
  };
  const env = githubCliEnvironment({ untrustedDirectories: [], env: inherited, platform: 'linux' }, github);
  for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST', 'GH_DEBUG', 'DEBUG', 'GH_PAGER', 'PAGER', 'GH_EDITOR', 'BROWSER', 'GH_REPO', 'NODE_OPTIONS']) {
    assert.equal(env[name], undefined, name);
  }
  assert.equal(env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin', 'gh never inherits a caller-controlled PATH');
  assert.equal(env.GH_PROMPT_DISABLED, '1');
  assert.equal(env.NO_COLOR, '1');
  assert.equal(env.HTTPS_PROXY, 'http://proxy.example:3128', 'operator proxy settings are kept');
  assert.equal(env.GH_CONFIG_DIR, '/home/test/.config/gh', "gh's own login location is kept");
  assert.equal(githubCliEnvironment({ untrustedDirectories: [], env: inherited }, github, 'explicit').GH_TOKEN, 'explicit');
  const enterprise = githubCliEnvironment({ untrustedDirectories: [], env: inherited }, { hostname: 'ghe.example.test', enterpriseServer: true }, 'explicit');
  assert.equal(enterprise.GH_ENTERPRISE_TOKEN, 'explicit');
  assert.equal(enterprise.GH_TOKEN, undefined);
});

test('gh discovery: absent, restricted desktop PATH, relative entries, configured paths', { skip: posix ? false : 'POSIX executable bits' }, async t => {
  const dir = await directory(t, 'discovery');
  assert.deepEqual(await locateGithubCli({ untrustedDirectories: [], env: { PATH: '' }, searchDirectories: [] }), { state: 'absent', searched: 0 });
  const bin = path.join(dir, 'bin');
  await mkdir(bin);
  const gh = await fakeGhScript(bin, '');
  // A desktop MCP host often starts servers with a minimal PATH (such as /usr/bin:/bin) that has no gh; well-known
  // install directories are still searched. An empty directory stands in for it: CI images ship gh in /usr/bin.
  const restricted = path.join(dir, 'restricted-path');
  await mkdir(restricted);
  assert.deepEqual(await locateGithubCli({ untrustedDirectories: [], env: { PATH: restricted }, searchDirectories: [bin] }), { state: 'found', executable: gh, source: 'search' });
  // Relative PATH entries (including the empty one that means ".") are never searched.
  const previous = process.cwd();
  process.chdir(dir);
  try {
    assert.equal((await locateGithubCli({ untrustedDirectories: [], env: { PATH: `bin::.` }, searchDirectories: [] })).state, 'absent');
  } finally { process.chdir(previous); }
  assert.deepEqual(await locateGithubCli({ untrustedDirectories: [], configuredPath: gh, searchDirectories: [] }), { state: 'found', executable: gh, source: 'configured' });
  await assert.rejects(locateGithubCli({ untrustedDirectories: [], configuredPath: 'bin/gh' }), code('INVALID_CONFIG'));
  await assert.rejects(locateGithubCli({ untrustedDirectories: [], configuredPath: path.join(dir, 'nope') }), code('INVALID_CONFIG'));
});

test('gh inside an approved root, project or writable by others is never run', { skip: posix ? false : 'POSIX permission bits' }, async t => {
  const dir = await directory(t, 'untrusted');
  const project = path.join(dir, 'project', 'node_modules', '.bin');
  await mkdir(project, { recursive: true });
  const planted = await fakeGhScript(project, '');
  await assert.rejects(locateGithubCli({ untrustedDirectories: [path.join(dir, 'project')], env: { PATH: project }, searchDirectories: [] }),
    (error: unknown) => code('ACCESS_DENIED')(error) && /not run/.test((error as Error).message));
  await assert.rejects(locateGithubCli({ untrustedDirectories: [path.join(dir, 'project')], configuredPath: planted }), code('ACCESS_DENIED'));
  // A symbolic link from a trusted directory into a project is judged by its target.
  const trusted = path.join(dir, 'trusted');
  await mkdir(trusted);
  await symlink(planted, path.join(trusted, 'gh'));
  await assert.rejects(locateGithubCli({ untrustedDirectories: [path.join(dir, 'project')], env: { PATH: trusted }, searchDirectories: [] }), code('ACCESS_DENIED'));
  const shared = path.join(dir, 'shared');
  await mkdir(shared);
  const writable = await fakeGhScript(shared, '');
  await chmod(writable, 0o777);
  await assert.rejects(locateGithubCli({ untrustedDirectories: [], env: { PATH: shared }, searchDirectories: [] }), code('ACCESS_DENIED'));
});

test('gh that exists but cannot run is an error, never absent; trust covers every directory above it', { skip: posix ? false : 'POSIX permission bits' }, async t => {
  const dir = await directory(t, 'trust');
  const only = (directory: string) => ({ untrustedDirectories: [], env: { PATH: directory }, searchDirectories: [] as string[] });
  const message = (pattern: RegExp, expected: string) => (error: unknown) => code(expected)(error) && pattern.test((error as Error).message);
  // Broken installations are reported, so a token never silently moves to the HTTP API.
  const dangling = path.join(dir, 'dangling');
  await mkdir(dangling);
  await symlink(path.join(dir, 'nowhere'), path.join(dangling, 'gh'));
  await assert.rejects(locateGithubCli(only(dangling)), message(/dangling/, 'NOT_SUPPORTED'));
  await assert.rejects(locateGithubCli({ untrustedDirectories: [], configuredPath: path.join(dangling, 'gh') }), code('NOT_SUPPORTED'));
  const folder = path.join(dir, 'folder');
  await mkdir(path.join(folder, 'gh'), { recursive: true });
  await assert.rejects(locateGithubCli(only(folder)), message(/not a regular file/, 'NOT_SUPPORTED'));
  const plain = path.join(dir, 'plain');
  await mkdir(plain);
  await writeFile(path.join(plain, 'gh'), '', { mode: 0o644 });
  await chmod(path.join(plain, 'gh'), 0o644);
  await assert.rejects(locateGithubCli(only(plain)), message(/not executable/, 'NOT_SUPPORTED'));
  // Like a shell, a usable gh later in PATH wins over a broken one, and the resolved program is what runs later.
  const good = path.join(dir, 'good');
  await mkdir(good);
  const gh = await fakeGhScript(good, '');
  assert.deepEqual(await locateGithubCli({ ...only(dangling), env: { PATH: `${dangling}:${good}` } }), { state: 'found', executable: gh, source: 'search' });
  const links = path.join(dir, 'links');
  await mkdir(links);
  await symlink(gh, path.join(links, 'gh'));
  assert.deepEqual(await locateGithubCli(only(links)), { state: 'found', executable: gh, source: 'search' });
  // A directory above gh that every user can write makes it replaceable; a sticky one such as /tmp does not.
  const open = path.join(dir, 'open');
  const openBin = path.join(open, 'bin');
  await mkdir(openBin, { recursive: true });
  await fakeGhScript(openBin, '');
  await chmod(open, 0o777);
  await assert.rejects(locateGithubCli(only(openBin)), message(/other users can modify/, 'ACCESS_DENIED'));
  await chmod(open, 0o1777);
  assert.equal((await locateGithubCli(only(openBin))).state, 'found');
  await chmod(open, 0o755);
  // A link in a directory others can write could be re-pointed later, even though its current target is safe.
  const swap = path.join(dir, 'swap');
  await mkdir(swap);
  await symlink(gh, path.join(swap, 'gh'));
  await chmod(swap, 0o777);
  await assert.rejects(locateGithubCli(only(swap)), code('ACCESS_DENIED'));
  await chmod(swap, 0o755);
});

test('a real gh subprocess gets fixed arguments, stdin bodies, a clean environment and the home directory', { skip: posix ? false : 'POSIX shebang executable' }, async t => {
  const dir = await directory(t, 'subprocess');
  const record = path.join(dir, 'record.json');
  const gh = await fakeGhScript(dir, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('gh version 2.107.0 (2026-11-01)\\n'); process.exit(0); }
if (args[0] === 'auth') process.exit(0);
const input = args.includes('--input') ? fs.readFileSync(0, 'utf8') : '';
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args, cwd: process.cwd(), env: process.env, input }));
process.stdout.write('HTTP/2.0 201 Created\\r\\nContent-Type: application/json\\r\\n\\r\\n{"sha":"' + 'a'.repeat(40) + '"}');
`);
  const policy = { untrustedDirectories: [], env: { HOME: os.homedir(), GH_TOKEN: 'inherited-token', PATH: '/usr/bin:/bin', SHELL: '/bin/sh' } };
  assert.equal(await githubCliVersion(gh, policy), '2.107.0');
  await githubCliAuthStatus(gh, policy, github, undefined);
  const body = Buffer.from(JSON.stringify({ content: Buffer.from('$(touch pwned); `id`').toString('base64'), encoding: 'base64' }));
  const response = await githubCliRequest(gh, policy, github, 'explicit-token-value', {
    method: 'POST', path: 'repos/o/r/git/blobs', accept: 'application/vnd.github+json', apiVersion: '2022-11-28', body, maxBytes: 4096, timeoutMs: 10_000,
  });
  assert.equal(response.status, 201);
  const seen = JSON.parse(await readFile(record, 'utf8')) as { args: string[]; cwd: string; env: Record<string, string>; input: string };
  assert.deepEqual(seen.args, ['api', '--hostname', 'github.com', '--method', 'POST', '--include', '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28', '-H', 'Content-Type: application/json', '--input', '-', '--', 'repos/o/r/git/blobs']);
  assert.equal(seen.input, body.toString(), 'the request body arrives only on stdin');
  assert.equal(seen.env.GH_TOKEN, 'explicit-token-value');
  assert.equal(seen.env.SHELL, undefined);
  assert.equal(await realpath(seen.cwd), await realpath(os.homedir()), 'gh never runs inside a project directory');
  assert(!seen.args.join(' ').includes('explicit-token-value'), 'no secret in the argument vector');
  await assert.rejects(readFile(path.join(dir, 'pwned')), { code: 'ENOENT' });
});

test('helper subprocesses are bounded: deadline, output limit and cancellation all stop the child', { skip: posix ? false : 'POSIX shebang executable' }, async t => {
  const dir = await directory(t, 'bounds');
  const sleeper = await fakeGhScript(dir, 'setInterval(() => {}, 1000);');
  const started = Date.now();
  await assert.rejects(runHelper(sleeper, [], { env: {}, timeoutMs: 200, maxStdout: 1024 }), code('IO_ERROR'));
  assert(Date.now() - started < 5_000);
  const noisy = path.join(dir, 'noisy');
  await writeFile(noisy, `#!${process.execPath}\nprocess.stdout.write('x'.repeat(1 << 20)); setInterval(() => {}, 1000);\n`, { mode: 0o755 });
  await assert.rejects(runHelper(noisy, [], { env: {}, timeoutMs: 10_000, maxStdout: 1024 }), code('LIMIT_EXCEEDED'));
  const controller = new AbortController();
  const pending = runHelper(sleeper, [], { env: {}, timeoutMs: 10_000, maxStdout: 1024, signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, code('CANCELLED'));
  await assert.rejects(runHelper(path.join(dir, 'missing'), [], { env: {}, timeoutMs: 1000, maxStdout: 10 }), code('NOT_SUPPORTED'));
});
