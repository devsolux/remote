import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RemoteError } from '../src/errors.js';
import { connectGithub, selectGithubTransport } from '../src/remote/github.js';
import { githubCliRequest, parseIncludedResponse, type GithubCliPolicy } from '../src/remote/github-cli.js';
import type { GithubDefinition, PartialCommitError, RemoteLimits } from '../src/remote/types.js';
import type { HelperResult, HelperRunner } from '../src/subprocess.js';

const HEAD = '1'.repeat(40);
const OTHER_HEAD = '2'.repeat(40);
const ROOT_TREE = '3'.repeat(40);
const PREFIX_TREE = '4'.repeat(40);
const NEW_TREE = '5'.repeat(40);
const NEW_COMMIT = '6'.repeat(40);
const TOKEN = 'test-token-never-returned';
const definition: GithubDefinition = { type: 'github', owner: 'devsolux', repo: 'sample', branch: 'main', credential: 'github-test' };
const credential = { type: 'github' as const, token: TOKEN };
const limits: RemoteLimits = { maxFiles: 5, maxFileBytes: 1_024, maxTotalBytes: 4_096, timeoutMs: 1_000 };
// No GitHub CLI anywhere: auto transport selection must fall back to the original HTTP API.
const noGh = { untrustedDirectories: [], env: { PATH: '' }, searchDirectories: [] };
const code = (expected: string) => (error: unknown) => error instanceof RemoteError && error.code === expected;
const hash = (data: Buffer) => createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

interface RecordedRequest { url: URL; method: string; headers: Headers; body: Record<string, unknown> | undefined; redirect: RequestRedirect | undefined }
interface Entry { path: string; data: Buffer; mode?: string; type?: string }

class FakeGithub {
  readonly requests: RecordedRequest[] = [];
  head = HEAD;
  entries: Entry[] = [{ path: 'a.txt', data: Buffer.from('original') }, { path: 'run.sh', data: Buffer.from('echo ok\n'), mode: '100755' }];
  truncated = false;
  prefix = '';
  hook: ((request: RecordedRequest) => Response | undefined | Promise<Response | undefined>) | undefined;

  readonly fetch: typeof fetch = async (input, init) => {
    const request: RecordedRequest = {
      url: new URL(String(input)), method: init?.method ?? 'GET', headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined,
      redirect: init?.redirect,
    };
    this.requests.push(request);
    const intercept = await this.hook?.(request);
    if (intercept) return intercept;
    const route = request.url.pathname.split('/git/')[1];
    if (request.method === 'GET' && route === 'ref/heads/main') return json({ ref: 'refs/heads/main', object: { type: 'commit', sha: this.head } });
    if (request.method === 'GET' && route === `commits/${HEAD}`) return json({ sha: HEAD, tree: { sha: ROOT_TREE } });
    if (request.method === 'GET' && this.prefix && route === `trees/${ROOT_TREE}` && !request.url.search) {
      return json({ sha: ROOT_TREE, truncated: false, tree: [{ path: this.prefix, mode: '040000', type: 'tree', sha: PREFIX_TREE }] });
    }
    if (request.method === 'GET' && route === `trees/${this.prefix ? PREFIX_TREE : ROOT_TREE}` && request.url.searchParams.get('recursive') === '1') {
      return json({ sha: this.prefix ? PREFIX_TREE : ROOT_TREE, truncated: this.truncated,
        tree: this.entries.map(entry => ({ path: entry.path, mode: entry.mode ?? '100644', type: entry.type ?? 'blob', size: entry.data.length, sha: hash(entry.data) })),
      });
    }
    if (request.method === 'GET' && route?.startsWith('blobs/')) {
      const entry = this.entries.find(candidate => hash(candidate.data) === route.slice('blobs/'.length));
      assert.ok(entry, 'a read must address an existing pinned blob SHA');
      assert.equal(request.headers.get('accept'), 'application/vnd.github.raw+json');
      return new Response(new Uint8Array(entry.data));
    }
    if (request.method === 'POST' && route === 'blobs') {
      assert.equal(request.body?.encoding, 'base64');
      return json({ sha: hash(Buffer.from(String(request.body?.content), 'base64')) }, 201);
    }
    if (request.method === 'POST' && route === 'trees') return json({ sha: NEW_TREE }, 201);
    if (request.method === 'POST' && route === 'commits') return json({ sha: NEW_COMMIT }, 201);
    if (request.method === 'PATCH' && route === 'refs/heads/main') {
      assert.equal(request.body?.force, false);
      if (this.head !== HEAD) return json({ message: TOKEN }, 409);
      this.head = String(request.body?.sha);
      return json({ ref: 'refs/heads/main', object: { type: 'commit', sha: this.head } });
    }
    assert.fail(`Unexpected fake GitHub request: ${request.method} ${route}`);
  };
}

