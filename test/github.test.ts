import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RemoteError } from '../src/errors.js';
import { connectGithub } from '../src/remote/github.js';
import type { GithubDefinition, PartialCommitError, RemoteLimits } from '../src/remote/types.js';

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
  const remote = await connectGithub({ ...definition, apiUrl: 'https://github.example.invalid/api/v3' }, credential, limits, { fetch: fake.fetch });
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
  const remote = await connectGithub({ ...definition, prefix: 'project/' }, credential, limits, { fetch: fake.fetch });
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
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch });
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
    const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch });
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
    const remote = await connectGithub(definition, credential, { ...limits, maxFiles: scenario.maximum ?? limits.maxFiles }, { fetch: fake.fetch });
    await assert.rejects(remote.list(), code(scenario.error));
    assert.equal(fake.requests.filter(request => request.method !== 'GET').length, 0);
    await remote.close();
  }
});

test('GitHub read caps and blob hashes reject oversized or inconsistent response bytes', async () => {
  for (const oversized of [false, true]) {
    const fake = new FakeGithub();
    const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch });
    await remote.list();
    fake.hook = request => request.url.pathname.includes('/blobs/')
      ? new Response(oversized ? new Uint8Array(1_025) : 'wrong bytes') : undefined;
    await assert.rejects(remote.read('a.txt'), code(oversized ? 'LIMIT_EXCEEDED' : 'IO_ERROR'));
    await remote.close();
  }
});

test('GitHub rejects unsafe transport configuration and does not follow redirect responses', async () => {
  const fake = new FakeGithub();
  await assert.rejects(connectGithub({ ...definition, apiUrl: 'http://github.example.invalid' }, credential, limits, { fetch: fake.fetch }), code('INVALID_CONFIG'));
  await assert.rejects(connectGithub({ ...definition, apiUrl: 'https://user:secret@github.example.invalid' }, credential, limits, { fetch: fake.fetch }), code('INVALID_CONFIG'));
  await assert.rejects(connectGithub({ ...definition, branch: '../other' }, credential, limits, { fetch: fake.fetch }), code('INVALID_CONFIG'));
  fake.hook = () => new Response(TOKEN, { status: 302, headers: { Location: 'https://untrusted.example.invalid' } });
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch });
  await assert.rejects(remote.list(), code('NOT_SUPPORTED'));
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0]?.redirect, 'error');
  await remote.close();
});

test('GitHub reports empty or inaccessible initial branches and sanitizes provider failures', async () => {
  for (const status of [404, 403, 500]) {
    const fake = new FakeGithub();
    fake.hook = () => json({ message: `${TOKEN} https://user:secret@provider` }, status);
    const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch });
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
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch });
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
  const remote = await connectGithub(definition, credential, limits, { fetch: fake.fetch });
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
  const remote = await connectGithub(definition, credential, { ...limits, timeoutMs: 20 }, { fetch: fakeFetch });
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
