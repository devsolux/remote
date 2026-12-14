import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateRemoteDefinition } from '../src/config.js';
import { RemoteError } from '../src/errors.js';
import { connectGithub } from '../src/remote/github.js';
import type { GithubReleaseDefinition, PartialCommitError, RemoteLimits } from '../src/remote/types.js';
import type { HelperResult, HelperRunner } from '../src/subprocess.js';

const TOKEN = 'release-test-token-never-returned';
const credential = { type: 'github' as const, token: TOKEN };
const limits: RemoteLimits = { maxFiles: 10, maxFileBytes: 4_096, maxTotalBytes: 16_384, timeoutMs: 2_000 };
const noGh = { untrustedDirectories: [], env: { PATH: '' }, searchDirectories: [] };
const release: GithubReleaseDefinition = { type: 'github', deploy: 'release', owner: 'devsolux', repo: 'sample', tag: 'v1.2.0', credential: 'github-test' };
const ghRelease: GithubReleaseDefinition = { type: 'github', deploy: 'release', owner: 'devsolux', repo: 'sample', tag: 'v1.2.0' };
const code = (expected: string) => (error: unknown) => error instanceof RemoteError && error.code === expected;
const digest = (data: Buffer) => `sha256:${createHash('sha256').update(data).digest('hex')}`;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const STORAGE = 'https://release-assets.example.test';

interface Recorded { url: URL; method: string; headers: Headers; body: Buffer | undefined }
interface FakeAsset { id: number; name: string; data: Buffer; state: string; digest: boolean }
interface FakeRelease { id: number; tag: string; draft: boolean; assets: FakeAsset[]; body?: string; name?: string; target?: string; prerelease?: boolean }

/** A model of GitHub's release endpoints: tag lookup, release list, assets, uploads, signed downloads. */
class FakeReleases {
  readonly requests: Recorded[] = [];
  releases: FakeRelease[] = [];
  private next = 100;
  hook: ((request: Recorded) => Response | undefined | Promise<Response | undefined>) | undefined;
  storageLocation = (asset: FakeAsset) => `${STORAGE}/${asset.id}?signature=fixture`;

  constructor(published = true) {
    if (published) this.releases.push({ id: 1, tag: 'v1.2.0', draft: false, assets: [this.asset('app.zip', Buffer.from([0, 1, 2, 255, 10, 13])), this.asset('notes.txt', Buffer.from('notes v1\n'))] });
  }

  asset(name: string, data: Buffer, state = 'uploaded'): FakeAsset { return { id: ++this.next, name, data, state, digest: true }; }
  find(name: string): FakeAsset | undefined { return this.releases.flatMap(item => item.assets).find(asset => asset.name === name); }
  private describe(asset: FakeAsset) {
    return { id: asset.id, name: asset.name, size: asset.data.length, state: asset.state, ...(asset.digest ? { digest: digest(asset.data) } : {}), browser_download_url: 'https://github.com/never-used' };
  }
  private owner(assetId: number) { return this.releases.find(item => item.assets.some(asset => asset.id === assetId)); }