test('GitHub snapshots branch and blobs, reads pinned content, and confines token-bearing requests', async t => {
  const fake = new FakeGithub();
  const remote = await connectGithub({ ...definition, apiUrl: 'https://github.example.invalid/api/v3' }, credential, limits, { fetch: fake.fetch, cli: noGh });
  t.after(() => remote.close());
  const listing = await remote.list();
  assert.equal(listing.revision, HEAD);
  assert.equal(listing.files.length, 2);
  assert.deepEqual(remote.capabilities, { conditionalWrites: false, atomicBatch: true });
  fake.head = OTHER_HEAD;
  assert.deepEqual(await remote.read('a.txt'), { data: Buffer.from('original'), revision: hash(Buffer.from('original')) });
  assert.equal(fake.requests.filter(request => request.url.pathname.includes('/ref/')).length, 1, 'reads remain on the pinned snapshot');
  for (const request of fake.requests) {
    assert.equal(request.url.origin, 'https://github.example.invalid');
    assert.ok(request.url.pathname.startsWith('/api/v3/repos/devsolux/sample/git/'));
    assert.equal(request.headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.equal(request.redirect, 'error');
  }
});

test('GitHub creates one atomic commit preserving the base tree, configured prefix, and executable mode', async t => {
  const fake = new FakeGithub();
  fake.prefix = 'project';
  const remote = await connectGithub({ ...definition, prefix: 'project/' }, credential, limits, { fetch: fake.fetch, cli: noGh });
  t.after(() => remote.close());
  await remote.list();
  const result = await remote.commit([
    { path: 'run.sh', data: Buffer.from('echo changed\n'), expectedRevision: hash(Buffer.from('echo ok\n')) },
    { path: 'nested/new.bin', data: Buffer.from([0, 255]), expectedRevision: null },
  ], { expectedRevision: HEAD, message: 'Update two files' });
  assert.deepEqual(result, { writtenPaths: ['run.sh', 'nested/new.bin'], revision: NEW_COMMIT });
  const tree = fake.requests.find(request => request.method === 'POST' && request.url.pathname.endsWith('/trees'));
  assert.equal(tree?.body?.base_tree, ROOT_TREE);
  assert.deepEqual(tree?.body?.tree, [
    { path: 'project/run.sh', mode: '100755', type: 'blob', sha: hash(Buffer.from('echo changed\n')) },
    { path: 'project/nested/new.bin', mode: '100644', type: 'blob', sha: hash(Buffer.from([0, 255])) },
  ]);
  const commit = fake.requests.filter(request => request.method === 'POST' && request.url.pathname.endsWith('/commits'));
  assert.equal(commit.length, 1);
  assert.deepEqual(commit[0]?.body, { message: 'Update two files', tree: NEW_TREE, parents: [HEAD] });
  const patches = fake.requests.filter(request => request.method === 'PATCH');
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0]?.body, { sha: NEW_COMMIT, force: false });
});

test('GitHub refuses stale branch and file revisions before creating remote objects', async t => {
  const fake = new FakeGithub();
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh });
  t.after(() => remote.close());
  await remote.list();
  const change = { path: 'a.txt', data: Buffer.from('edited'), expectedRevision: hash(Buffer.from('original')) };
  await assert.rejects(remote.commit([change], { expectedRevision: OTHER_HEAD }), code('CONFLICT'));
  await assert.rejects(remote.commit([{ ...change, expectedRevision: null }], { expectedRevision: HEAD }), code('CONFLICT'));
  fake.head = OTHER_HEAD;
  await assert.rejects(remote.commit([change], { expectedRevision: HEAD }), code('CONFLICT'));
  assert.equal(fake.requests.filter(request => request.method !== 'GET').length, 0);
});

test('GitHub rechecks the branch after object creation and rejects a non-fast-forward update race', async () => {
  for (const raceAtPatch of [false, true]) {
    const fake = new FakeGithub();
    fake.hook = request => {
      if ((!raceAtPatch && request.method === 'POST' && request.url.pathname.endsWith('/commits')) || (raceAtPatch && request.method === 'PATCH')) fake.head = OTHER_HEAD;
      return undefined;
    };
    const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh });
    await remote.list();
    await assert.rejects(remote.commit([{ path: 'a.txt', data: Buffer.from('edited'), expectedRevision: hash(Buffer.from('original')) }], { expectedRevision: HEAD }), code('CONFLICT'));
    assert.equal(fake.head, OTHER_HEAD);
    assert.equal(fake.requests.filter(request => request.method === 'PATCH').length, raceAtPatch ? 1 : 0);
    await remote.close();
  }
});

test('GitHub refuses truncated trees, symlinks, submodules, unsafe paths, and excessive file counts', async () => {
  const scenarios: Array<{ entries?: Entry[]; truncated?: boolean; maximum?: number; error: string }> = [
    { truncated: true, error: 'LIMIT_EXCEEDED' },
    { entries: [{ path: 'link', data: Buffer.from('target'), mode: '120000' }], error: 'NOT_SUPPORTED' },
    { entries: [{ path: 'module', data: Buffer.alloc(0), mode: '160000', type: 'commit' }], error: 'NOT_SUPPORTED' },
    { entries: [{ path: '../outside', data: Buffer.from('bad') }], error: 'INVALID_ARGUMENT' },
    { maximum: 1, error: 'LIMIT_EXCEEDED' },
  ];
  for (const scenario of scenarios) {
    const fake = new FakeGithub();
    if (scenario.entries) fake.entries = scenario.entries;
    fake.truncated = scenario.truncated ?? false;
    const remote = await connectGithub(definition, credential, { ...limits, maxFiles: scenario.maximum ?? limits.maxFiles }, { fetch: fake.fetch, cli: noGh });
    await assert.rejects(remote.list(), code(scenario.error));
    assert.equal(fake.requests.filter(request => request.method !== 'GET').length, 0);
    await remote.close();
  }
});

test('GitHub read caps and blob hashes reject oversized or inconsistent response bytes', async () => {
  for (const oversized of [false, true]) {
    const fake = new FakeGithub();
    const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh });
    await remote.list();
    fake.hook = request => request.url.pathname.includes('/blobs/')
      ? new Response(oversized ? new Uint8Array(1_025) : 'wrong bytes') : undefined;
    await assert.rejects(remote.read('a.txt'), code(oversized ? 'LIMIT_EXCEEDED' : 'IO_ERROR'));
    await remote.close();
  }
});

test('GitHub rejects unsafe transport configuration and does not follow redirect responses', async () => {
  const fake = new FakeGithub();
  await assert.rejects(connectGithub({ ...definition, apiUrl: 'http://github.example.invalid' }, credential, limits, { fetch: fake.fetch, cli: noGh }), code('INVALID_CONFIG'));
  await assert.rejects(connectGithub({ ...definition, apiUrl: 'https://user:secret@github.example.invalid' }, credential, limits, { fetch: fake.fetch, cli: noGh }), code('INVALID_CONFIG'));
  await assert.rejects(connectGithub({ ...definition, branch: '../other' }, credential, limits, { fetch: fake.fetch, cli: noGh }), code('INVALID_CONFIG'));
  fake.hook = () => new Response(TOKEN, { status: 302, headers: { Location: 'https://untrusted.example.invalid' } });
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh });
  await assert.rejects(remote.list(), code('NOT_SUPPORTED'));
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0]?.redirect, 'error');
  await remote.close();
});