  readonly fetch: typeof fetch = async (input, init) => {
    const raw = init?.body;
    const request: Recorded = {
      url: new URL(String(input)), method: init?.method ?? 'GET', headers: new Headers(init?.headers),
      body: raw === undefined || raw === null ? undefined : Buffer.from(typeof raw === 'string' ? raw : raw as Uint8Array),
    };
    this.requests.push(request);
    const intercept = await this.hook?.(request);
    if (intercept) return intercept;
    const { url, method } = request;
    if (url.origin === STORAGE) {
      assert.equal(request.headers.get('authorization'), null, 'the signed storage URL never receives the token');
      const asset = this.releases.flatMap(item => item.assets).find(candidate => String(candidate.id) === url.pathname.slice(1));
      return asset ? new Response(new Uint8Array(asset.data)) : new Response(null, { status: 404 });
    }
    assert.match(request.headers.get('authorization') ?? '', /^Bearer /u);
    if (url.origin === 'https://uploads.github.com') {
      const match = /^\/repos\/devsolux\/sample\/releases\/(\d+)\/assets$/u.exec(url.pathname);
      assert.ok(match && method === 'POST', `unexpected upload ${method} ${url.pathname}`);
      assert.equal(request.headers.get('content-type'), 'application/octet-stream');
      const target = this.releases.find(item => item.id === Number(match[1]));
      if (!target) return json({}, 404);
      const name = url.searchParams.get('name')!;
      if (target.assets.some(asset => asset.name === name)) return json({ message: TOKEN }, 422);
      const asset = this.asset(name, request.body ?? Buffer.alloc(0));
      target.assets.push(asset);
      return json(this.describe(asset), 201);
    }
    assert.equal(url.origin, 'https://api.github.com');
    const route = url.pathname.replace(/^\/repos\/devsolux\/sample\//u, '') + url.search;
    let match: RegExpExecArray | null;
    if (method === 'GET' && (match = /^releases\/tags\/(.+)$/u.exec(route))) {
      const found = this.releases.find(item => !item.draft && item.tag === decodeURIComponent(match![1]!));
      return found ? json({ id: found.id, tag_name: found.tag, draft: false }) : json({ message: 'Not Found' }, 404);
    }
    if (method === 'GET' && (match = /^releases\?per_page=100&page=(\d+)$/u.exec(route))) {
      const page = Number(match[1]);
      return json(this.releases.slice((page - 1) * 100, page * 100).map(item => ({ id: item.id, tag_name: item.tag, draft: item.draft })));
    }
    if (method === 'GET' && (match = /^releases\/(\d+)\/assets\?per_page=100&page=(\d+)$/u.exec(route))) {
      const target = this.releases.find(item => item.id === Number(match![1]));
      return target ? json(target.assets.slice((Number(match[2]) - 1) * 100, Number(match[2]) * 100).map(asset => this.describe(asset))) : json({}, 404);
    }
    if ((match = /^releases\/assets\/(\d+)$/u.exec(route))) {
      const assetId = Number(match[1]);
      const owner = this.owner(assetId);
      const asset = owner?.assets.find(candidate => candidate.id === assetId);
      if (!owner || !asset) return method === 'DELETE' ? new Response(null, { status: 404 }) : json({ message: 'Not Found' }, 404);
      if (method === 'GET' && request.headers.get('accept') === 'application/octet-stream') return new Response(null, { status: 302, headers: { Location: this.storageLocation(asset) } });
      if (method === 'GET') return json(this.describe(asset));
      if (method === 'DELETE') { owner.assets = owner.assets.filter(candidate => candidate !== asset); return new Response(null, { status: 204 }); }
      if (method === 'PATCH') {
        const name = String(JSON.parse(request.body!.toString()).name);
        if (owner.assets.some(candidate => candidate.name === name && candidate !== asset)) return json({}, 422);
        asset.name = name;
        return json(this.describe(asset));
      }
    }
    if (method === 'POST' && route === 'releases') {
      const body = JSON.parse(request.body!.toString()) as { tag_name: string; name: string; body: string; draft: boolean; prerelease: boolean; target_commitish?: string };
      const created: FakeRelease = { id: ++this.next, tag: body.tag_name, draft: body.draft, assets: [], body: body.body, name: body.name, prerelease: body.prerelease, ...(body.target_commitish ? { target: body.target_commitish } : {}) };
      this.releases.unshift(created);
      return json({ id: created.id, tag_name: created.tag, draft: created.draft }, 201);
    }
    assert.fail(`Unexpected fake GitHub request: ${method} ${url.href}`);
  };
}

function included(status: number, headers: Iterable<[string, string]>, body: Buffer): HelperResult {
  const head = [`HTTP/2.0 ${status} X`, ...[...headers].map(([name, value]) => `${name}: ${value}`), '', ''].join('\r\n');
  return { code: status >= 400 ? 1 : 0, stdout: Buffer.concat([Buffer.from(head, 'latin1'), body]), stderr: status >= 400 ? `gh: HTTP ${status}` : '' };
}

/** `gh api --include` over the same model. Like gh, it follows the download redirect without its login. */
function fakeGh(fake: FakeReleases) {
  const calls: { args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
  const run: HelperRunner = async (_executable, args, helper) => {
    calls.push({ args, env: helper.env });
    if (args[0] === '--version') return { code: 0, stdout: Buffer.from('gh version 2.107.0 (2026-11-01)\n'), stderr: '' };
    if (args[0] === 'auth') return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
    const operand = args.at(-1)!;
    assert.equal(args.at(-2), '--');
    if (operand === 'user') return included(200, [], Buffer.from(JSON.stringify({ id: 7, login: 'octocat' })));
    const method = args[args.indexOf('--method') + 1]!;
    const headers: Record<string, string> = { Authorization: 'Bearer gh-own-login' };
    args.forEach((value, index) => { if (value === '-H') { const [name, ...rest] = args[index + 1]!.split(': '); headers[name!] = rest.join(': '); } });
    const url = new URL(operand, 'https://api.github.com/');
    let response = await fake.fetch(url, { method, headers, ...(helper.stdin === undefined ? {} : { body: headers['Content-Type'] === 'application/octet-stream' ? new Uint8Array(Buffer.from(helper.stdin)) : helper.stdin.toString() }) });
    if (response.status === 302) response = await fake.fetch(new URL(response.headers.get('location')!), { method: 'GET', headers: { Accept: headers.Accept! } });
    const pairs: [string, string][] = []; response.headers.forEach((value, name) => pairs.push([name, value]));
    return included(response.status, pairs, Buffer.from(await response.arrayBuffer()));
  };
  return { calls, run };
}

async function ghExecutable(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote-fake-gh-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, process.platform === 'win32' ? 'gh.exe' : 'gh');
  await writeFile(file, '', { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

const staging = /remote-mcp-upload-[0-9a-f]{32}\.tmp/gu;
const route = (request: Recorded) => `${request.method} ${request.url.host}${request.url.pathname}${request.url.search}`.replace(staging, 'remote-mcp-upload-*.tmp');

test('release deployer: listing, verified binary downloads and in-place replacement, identically through gh and the HTTP API', async t => {
  const executable = await ghExecutable(t);
  const outcomes = [];
  for (const kind of ['api', 'cli'] as const) {
    const fake = new FakeReleases();
    fake.releases[0]!.assets.push(fake.asset('remote-mcp-upload-0123456789abcdef0123456789abcdef.tmp', Buffer.from('left over')));
    const gh = fakeGh(fake);
    const remote = kind === 'api'
      ? await connectGithub(release, credential, limits, { fetch: fake.fetch, cli: noGh })
      : await connectGithub(ghRelease, undefined, limits, { fetch: () => assert.fail('no HTTP when gh is installed'), cli: { untrustedDirectories: [], configuredPath: executable, run: gh.run } });
    t.after(() => remote.close());
    assert.deepEqual(remote.capabilities, { conditionalWrites: false, atomicBatch: false });
    const listing = await remote.list();
    const read = await remote.read('app.zip');
    const result = await remote.commit([
      { path: 'notes.txt', data: Buffer.from('notes v2\n'), expectedRevision: listing.files.find(file => file.path === 'notes.txt')!.revision! },
      { path: 'app.tar.gz', data: Buffer.from([31, 139, 8, 0, 255]), expectedRevision: null },
    ], { expectedRevision: listing.revision!, message: 'Release 1.2.0' });
    const names = fake.releases[0]!.assets.map(asset => asset.name).filter(name => !name.startsWith('remote-mcp-upload-')).sort();
    outcomes.push({ listing, read: read.data, result, names, notes: fake.find('notes.txt')!.data.toString(), requests: fake.requests.map(route) });
    if (kind === 'cli') {
      const upload = gh.calls.find(call => call.args.at(-1)!.startsWith('https://uploads.github.com/'))!;
      assert.ok(upload, 'uploads go to the upload host derived from the configured host');
      assert.deepEqual(upload.args.slice(-4, -2), ['--input', '-'], 'asset bytes travel on stdin');
      assert(upload.args.includes('Content-Type: application/octet-stream'));
      assert(gh.calls.every(call => !call.args.some(arg => arg.includes(TOKEN)) && call.env.GH_TOKEN === undefined));
    }
  }
  const [api, cli] = outcomes;
  assert.deepEqual(api!.listing.files.map(file => file.path), ['app.zip', 'notes.txt'], 'a leftover staging upload is not a project file');
  assert.equal(api!.listing.revision, 'release:1');
  assert.deepEqual(api!.read, Buffer.from([0, 1, 2, 255, 10, 13]));
  assert.deepEqual(api!.result, { writtenPaths: ['notes.txt', 'app.tar.gz'], revision: 'release:1' });
  assert.deepEqual(api!.names, ['app.tar.gz', 'app.zip', 'notes.txt']);
  assert.equal(api!.notes, 'notes v2\n');
  // Replace = upload under a staging name, recheck the previewed asset, delete it, rename the upload into place.
  const replaced = api!.requests.slice(api!.requests.indexOf('POST uploads.github.com/repos/devsolux/sample/releases/1/assets?name=remote-mcp-upload-*.tmp'));
  assert.deepEqual(replaced.slice(0, 4).map(entry => entry.split(' ')[0]), ['POST', 'GET', 'DELETE', 'PATCH']);
  assert.deepEqual(cli, api, 'both transports list, read, write and call GitHub identically');
});

test('release deployer: a missing release is an error unless createRelease, which creates a draft with the plan message', async () => {
  const fake = new FakeReleases(false);
  const missing = await connectGithub(release, credential, limits, { fetch: fake.fetch, cli: noGh });
  await assert.rejects(missing.list(), (error: unknown) => code('NOT_FOUND')(error) && /gh release create v1\.2\.0 --draft/u.test((error as Error).message));
  await assert.rejects(missing.commit([{ path: 'app.zip', data: Buffer.from('x'), expectedRevision: null }], { expectedRevision: 'release:none' }), code('NOT_FOUND'));
  assert.equal(fake.requests.filter(request => request.method !== 'GET').length, 0);
  const creating = await connectGithub({ ...release, createRelease: true, target: 'main', releaseName: 'Version 1.2' }, credential, limits, { fetch: fake.fetch, cli: noGh });
  const listing = await creating.list();
  assert.deepEqual(listing, { files: [], revision: 'release:none' });
  const result = await creating.commit([{ path: 'app.zip', data: Buffer.from('built'), expectedRevision: null }], { expectedRevision: listing.revision!, message: 'Release notes from the plan' });
  const created = fake.releases[0]!;
  assert.deepEqual({ tag: created.tag, draft: created.draft, prerelease: created.prerelease, name: created.name, body: created.body, target: created.target },
    { tag: 'v1.2.0', draft: true, prerelease: false, name: 'Version 1.2', body: 'Release notes from the plan', target: 'main' });
  assert.deepEqual(result, { writtenPaths: ['app.zip'], revision: `release:${created.id}` });
  // The draft (which has no tag yet) is found again by scanning releases; two drafts for one tag are ambiguous.
  const again = await creating.list();
  assert.deepEqual(again.files.map(file => file.path), ['app.zip']);
  fake.releases.push({ id: 999, tag: 'v1.2.0', draft: true, assets: [] });
  await assert.rejects(creating.list(), code('CONFLICT'));
});

test('release deployer: stale previews, taken names and concurrent changes conflict without deleting anything', async () => {
  const fake = new FakeReleases();
  const remote = await connectGithub(release, credential, limits, { fetch: fake.fetch, cli: noGh });
  const listing = await remote.list();
  const notes = listing.files.find(file => file.path === 'notes.txt')!.revision!;
  const writes = () => fake.requests.filter(request => request.method !== 'GET').length;
  // Another release took the tag's place, or an asset was replaced, after the preview.
  await assert.rejects(remote.commit([{ path: 'notes.txt', data: Buffer.from('x'), expectedRevision: notes }], { expectedRevision: 'release:2' }), code('CONFLICT'));
  await assert.rejects(remote.commit([{ path: 'notes.txt', data: Buffer.from('x'), expectedRevision: 'asset:1' }], { expectedRevision: listing.revision! }), code('CONFLICT'));
  await assert.rejects(remote.commit([{ path: 'app.zip', data: Buffer.from('x'), expectedRevision: null }], { expectedRevision: listing.revision! }), code('CONFLICT'));
  assert.equal(writes(), 0, 'every expectation is checked before the first write');
  // A name created by someone else between the recheck and the upload: GitHub refuses the duplicate upload.
  fake.hook = request => {
    if (request.url.host === 'uploads.github.com' && request.url.searchParams.get('name') === 'new.txt') { fake.hook = undefined; return json({}, 422); }
    return undefined;
  };
  await assert.rejects(remote.commit([{ path: 'new.txt', data: Buffer.from('x'), expectedRevision: null }], { expectedRevision: listing.revision! }),
    (error: PartialCommitError) => code('CONFLICT')(error) && error.writtenPaths.length === 0 && error.uncertainPath === undefined);
  // The previewed asset disappears after the staging upload: the upload is removed again and nothing else changes.
  fake.hook = request => {
    if (request.method === 'GET' && /\/releases\/assets\/\d+$/u.test(request.url.pathname) && request.headers.get('accept') !== 'application/octet-stream') {
      fake.releases[0]!.assets = fake.releases[0]!.assets.filter(asset => asset.name !== 'notes.txt');
      fake.hook = undefined;
    }
    return undefined;
  };
  await assert.rejects(remote.commit([{ path: 'notes.txt', data: Buffer.from('mine'), expectedRevision: notes }], { expectedRevision: listing.revision! }),
    (error: PartialCommitError) => code('CONFLICT')(error) && error.writtenPaths.length === 0 && error.uncertainPath === undefined);
  assert.deepEqual(fake.releases[0]!.assets.map(asset => asset.name), ['app.zip'], 'the staging upload was cleaned up');
  assert(!fake.requests.some(request => request.method === 'DELETE' && request.url.pathname.endsWith('/releases/1')), 'releases are never deleted');
});

test('release deployer: a failed rename after the old asset is deleted is reported as uncertain with the staging name', async () => {
  // 500: the outcome is unknown. 422: GitHub refused the rename, but the previous asset is already gone.
  for (const status of [500, 422]) {
    const fake = new FakeReleases();
    const remote = await connectGithub(release, credential, limits, { fetch: fake.fetch, cli: noGh });
    const listing = await remote.list();
    fake.hook = request => request.method === 'PATCH' ? json({}, status) : undefined;
    await assert.rejects(remote.commit([
      { path: 'notes.txt', data: Buffer.from('notes v3\n'), expectedRevision: listing.files.find(file => file.path === 'notes.txt')!.revision! },
    ], { expectedRevision: listing.revision! }), (error: PartialCommitError) => {
      assert.equal(error.uncertainPath, 'notes.txt', `HTTP ${status}`);
      assert.deepEqual(error.writtenPaths, []);
      assert.match(error.message, /remote-mcp-upload-[0-9a-f]{32}\.tmp/u);
      assert(!error.message.includes(TOKEN));
      return true;
    });
    assert.equal(fake.find('notes.txt'), undefined);
    assert.equal(fake.releases[0]!.assets.filter(asset => /^remote-mcp-upload-[0-9a-f]{32}\.tmp$/u.test(asset.name)).length, 1, 'the new content is kept, never lost');
  }
});

test('release deployer: assets are flat plain names; incomplete uploads, bad digests and unsafe redirects are refused', async () => {
  const fake = new FakeReleases();
  const remote = await connectGithub(release, credential, limits, { fetch: fake.fetch, cli: noGh });
  for (const name of ['dist/app.zip', '.hidden', 'trailing.', 'with space.txt', 'a..b', 'remote-mcp-upload-0123456789abcdef0123456789abcdef.tmp']) {
    assert.throws(() => remote.assertWritable!(name), code('INVALID_ARGUMENT'), name);
  }
  remote.assertWritable!('app-1.2.0_linux-x64.tar.gz');
  const before = fake.requests.length;
  await assert.rejects(remote.commit([{ path: 'dist/app.zip', data: Buffer.from('x'), expectedRevision: null }], {}), code('INVALID_ARGUMENT'));
  assert.equal(fake.requests.length, before, 'refused before any request');
  // Size and digest are checked against the pinned listing.
  await remote.list();
  fake.find('app.zip')!.data = Buffer.from([9, 9, 9, 9, 9, 9]);
  await assert.rejects(remote.read('app.zip'), code('IO_ERROR'));
  fake.storageLocation = asset => `http://release-assets.example.test/${asset.id}`;
  await assert.rejects(remote.read('notes.txt'), code('ACCESS_DENIED'));
  fake.releases[0]!.assets.push(fake.asset('partial.bin', Buffer.from('x'), 'starter'));
  await assert.rejects(remote.list(), (error: unknown) => code('CONFLICT')(error) && /incomplete upload named partial\.bin/u.test((error as Error).message));
});

test('release deployer on GitHub Enterprise Server uploads to /api/uploads/ on the same host', async t => {
  const requests: { url: string; authorization: string | null }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url: url.href, authorization: new Headers(init?.headers).get('authorization') });
    if (url.pathname.endsWith('/releases/tags/v1.2.0')) return json({ id: 5, tag_name: 'v1.2.0', draft: false });
    if (url.pathname.endsWith('/releases/5/assets')) return url.pathname.startsWith('/api/uploads/') ? json({ id: 9, name: 'app.zip', size: 1, state: 'uploaded' }, 201) : json([]);
    return assert.fail(`unexpected ${url.href}`);
  };
  const enterprise = { ...release, apiUrl: 'https://ghe.example.test/api/v3/', transport: 'api' } as const;
  const remote = await connectGithub(enterprise, credential, limits, { fetch: fetcher });
  t.after(() => remote.close());
  const listing = await remote.list();
  await remote.commit([{ path: 'app.zip', data: Buffer.from('x'), expectedRevision: null }], { expectedRevision: listing.revision! });
  assert(requests.some(request => request.url === 'https://ghe.example.test/api/uploads/repos/devsolux/sample/releases/5/assets?name=app.zip'));
  assert(requests.every(request => new URL(request.url).origin === 'https://ghe.example.test'));
  // An endpoint with no known upload address cannot be a release remote.
  await assert.rejects(connectGithub({ ...release, apiUrl: 'https://proxy.example.test/github/', transport: 'api' }, credential, limits, { fetch: fetcher }), code('INVALID_CONFIG'));
});

test('release remote configuration is explicit: tag required, creation options only with createRelease', () => {
  const base = { type: 'github', deploy: 'release', owner: 'devsolux', repo: 'sample' };
  assert.deepEqual(validateRemoteDefinition({ ...base, tag: 'v1.2.0' }), { ...base, tag: 'v1.2.0' });
  assert.equal((validateRemoteDefinition({ ...base, tag: 'release/2026+build.1', createRelease: true, draft: false, prerelease: true, target: 'main', releaseName: 'R' }) as GithubReleaseDefinition).draft, false);
  assert.equal(validateRemoteDefinition({ type: 'github', deploy: 'branch', owner: 'devsolux', repo: 'sample', branch: 'main' }).type, 'github');
  for (const value of [
    { ...base },
    { ...base, tag: '-v1' }, { ...base, tag: 'v1..2' }, { ...base, tag: 'v1 2' }, { ...base, tag: 'v1~' }, { ...base, tag: 'v1.lock' },
    { ...base, tag: 'v1', branch: 'main' }, { ...base, tag: 'v1', prefix: 'dist' },
    { ...base, tag: 'v1', draft: true }, { ...base, tag: 'v1', target: 'main' },
    { ...base, tag: 'v1', createRelease: 'yes' }, { ...base, tag: 'v1', createRelease: true, target: 'bad..ref' },
    { ...base, tag: 'v1', apiUrl: 'https://proxy.example.test/github/', credential: 'token' },
    { ...base, deploy: 'pages', tag: 'v1' },
    { type: 'github', owner: 'devsolux', repo: 'sample', branch: 'main', tag: 'v1' },
  ]) {
    assert.throws(() => validateRemoteDefinition(value), code('INVALID_CONFIG'), JSON.stringify(value));
  }
});