test('GitHub reports empty or inaccessible initial branches and sanitizes provider failures', async () => {
  for (const status of [404, 403, 500]) {
    const fake = new FakeGithub();
    fake.hook = () => json({ message: `${TOKEN} https://user:secret@provider` }, status);
    const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh });
    await assert.rejects(remote.list(), error => {
      assert.ok(error instanceof RemoteError);
      assert.equal(error.code, status === 404 ? 'NOT_SUPPORTED' : status === 403 ? 'ACCESS_DENIED' : 'IO_ERROR');
      assert.ok(!error.message.includes(TOKEN));
      assert.ok(!error.message.includes('secret@'));
      return true;
    });
    await remote.close();
  }
});

test('GitHub validates the entire batch before any object creation', async t => {
  const fake = new FakeGithub();
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh });
  t.after(() => remote.close());
  await remote.list();
  await assert.rejects(remote.commit([
    { path: 'ok', data: Buffer.from('x'), expectedRevision: null },
    { path: 'bad/../escape', data: Buffer.from('x'), expectedRevision: null },
  ], { expectedRevision: HEAD }), code('INVALID_ARGUMENT'));
  await assert.rejects(remote.commit([{ path: 'too-large', data: Buffer.alloc(1_025), expectedRevision: null }], { expectedRevision: HEAD }), code('LIMIT_EXCEEDED'));
  await assert.rejects(remote.commit([
    { path: 'parent', data: Buffer.from('x'), expectedRevision: null },
    { path: 'parent/file', data: Buffer.from('y'), expectedRevision: null },
  ], { expectedRevision: HEAD }), code('CONFLICT'));
  assert.equal(fake.requests.filter(request => request.method !== 'GET').length, 0);
});

test('GitHub preserves atomic-update uncertainty when the ref response is lost', async t => {
  const fake = new FakeGithub();
  fake.hook = request => { if (request.method === 'PATCH') throw new Error(`socket reset ${TOKEN}`); return undefined; };
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh });
  t.after(() => remote.close());
  await remote.list();
  await assert.rejects(remote.commit([{ path: 'a.txt', data: Buffer.from('new'), expectedRevision: hash(Buffer.from('original')) }], { expectedRevision: HEAD }), error => {
    assert.ok(error instanceof RemoteError);
    const progress = error as RemoteError & PartialCommitError;
    assert.deepEqual(progress.writtenPaths, []);
    assert.equal(progress.uncertainPath, 'a.txt');
    assert.match(error.message, /whole atomic branch update may have applied/);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
});

test('GitHub deadlines, request cancellation, and closing abort outstanding work', async () => {
  const fakeFetch: typeof fetch = async () => new Promise(() => {});
  const remote = await connectGithub(definition, credential, { ...limits, timeoutMs: 20 }, { fetch: fakeFetch, cli: noGh });
  await assert.rejects(remote.list(), code('IO_ERROR'));
  const controller = new AbortController();
  const cancelled = remote.list(controller.signal);
  controller.abort();
  await assert.rejects(cancelled, code('CANCELLED'));
  const pending = remote.list();
  await remote.close();
  await assert.rejects(pending, code('IO_ERROR'));
  await assert.rejects(remote.list(), code('IO_ERROR'));
});

// ---------------------------------------------------------------------------------------------------------------
// GitHub CLI transport: the same FakeGithub answers through a fake `gh api --include` runner, so both transports
// are checked against one provider model.

interface GhCall { args: readonly string[]; env: Readonly<Record<string, string>>; stdin: string | undefined }
interface GhOptions { version?: string; auth?: number; login?: { id: number; login: string }; failPatch?: boolean }

function included(status: number, headers: Iterable<[string, string]>, body: Buffer): HelperResult {
  const head = [`HTTP/2.0 ${status} X`, ...[...headers].map(([name, value]) => `${name}: ${value}`), '', ''].join('\r\n');
  return { code: status >= 400 ? 1 : 0, stdout: Buffer.concat([Buffer.from(head, 'latin1'), body]), stderr: status >= 400 ? `gh: HTTP ${status}` : '' };
}

function fakeGh(fake: FakeGithub, options: GhOptions = {}) {
  const calls: GhCall[] = [];
  const run: HelperRunner = async (_executable, args, helper) => {
    calls.push({ args, env: helper.env, stdin: helper.stdin === undefined ? undefined : helper.stdin.toString() });
    if (args[0] === '--version') return { code: 0, stdout: Buffer.from(`gh version ${options.version ?? '2.107.0'} (2026-11-01)\nhttps://github.com/cli/cli/releases/latest\n`), stderr: '' };
    if (args[0] === 'auth') return { code: options.auth ?? 0, stdout: Buffer.from('github.com\n  ✓ Logged in\n'), stderr: '' };
    assert.equal(args[0], 'api');
    const separator = args.indexOf('--');
    assert.equal(separator, args.length - 2, 'the API path is the only operand, after --');
    const apiPath = args[separator + 1]!;
    if (apiPath === 'user') return included(200, [], Buffer.from(JSON.stringify(options.login ?? { id: 1, login: 'octocat' })));
    const method = args[args.indexOf('--method') + 1]!;
    if (method === 'PATCH' && options.failPatch) throw new RemoteError('IO_ERROR', 'A helper program exceeded its time limit and was stopped.');
    const headers: Record<string, string> = {};
    args.forEach((value, index) => { if (value === '-H') { const [name, ...rest] = args[index + 1]!.split(': '); headers[name!] = rest.join(': '); } });
    const response = await fake.fetch(new URL(apiPath, 'https://api.github.com/'), { method, headers, ...(helper.stdin === undefined ? {} : { body: helper.stdin.toString() }) });
    const pairs: [string, string][] = []; response.headers.forEach((value, name) => pairs.push([name, value]));
    return included(response.status, pairs, Buffer.from(await response.arrayBuffer()));
  };
  return { calls, run };
}

// On Windows gh is trusted only under install locations named by the environment; the fake gh lives in the
// user's temporary directory, so tests that pass their own environment keep these two variables.
const windowsLocations: NodeJS.ProcessEnv = process.platform === 'win32' ? { LOCALAPPDATA: process.env.LOCALAPPDATA, USERPROFILE: process.env.USERPROFILE } : {};

async function ghExecutable(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote-fake-gh-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, process.platform === 'win32' ? 'gh.exe' : 'gh');
  await writeFile(file, '', { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

const route = (request: RecordedRequest) => `${request.method} ${request.url.pathname.split('/git/')[1]}${request.url.search}`;
const ghDefinition: GithubDefinition = { type: 'github', owner: 'devsolux', repo: 'sample', branch: 'main' };

test('GitHub CLI and HTTP transports are semantically identical for snapshot, binary reads and one atomic commit', async t => {
  const executable = await ghExecutable(t);
  const binary = Buffer.from([0, 255, 13, 10, 0x1b, 128, 0]);
  const outcomes = [];
  for (const kind of ['api', 'cli'] as const) {
    const fake = new FakeGithub();
    fake.entries.push({ path: 'image.bin', data: binary });
    const gh = fakeGh(fake);
    const remote = kind === 'api'
      ? await connectGithub(definition, credential, limits, { fetch: fake.fetch, cli: noGh })
      : await connectGithub(ghDefinition, undefined, limits, { fetch: () => assert.fail('no HTTP when gh is installed'), cli: { untrustedDirectories: [], configuredPath: executable, run: gh.run } });
    t.after(() => remote.close());
    const listing = await remote.list();
    const read = await remote.read('image.bin');
    const result = await remote.commit([
      { path: 'run.sh', data: Buffer.from('echo changed\n'), expectedRevision: hash(Buffer.from('echo ok\n')) },
      { path: 'new.bin', data: binary, expectedRevision: null },
    ], { expectedRevision: HEAD, message: 'Parity' });
    outcomes.push({ listing, read: read.data, result, requests: fake.requests.map(request => [route(request), request.body]), identity: remote.identity });
    if (kind === 'cli') {
      for (const call of gh.calls) {
        assert(!call.args.some(arg => arg.includes(TOKEN)));
        assert.equal(call.env.GH_TOKEN, undefined, 'gh uses its own login when no credential is configured');
        assert.equal(call.env.GH_PROMPT_DISABLED, '1');
      }
      assert.deepEqual(gh.calls.find(call => call.args[0] === 'auth')!.args, ['auth', 'status', '--hostname', 'github.com', '--active']);
      const blob = gh.calls.find(call => call.args.includes('POST') && call.args.at(-1)!.endsWith('/git/blobs'))!;
      assert.deepEqual(blob.args.slice(-4), ['--input', '-', '--', 'repos/devsolux/sample/git/blobs'], 'request bodies travel on stdin');
      assert.equal(JSON.parse(blob.stdin!).encoding, 'base64');
    }
  }
  const [api, cli] = outcomes;
  assert.deepEqual(cli!.listing, api!.listing);
  assert.deepEqual(cli!.read, binary);
  assert.deepEqual(cli!.read, api!.read);
  assert.deepEqual(cli!.result, api!.result);
  assert.deepEqual(cli!.requests, api!.requests, 'both transports issue the same Git database API calls with the same bodies');
  assert.match(api!.identity, /^github:api:https:\/\/api\.github\.com\/:/u);
  assert.equal(cli!.identity, 'github:cli:github.com:user:1:octocat');
});

test('GitHub CLI identities: a different gh account or an explicit token yields a different plan identity', async t => {
  const executable = await ghExecutable(t);
  const identities = [];
  for (const login of [{ id: 1, login: 'octocat' }, { id: 2, login: 'hubot' }]) {
    const gh = fakeGh(new FakeGithub(), { login });
    const remote = await connectGithub(ghDefinition, undefined, limits, { cli: { untrustedDirectories: [], configuredPath: executable, run: gh.run } });
    identities.push(remote.identity); await remote.close();
  }
  const gh = fakeGh(new FakeGithub());
  const remote = await connectGithub({ ...ghDefinition, credential: 'gh-token' }, credential, limits, { cli: { untrustedDirectories: [], configuredPath: executable, run: gh.run, env: { ...windowsLocations, GH_TOKEN: 'inherited-token', GITHUB_TOKEN: 'inherited', GH_HOST: 'evil.example', HOME: '/home/test' } } });
  identities.push(remote.identity); await remote.close();
  assert.equal(new Set(identities).size, 3);
  assert(!identities.some(identity => identity.includes(TOKEN)));
  assert(!gh.calls.some(call => call.args.includes('user')), 'an explicit token identifies itself without asking GitHub');
  for (const call of gh.calls.filter(item => item.args[0] !== '--version')) {
    assert.equal(call.env.GH_TOKEN, TOKEN, 'the configured token reaches only the gh child, through its documented variable');
    assert.equal(call.env.GITHUB_TOKEN, undefined);
    assert.equal(call.env.GH_HOST, undefined);
    assert(!call.args.some(arg => arg.includes(TOKEN)));
  }
});

test('GitHub Enterprise Server is addressed through gh with GH_ENTERPRISE_TOKEN for that host only', async t => {
  const executable = await ghExecutable(t);
  const gh = fakeGh(new FakeGithub());
  const enterprise = { ...ghDefinition, apiUrl: 'https://ghe.example.test/api/v3', credential: 'ghe' };
  const remote = await connectGithub(enterprise, credential, limits, { cli: { untrustedDirectories: [], configuredPath: executable, run: gh.run, env: { ...windowsLocations, GH_ENTERPRISE_TOKEN: 'inherited' } } });
  await remote.close();
  for (const call of gh.calls.filter(item => item.args[0] !== '--version')) {
    assert.equal(call.env.GH_ENTERPRISE_TOKEN, TOKEN);
    assert.equal(call.env.GH_TOKEN, undefined);
  }
  assert.deepEqual(gh.calls.find(call => call.args[0] === 'auth')!.args, ['auth', 'status', '--hostname', 'ghe.example.test', '--active']);
  const tenant = fakeGh(new FakeGithub());
  await (await connectGithub({ ...ghDefinition, apiUrl: 'https://api.acme.ghe.com' }, undefined, limits, { cli: { untrustedDirectories: [], configuredPath: executable, run: tenant.run } })).close();
  assert.deepEqual(tenant.calls.find(call => call.args[0] === 'auth')!.args, ['auth', 'status', '--hostname', 'acme.ghe.com', '--active']);
});

test('an installed but unusable gh fails with guidance and never falls back to the HTTP API', async t => {
  const failing = (label: string, options: GhOptions | HelperRunner, expected: string, pattern: RegExp, withToken = false) => async () => {
    const executable = await ghExecutable(t);
    let fetched = false;
    const run = typeof options === 'function' ? options : fakeGh(new FakeGithub(), options).run;
    await assert.rejects(connectGithub(withToken ? definition : ghDefinition, withToken ? credential : undefined, limits, {
      fetch: async () => { fetched = true; return json({}); }, cli: { untrustedDirectories: [], configuredPath: executable, run },
    }), (error: unknown) => error instanceof RemoteError && error.code === expected && pattern.test(error.message) && !error.message.includes(TOKEN), label);
    assert.equal(fetched, false, `${label}: no transport switch`);
  };
  await failing('unauthenticated', { auth: 1 }, 'ACCESS_DENIED', /gh auth login --hostname github\.com/)();
  await failing('rejected token', { auth: 1 }, 'ACCESS_DENIED', /configured credential/, true)();
  await failing('old', { version: '2.20.0' }, 'NOT_SUPPORTED', /too old.*2\.40\.0/)();
  await failing('broken status', { auth: 2 }, 'NOT_SUPPORTED', /authentication status/)();
  await failing('garbage version', async () => ({ code: 0, stdout: Buffer.from('not gh'), stderr: '' }), 'NOT_SUPPORTED', /usable version/)();
  await failing('cannot start', async () => { throw new RemoteError('NOT_SUPPORTED', 'A required helper program could not be started.'); }, 'NOT_SUPPORTED', /could not be run/)();
});

test('GitHub transport selection follows the fallback table exactly', async t => {
  const executable = await ghExecutable(t);
  const found = { untrustedDirectories: [], configuredPath: executable };
  const cases: [GithubDefinition, boolean, GithubCliPolicy, string][] = [
    [ghDefinition, false, found, 'cli'],
    [{ ...ghDefinition, credential: 'x' }, true, found, 'cli'],
    [{ ...ghDefinition, credential: 'x' }, true, noGh, 'api'],
    [{ ...ghDefinition, transport: 'api', credential: 'x' }, true, found, 'api'],
    [{ ...ghDefinition, apiUrl: 'https://git.example.test:8443/api/v3', credential: 'x' }, true, found, 'api'],
  ];
  for (const [candidate, hasCredential, policy, expected] of cases) {
    assert.equal((await selectGithubTransport(candidate, hasCredential, policy)).transport, expected, JSON.stringify(candidate));
  }
  await assert.rejects(selectGithubTransport(ghDefinition, false, noGh), (error: unknown) => error instanceof RemoteError && /cli\.github\.com/.test(error.message));
  await assert.rejects(selectGithubTransport({ ...ghDefinition, transport: 'cli' }, true, noGh), code('NOT_SUPPORTED'));
  await assert.rejects(selectGithubTransport({ ...ghDefinition, transport: 'api' }, false, found), code('INVALID_CONFIG'));
  await assert.rejects(selectGithubTransport({ ...ghDefinition, transport: 'cli', apiUrl: 'https://git.example.test:8443/api/v3' }, true, found), code('INVALID_CONFIG'));
  await assert.rejects(selectGithubTransport(ghDefinition, false, { untrustedDirectories: [], configuredPath: path.join(path.dirname(executable), 'missing-gh') }), code('INVALID_CONFIG'), 'a configured gh that is missing is an error, not a fallback');
});

test('GitHub CLI rate limits retry reads and object creation only; branch updates are never retried', async t => {
  const executable = await ghExecutable(t);
  const fake = new FakeGithub();
  let limited = 0;
  fake.hook = request => {
    if (request.method === 'GET' && route(request).startsWith('GET ref/') && limited++ === 0) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } });
    if (request.method === 'PATCH') return new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1' } });
    return undefined;
  };
  const gh = fakeGh(fake);
  const remote = await connectGithub(ghDefinition, undefined, limits, { cli: { untrustedDirectories: [], configuredPath: executable, run: gh.run } });
  t.after(() => remote.close());
  await remote.list();
  assert.equal(limited, 2, 'one rate-limited read was retried');
  await assert.rejects(remote.commit([{ path: 'a.txt', data: Buffer.from('new'), expectedRevision: hash(Buffer.from('original')) }], { expectedRevision: HEAD }),
    (error: unknown) => error instanceof RemoteError && /No branch update was retried/.test(error.message));
  assert.equal(fake.requests.filter(request => request.method === 'PATCH').length, 1);
  fake.hook = request => request.method === 'GET' ? new Response('{}', { status: 403 }) : undefined;
  await assert.rejects(remote.list(), code('ACCESS_DENIED'), 'a 403 without rate-limit headers is a permission failure');
});

test('GitHub CLI branch moves conflict, and a lost branch-update result stays uncertain without retry', async t => {
  const executable = await ghExecutable(t);
  const fake = new FakeGithub();
  const gh = fakeGh(fake, { failPatch: true });
  const remote = await connectGithub(ghDefinition, undefined, limits, { cli: { untrustedDirectories: [], configuredPath: executable, run: gh.run } });
  t.after(() => remote.close());
  await remote.list();
  const change = { path: 'a.txt', data: Buffer.from('new'), expectedRevision: hash(Buffer.from('original')) };
  await assert.rejects(remote.commit([change], { expectedRevision: HEAD }), (error: unknown) => {
    const progress = error as RemoteError & PartialCommitError;
    return error instanceof RemoteError && progress.uncertainPath === 'a.txt' && /may have applied/.test(error.message);
  });
  assert.equal(gh.calls.filter(call => call.args.includes('PATCH')).length, 1, 'an uncertain update is reported, never repeated');
  fake.head = OTHER_HEAD;
  await assert.rejects(remote.commit([change], { expectedRevision: HEAD }), code('CONFLICT'));
});

test('GitHub CLI requests refuse unexpected paths and malformed output', async () => {
  const host = { hostname: 'github.com', enterpriseServer: false };
  let called = 0;
  const policy: GithubCliPolicy = { untrustedDirectories: [], run: async () => { called++; return { code: 0, stdout: Buffer.from('not http'), stderr: '' }; } };
  const base = { method: 'GET' as const, accept: 'application/vnd.github+json', apiVersion: '2022-11-28', maxBytes: 1024, timeoutMs: 1000 };
  for (const bad of ['repos/o/r/git/../../user', '--hostname=evil.example', 'repos/o/r/contents/file', 'https://evil.example/repos/o/r/git/refs', 'repos/o/r/git/refs\nX: y', 'graphql']) {
    await assert.rejects(githubCliRequest('/usr/bin/gh', policy, host, undefined, { ...base, path: bad }), code('INVALID_ARGUMENT'), bad);
  }
  await assert.rejects(githubCliRequest('/usr/bin/gh', policy, host, undefined, { ...base, path: 'user', accept: 'text/html' }), code('INVALID_ARGUMENT'));
  assert.equal(called, 0, 'invalid requests never start gh');
  await assert.rejects(githubCliRequest('/usr/bin/gh', policy, host, undefined, { ...base, path: 'user' }), code('IO_ERROR'));
  const unauthenticated: GithubCliPolicy = { untrustedDirectories: [], run: async () => ({ code: 4, stdout: Buffer.alloc(0), stderr: 'To get started with GitHub CLI, please run:  gh auth login' }) };
  await assert.rejects(githubCliRequest('/usr/bin/gh', unauthenticated, host, undefined, { ...base, path: 'user' }), (error: unknown) => error instanceof RemoteError && error.code === 'ACCESS_DENIED' && /gh auth login --hostname github\.com/.test(error.message));
  const offline: GithubCliPolicy = { untrustedDirectories: [], run: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: 'dial tcp: lookup api.github.com: no such host' }) };
  await assert.rejects(githubCliRequest('/usr/bin/gh', offline, host, undefined, { ...base, path: 'user' }), (error: unknown) => error instanceof RemoteError && error.code === 'IO_ERROR' && /could not reach/.test(error.message));
  assert.equal(parseIncludedResponse(Buffer.from('HTTP/2.0 200 OK\r\nbad header\r\n\r\n')), undefined);
  assert.equal(parseIncludedResponse(Buffer.from('HTTP/2.0 200 OK\r\nx: y\r\n')), undefined, 'a response without the header terminator is incomplete');
  assert.deepEqual(parseIncludedResponse(Buffer.from('HTTP/1.1 204 No Content\r\n\r\n'))?.status, 204);
});
