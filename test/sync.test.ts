import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, type RuntimeConfig } from '../src/config.js';
import { RemoteError, SyncError } from '../src/errors.js';
import { PathPolicy } from '../src/path-policy.js';
import { withPrivateLock } from '../src/profile-store.js';
import { SyncService } from '../src/sync.js';
import type { RemoteFileSystem, RemoteWrite } from '../src/remote/types.js';

const fixtureRoot = fileURLToPath(new URL('../', import.meta.url));
interface Stored { data: Buffer; revision: string }

class MemoryRemote {
  readonly files = new Map<string, Stored>();
  readonly directories: string[] = [];
  commits = 0;
  connections = 0;
  closes = 0;
  failAfter: number | undefined;
  listingOverride: { path: string; size: number; revision?: string }[] | undefined;
  identity = 'memory:one';
  private sequence = 0;

  set(name: string, data: string | Buffer): void {
    this.files.set(name, { data: Buffer.from(data), revision: `etag-${++this.sequence}` });
  }

  connect(): RemoteFileSystem {
    this.connections++;
    return {
      kind: 's3', identity: this.identity, capabilities: { conditionalWrites: true, atomicBatch: false },
      list: async () => ({ files: this.listingOverride ?? [...this.files].map(([name, file]) => ({ path: name, size: file.data.length, revision: file.revision })), directories: this.directories }),
      read: async (name) => {
        const file = this.files.get(name);
        if (!file) throw new RemoteError('NOT_FOUND', 'The remote file is missing.');
        return { data: Buffer.from(file.data), revision: file.revision };
      },
      commit: async (changes: readonly RemoteWrite[]) => {
        this.commits++;
        const written: string[] = [];
        for (const change of changes) {
          if ((this.files.get(change.path)?.revision ?? null) !== change.expectedRevision) throw new RemoteError('CONFLICT', 'Remote revision changed.');
          if (this.failAfter !== undefined && written.length === this.failAfter) {
            throw Object.assign(new RemoteError('IO_ERROR', 'An injected transport failure interrupted the batch.'), { writtenPaths: written });
          }
          this.set(change.path, change.data);
          written.push(change.path);
        }
        return { writtenPaths: written };
      },
      close: async () => { this.closes++; },
    };
  }
}

async function fixture(t: TestContext, overrides: Partial<RuntimeConfig> = {}) {
  const base = await mkdtemp(path.join(fixtureRoot, 'sync-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'project');
  const privateHome = path.join(base, 'private');
  await mkdir(workspace);
  const defaults = await loadConfig({ REMOTE_MCP_ROOTS: JSON.stringify([workspace]), REMOTE_MCP_HOME: privateHome, REMOTE_MCP_ALLOW_WRITE: 'true' });
  const config: RuntimeConfig = {
    ...defaults,
    remotes: { origin: { type: 's3', bucket: 'fixture-bucket', region: 'us-east-1', credential: 'test' } },
    projects: { app: { localPath: workspace, remote: 'origin', allowPush: true, allowPull: true } },
    ...overrides,
  };
  const remote = new MemoryRemote();
  const service = (policy: RuntimeConfig = config) => new SyncService(policy, new PathPolicy(policy), {
    connector: async () => remote.connect(),
    readCredential: async () => ({ type: 's3', accessKeyId: 'fixture-only', secretAccessKey: 'fixture-only' }),
  });
  const sync = service();
  t.after(() => sync.close());
  return { base, workspace, privateHome, config, remote, sync, service,
    put: (name: string, data: string | Buffer) => writeFile(path.join(workspace, name), data),
    get: (name: string) => readFile(path.join(workspace, name)),
  };
}

function planId(plan: Record<string, unknown>): string { assert.equal(typeof plan.plan_id, 'string'); return plan.plan_id as string; }
async function apply(sync: SyncService, direction: 'push' | 'pull', extra: { overwrite_conflicts?: boolean } = {}) {
  const plan = await sync.plan({ project: 'app', direction, ...extra });
  return sync.apply({ plan_id: planId(plan) });
}
function counts(result: Record<string, unknown>): Record<string, number> { return result.counts as Record<string, number>; }

test('push preview is read-only, preserves binary bytes, and establishes a private baseline', async t => {
  const f = await fixture(t);
  const binary = Buffer.from([0, 255, 128, 1, 10, 13]);
  await f.put('text.txt', 'hello\r\n'); await f.put('asset.bin', binary);
  await f.put('.env', 'SECRET=fixture'); await f.put('.env.example', 'SECRET=example');
  await mkdir(path.join(f.workspace, 'node_modules')); await f.put('node_modules/ignored.js', 'generated');
  await mkdir(path.join(f.workspace, '.git')); await f.put('.git/config', 'private metadata');
  const preview = await f.sync.plan({ project: 'app', direction: 'push' });
  assert.equal(preview.change_count, 2); assert.equal(preview.can_apply, true);
  assert.equal(f.remote.files.size, 0); assert.equal(f.remote.commits, 0);
  await assert.rejects(stat(path.join(f.privateHome, 'state')), { code: 'ENOENT' });
  const result = await f.sync.apply({ plan_id: planId(preview) });
  assert.equal(result.files_changed, 2); assert.equal(result.baseline_saved, true);
  assert.deepEqual(f.remote.files.get('asset.bin')?.data, binary);
  assert.equal(f.remote.files.get('text.txt')?.data.toString(), 'hello\r\n');
  assert.equal(f.remote.files.has('.env'), false);
  const baseline = path.join(f.privateHome, 'state', 'app', 'baseline.json');
  const stored = JSON.parse(await readFile(baseline, 'utf8')) as { version: number; files: object };
  assert.equal(stored.version, 1); assert.equal(Object.keys(stored.files).length, 2);
  if (process.platform !== 'win32') assert.equal((await stat(baseline)).mode & 0o777, 0o600);
  assert.equal(counts(await f.sync.status({ project: 'app' })).synced, 2);
  assert.equal(f.remote.connections, f.remote.closes);
  await assert.rejects(f.sync.apply({ plan_id: planId(preview) }), /already consumed/);
});

test('baseline distinguishes local and remote changes and pull creates nested binary files', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'initial'); await apply(f.sync, 'push');
  await f.put('file.txt', 'local edit');
  assert.equal(counts(await f.sync.status({ project: 'app' })).local_modified, 1);
  await apply(f.sync, 'push');
  assert.equal(f.remote.files.get('file.txt')?.data.toString(), 'local edit');
  f.remote.set('file.txt', 'remote edit');
  f.remote.set('nested/asset.bin', Buffer.from([0, 192, 255]));
  assert.equal(counts(await f.sync.status({ project: 'app' })).remote_modified, 1);
  const result = await apply(f.sync, 'pull');
  assert.equal(result.files_changed, 2);
  assert.equal((await f.get('file.txt')).toString(), 'remote edit');
  assert.deepEqual(await f.get('nested/asset.bin'), Buffer.from([0, 192, 255]));
  assert.equal(counts(await f.sync.status({ project: 'app' })).synced, 2);
});

test('conflicts block the entire plan and explicit source preference still rechecks the target', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'initial'); await apply(f.sync, 'push');
  await f.put('file.txt', 'local change'); f.remote.set('file.txt', 'remote change');
  await f.put('new.txt', 'safe new file');
  const blocked = await f.sync.plan({ project: 'app', direction: 'push' });
  assert.equal(blocked.conflict_count, 1); assert.equal(blocked.can_apply, false);
  await assert.rejects(f.sync.apply({ plan_id: planId(blocked) }), /unresolved conflicts/);
  assert.equal(f.remote.files.has('new.txt'), false, 'No partial apply of a plan with conflicts');
  const override = await f.sync.plan({ project: 'app', direction: 'push', overwrite_conflicts: true });
  assert.equal(override.overwrite_count, 1);
  f.remote.set('file.txt', 'newer target edit');
  await assert.rejects(f.sync.apply({ plan_id: planId(override) }), /changed after the preview/);
  assert.equal(f.remote.files.get('file.txt')?.data.toString(), 'newer target edit');
  await apply(f.sync, 'push', { overwrite_conflicts: true });
  assert.equal(f.remote.files.get('file.txt')?.data.toString(), 'local change');
});

test('initial unrelated files conflict instead of choosing a side automatically', async t => {
  const f = await fixture(t);
  await f.put('existing.txt', 'local'); f.remote.set('existing.txt', 'remote');
  const status = await f.sync.status({ project: 'app' });
  assert.equal(counts(status).conflict, 1);
  assert.equal((await f.sync.plan({ project: 'app', direction: 'pull' })).can_apply, false);
  await apply(f.sync, 'pull', { overwrite_conflicts: true });
  assert.equal((await f.get('existing.txt')).toString(), 'remote');
});

test('stale plans reject local edits, newly added files, changed revisions, ignore rules, and baseline updates', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'initial'); await apply(f.sync, 'push');
  for (const modify of [
    () => f.put('file.txt', 'edited after preview'),
    () => f.put('new.txt', 'added after preview'),
    async () => { f.remote.set('file.txt', f.remote.files.get('file.txt')!.data); },
    () => f.put('.remoteignore', '*.log\n'),
  ]) {
    const preview = await f.sync.plan({ project: 'app', direction: 'push', overwrite_conflicts: true });
    await modify();
    await assert.rejects(f.sync.apply({ plan_id: planId(preview) }), /changed after the preview/);
  }
  // Two host processes must not reuse a baseline from before another successful sync.
  const second = f.service(); t.after(() => second.close());
  const pending = await f.sync.plan({ project: 'app', direction: 'push', overwrite_conflicts: true });
  await apply(second, 'push', { overwrite_conflicts: true });
  await assert.rejects(f.sync.apply({ plan_id: planId(pending) }), /changed after the preview/);
});

test('sync detects deletions but neither propagates them nor silently restores them', async t => {
  const f = await fixture(t);
  await f.put('local-delete.txt', 'keep remotely'); await f.put('remote-delete.txt', 'keep locally');
  await apply(f.sync, 'push');
  await unlink(path.join(f.workspace, 'local-delete.txt')); f.remote.files.delete('remote-delete.txt');
  const status = counts(await f.sync.status({ project: 'app' }));
  assert.equal(status.local_deleted, 1); assert.equal(status.remote_deleted, 1);
  for (const direction of ['push', 'pull'] as const) {
    const preview = await f.sync.plan({ project: 'app', direction });
    assert.equal(preview.change_count, 0); assert.equal(preview.skipped_count, 2);
    await f.sync.apply({ plan_id: planId(preview) });
  }
  assert.equal(f.remote.files.get('local-delete.txt')?.data.toString(), 'keep remotely');
  assert.equal((await f.get('remote-delete.txt')).toString(), 'keep locally');
  await assert.rejects(f.get('local-delete.txt'), { code: 'ENOENT' });
  assert.equal(f.remote.files.has('remote-delete.txt'), false);
});

test('partial provider commits report confirmed progress and can be reconciled without rollback', async t => {
  const f = await fixture(t);
  await f.put('a.txt', 'a'); await f.put('b.txt', 'b');
  f.remote.failAfter = 1;
  const preview = await f.sync.plan({ project: 'app', direction: 'push' });
  await assert.rejects(f.sync.apply({ plan_id: planId(preview) }), (error: unknown) => {
    assert(error instanceof SyncError);
    assert.equal(error.code, 'IO_ERROR');
    assert.deepEqual(error.progress.completed_paths, ['a.txt']);
    assert.equal(error.progress.baseline_saved, false);
    return true;
  });
  assert.equal(f.remote.files.get('a.txt')?.data.toString(), 'a'); assert.equal(f.remote.files.has('b.txt'), false);
  assert.equal(counts(await f.sync.status({ project: 'app' })).synced, 1);
  f.remote.failAfter = undefined;
  const retry = await f.sync.plan({ project: 'app', direction: 'push' });
  assert.equal(retry.change_count, 1);
  await f.sync.apply({ plan_id: planId(retry) });
  assert.equal(counts(await f.sync.status({ project: 'app' })).synced, 2);
});

test('permissions are checked before connecting and project identity is always explicit', async t => {
  const f = await fixture(t);
  const config = { ...f.config, allowWrite: false, projects: { app: { ...f.config.projects.app!, allowPush: false } } };
  const denied = f.service(config); t.after(() => denied.close());
  for (const direction of ['push', 'pull'] as const) await assert.rejects(denied.plan({ project: 'app', direction }), /disabled|requires allowWrite/);
  await assert.rejects(denied.status({ project: 'missing' }), /not configured/);
  await assert.rejects(denied.status({ project: '../app' }), /Profile names/);
  assert.equal(f.remote.connections, 0);
  const listed = denied.listProjects().projects as Record<string, unknown>[];
  assert.equal(listed[0]?.pull_allowed, false); assert.equal(listed[0]?.push_allowed, false);
  assert(!JSON.stringify(listed).includes('fixture-only'));
});

test('project definition changes discard incompatible baseline assumptions', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'initial'); await apply(f.sync, 'push');
  await f.put('file.txt', 'changed');
  const modified = f.service({ ...f.config, projects: { app: { ...f.config.projects.app!, exclude: ['*.log'] } } });
  t.after(() => modified.close());
  const result = await modified.status({ project: 'app' });
  assert.equal(result.baseline_reset, true); assert.equal(counts(result).conflict, 1);
});

test('credential files never enter a push or pull plan and remote copies stay unreadable', async t => {
  const f = await fixture(t);
  for (const directory of ['.ssh', '.aws', '.gnupg', '.config/gh', 'tools/gh', '.docker', '.kube', 'deploy']) await mkdir(path.join(f.workspace, directory), { recursive: true });
  for (const name of ['.npmrc', '.netrc', '.git-credentials', '.ssh/id_ed25519', '.aws/credentials', 'server.pem', 'tls.key', 'id_rsa',
    '.gnupg/pubring.kbx', '.pgpass', '.pypirc', '.config/gh/hosts.yml', 'tools/gh/Hosts.yml', '.docker/config.json', '.kube/config',
    'credentials.vault.json', 'vault.key.dpapi.json']) {
    await f.put(name, `fixture-secret ${name}`);
  }
  // Common names are excluded only in their credential context.
  await f.put('index.html', 'public'); await f.put('id_rsa.pub', 'ssh-ed25519 public-fixture');
  await f.put('deploy/hosts.yml', 'inventory'); await f.put('deploy/config.json', '{}'); await f.put('config', 'plain');
  await writeFile(path.join(f.workspace, '.gitignore'), '!.npmrc\n!*.pem\n!.config/gh/hosts.yml\n!.docker/\n');
  const push = await f.sync.plan({ project: 'app', direction: 'push' });
  const pushed = (push.entries as { items: Array<{ path: string }> }).items.map(item => item.path).sort();
  const expected = ['.gitignore', 'config', 'deploy/config.json', 'deploy/hosts.yml', 'id_rsa.pub', 'index.html'];
  assert.deepEqual(pushed, expected);
  await f.sync.apply({ plan_id: planId(push) });
  assert.deepEqual([...f.remote.files.keys()].sort(), expected);

  f.remote.set('.netrc', 'machine fixture'); f.remote.set('deploy.key', 'remote-secret'); f.remote.set('notes.txt', 'remote');
  const pull = await f.sync.plan({ project: 'app', direction: 'pull' });
  assert.deepEqual((pull.entries as { items: Array<{ path: string }> }).items.map(item => item.path), ['notes.txt']);
  const listed = (await f.sync.listRemote({ project: 'app' })).files as { items: Array<{ path: string }> };
  assert(!listed.items.some(item => item.path === '.netrc' || item.path === 'deploy.key'));
  await assert.rejects(f.sync.readRemote({ project: 'app', path: 'deploy.key' }), /excluded/);
});

test('private keys under any name are reported by path and never compared, transferred or shown', async t => {
  const f = await fixture(t);
  const key = (comment: string) => `-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-only ${comment}\n-----END OPENSSH PRIVATE KEY-----\n`;
  await mkdir(path.join(f.workspace, 'deploy'));
  await f.put('deploy/backup_ed25519', key('local')); await f.put('index.html', 'public');
  await f.put('shared.txt', key('local copy'));
  f.remote.set('old/server_key', key('remote')); f.remote.set('notes.txt', 'remote');
  // A path that is a key on only one side is still kept out on both: the other side is never overwritten with it.
  f.remote.set('shared.txt', 'remote text');
  const status = await f.sync.status({ project: 'app' });
  assert.equal(counts(status).private_key, 3);
  const push = await f.sync.plan({ project: 'app', direction: 'push' });
  const items = (push.entries as { items: Array<{ path: string; kind: string; status?: string }> }).items;
  assert.deepEqual(items.filter(item => item.kind === 'change').map(item => item.path), ['index.html']);
  assert.deepEqual(items.filter(item => item.status === 'private_key').map(item => item.path).sort(), ['deploy/backup_ed25519', 'old/server_key', 'shared.txt']);
  assert(!JSON.stringify(push).includes('fixture-only'), 'no key contents in the plan');
  await f.sync.apply({ plan_id: planId(push) });
  assert.equal(f.remote.files.get('deploy/backup_ed25519'), undefined);
  assert.equal(f.remote.files.get('shared.txt')?.data.toString(), 'remote text');
  const pull = await f.sync.plan({ project: 'app', direction: 'pull' });
  assert.deepEqual((pull.entries as { items: Array<{ path: string; kind: string }> }).items.filter(item => item.kind === 'change').map(item => item.path), ['notes.txt']);
  await f.sync.apply({ plan_id: planId(pull) });
  await assert.rejects(stat(path.join(f.workspace, 'old/server_key')), { code: 'ENOENT' });
  assert.equal((await f.get('shared.txt')).toString(), key('local copy'));
  const baseline = JSON.parse(await readFile(path.join(f.privateHome, 'state', 'app', 'baseline.json'), 'utf8')) as { files: Record<string, string> };
  assert.deepEqual(Object.keys(baseline.files).sort(), ['index.html', 'notes.txt']);
  await assert.rejects(f.sync.readRemote({ project: 'app', path: 'old/server_key' }),
    (error: unknown) => error instanceof RemoteError && error.code === 'ACCESS_DENIED' && /private key/.test(error.message) && !error.message.includes('fixture-only'));
});

test('remote previews paginate safely and never return excluded secrets or binary text', async t => {
  const f = await fixture(t);
  f.remote.set('a.txt', 'first\nsecond\nthird'); f.remote.set('b.txt', 'b');
  f.remote.set('binary.bin', Buffer.from([0, 255])); f.remote.set('.env.production', 'TOKEN=private');
  const listed = await f.sync.listRemote({ project: 'app', limit: 1 });
  const listing = listed.files as { items: unknown[]; total: number; next_offset: number };
  assert.equal(listing.total, 3); assert.equal(listing.items.length, 1); assert.equal(listing.next_offset, 1);
  const read = await f.sync.readRemote({ project: 'app', path: 'a.txt', offset: 1, length: 1 });
  assert.equal(read.text, 'second'); assert.equal(read.next_offset, 2);
  await assert.rejects(f.sync.readRemote({ project: 'app', path: '.env.production' }), /excluded/);
  await assert.rejects(f.sync.readRemote({ project: 'app', path: '../private/credentials.json' }), /portable/);
  await assert.rejects(f.sync.readRemote({ project: 'app', path: 'binary.bin' }), /UTF-8/);
});

test('unsafe remote hierarchy and cross-platform name collisions fail before materialization', async t => {
  const f = await fixture(t);
  f.remote.set('a', 'file'); f.remote.set('a/child', 'nested');
  await assert.rejects(f.sync.plan({ project: 'app', direction: 'pull' }), /also a directory/);
  assert.equal(f.remote.commits, 0);
  f.remote.files.clear(); f.remote.set('A.txt', 'remote'); await f.put('a.txt', 'local');
  await assert.rejects(f.sync.plan({ project: 'app', direction: 'pull' }), /Case or Unicode/);
});

test('remote listings must be unique, stable and within configured limits', async t => {
  const f = await fixture(t, { maxSyncFiles: 2, maxSyncBytes: 1024, maxFileBytes: 1024 });
  f.remote.set('file.txt', 'text');
  f.remote.listingOverride = [{ path: 'file.txt', size: 4 }, { path: 'file.txt', size: 4 }];
  await assert.rejects(f.sync.status({ project: 'app' }), /duplicate/);
  f.remote.listingOverride = [{ path: 'file.txt', size: 3 }];
  await assert.rejects(f.sync.status({ project: 'app' }), /changed during comparison/);
  f.remote.listingOverride = undefined;
  f.remote.set('second', Buffer.alloc(1024));
  await assert.rejects(f.sync.status({ project: 'app' }), /maxSyncBytes/);
  f.remote.set('third', '');
  await assert.rejects(f.sync.status({ project: 'app' }), /maxSyncFiles/);
});

test('destination capacity is checked while planning and cancellation prevents connections', async t => {
  const f = await fixture(t, { maxSyncFiles: 1 });
  await f.put('local.txt', 'local'); f.remote.set('remote.txt', 'remote');
  await assert.rejects(f.sync.plan({ project: 'app', direction: 'push' }), /sync result would exceed/);
  const before = f.remote.connections;
  const abort = new AbortController(); abort.abort();
  await assert.rejects(f.sync.status({ project: 'app' }, abort.signal), /cancelled/);
  assert.equal(f.remote.connections, before);
});

test('invalid pagination is rejected before connecting to the provider', async t => {
  const f = await fixture(t);
  await assert.rejects(f.sync.status({ project: 'app', offset: Number.NaN }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(f.sync.listRemote({ project: 'app', limit: 0 }), { code: 'INVALID_ARGUMENT' });
  assert.equal(f.remote.connections, 0);
});

test('push preview and apply reject a file that would replace an empty remote directory', async t => {
  const f = await fixture(t);
  await f.put('target', 'data');
  const plan = await f.sync.plan({ project: 'app', direction: 'push' });
  f.remote.directories.push('target');
  const conflict = { code: 'CONFLICT', message: /also a directory/ };
  await assert.rejects(f.sync.apply({ plan_id: planId(plan) }), conflict);
  await assert.rejects(f.sync.plan({ project: 'app', direction: 'push' }), conflict);
  assert.equal(f.remote.commits, 0);
});

test('an apply cancelled while waiting for the project lock exits without connecting', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'data');
  const plan = await f.sync.plan({ project: 'app', direction: 'push' });
  const before = f.remote.connections;
  const controller = new AbortController();
  await withPrivateLock(path.join(f.privateHome, 'state', 'app'), async () => {
    const pending = f.sync.apply({ plan_id: planId(plan) }, controller.signal);
    const timer = setTimeout(() => controller.abort(), 50);
    try { await assert.rejects(pending, { code: 'CANCELLED' }); }
    finally { clearTimeout(timer); }
  });
  assert.equal(f.remote.connections, before);
  assert.equal(f.remote.commits, 0);
});

test('failed batches bound their reported paths and preserve the confirmed transfer count', async t => {
  const f = await fixture(t, { maxOutputBytes: 4096 });
  for (let index = 0; index < 21; index++) await f.put(`${String(index).padStart(2, '0')}-${'a'.repeat(160)}.txt`, 'data');
  f.remote.failAfter = 20;
  await assert.rejects(apply(f.sync, 'push'), (error: unknown) => {
    assert(error instanceof SyncError);
    assert.equal(error.progress.completed_paths_truncated, true);
    assert.equal(error.progress.files_changed, 20);
    assert(error.progress.completed_paths.length < 20);
    assert(error.progress.completed_paths.every(name => f.remote.files.has(name)));
    return true;
  });
  assert.equal(f.remote.files.size, 20);
});

test('permission and credential changes keep the baseline; plans report resets', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'initial'); await apply(f.sync, 'push');
  await f.put('file.txt', 'local edit');
  const regranted = { ...f.config,
    remotes: { origin: { ...f.config.remotes.origin!, credential: 'renamed' } },
    projects: { app: { ...f.config.projects.app!, allowPull: false } } };
  const service = f.service(regranted);
  t.after(() => service.close());
  const status = await service.status({ project: 'app' });
  assert.equal(status.baseline_reset, false); assert.equal(counts(status).local_modified, 1);
  const plan = await service.plan({ project: 'app', direction: 'push' });
  assert.equal(plan.baseline_reset, false); assert.equal(plan.can_apply, true); assert.equal(plan.conflict_count, 0);
  const result = await service.apply({ plan_id: planId(plan) });
  assert.equal(result.baseline_reset, false); assert.equal(result.files_changed, 1);
  const moved = f.service({ ...f.config, projects: { app: { ...f.config.projects.app!, exclude: ['*.log'] } } });
  t.after(() => moved.close());
  assert.equal((await moved.plan({ project: 'app', direction: 'push' })).baseline_reset, true);
});

test('blank commit messages are refused before a plan exists', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'content');
  for (const message of ['   ', '\t\n']) {
    await assert.rejects(f.sync.plan({ project: 'app', direction: 'push', message }), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(f.remote.connections, 0);
});

test('an identical initial pair can record a baseline with a zero-transfer apply', async t => {
  const f = await fixture(t);
  await f.put('same.txt', 'same'); f.remote.set('same.txt', 'same');
  const result = await apply(f.sync, 'push');
  assert.equal(result.files_changed, 0); assert.equal(f.remote.commits, 0);
  await f.put('same.txt', 'local modified');
  assert.equal(counts(await f.sync.status({ project: 'app' })).local_modified, 1);
});

test('a plan applies only through the same authenticated identity and transport guarantees it was previewed with', async t => {
  const f = await fixture(t);
  await f.put('file.txt', 'content');
  const preview = await f.sync.plan({ project: 'app', direction: 'push' });
  assert(!JSON.stringify(preview).includes(f.remote.identity), 'the identity never leaves the server');
  // e.g. `gh auth switch`, a replaced credential, or gh installed between preview and apply.
  f.remote.identity = 'memory:two';
  await assert.rejects(f.sync.apply({ plan_id: planId(preview) }), (error: unknown) => error instanceof RemoteError && error.code === 'CONFLICT' && /identity/.test(error.message));
  assert.equal(f.remote.commits, 0, 'nothing was written by the other identity');
  assert.equal(f.remote.files.size, 0);
  const fresh = await f.sync.plan({ project: 'app', direction: 'push' });
  assert.equal((await f.sync.apply({ plan_id: planId(fresh) })).files_changed, 1);
});

test('two projects that share one destination never apply concurrently', async t => {
  const f = await fixture(t);
  const second = path.join(f.base, 'second');
  await mkdir(second);
  const config: RuntimeConfig = {
    ...f.config, roots: [...f.config.roots, second],
    projects: { ...f.config.projects, other: { localPath: second, remote: 'origin', allowPush: true, allowPull: true } },
  };
  const sync = f.service(config);
  t.after(() => sync.close());
  await f.put('a.txt', 'from app');
  await writeFile(path.join(second, 'b.txt'), 'from other');
  const first = await sync.plan({ project: 'app', direction: 'push' });
  const other = await sync.plan({ project: 'other', direction: 'push' });
  let active = 0; let overlap = false;
  const original = f.remote.connect.bind(f.remote);
  f.remote.connect = () => {
    const remote = original();
    const commit = remote.commit.bind(remote);
    return { ...remote, commit: async (changes, options) => {
      active++; if (active > 1) overlap = true;
      await new Promise(resolve => setTimeout(resolve, 50));
      try { return await commit(changes, options); } finally { active--; }
    } };
  };
  const results = await Promise.allSettled([sync.apply({ plan_id: planId(first) }), sync.apply({ plan_id: planId(other) })]);
  assert.equal(overlap, false, 'the destination lock serializes applies across projects');
  // The second apply sees the first one's write and refuses its now-stale preview instead of racing it.
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
  const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
  assert(rejected.reason instanceof RemoteError && rejected.reason.code === 'CONFLICT' && /changed after the preview/.test(rejected.reason.message), String(rejected.reason));
  assert.equal(f.remote.commits, 1);
});

test('pull never writes files that configure MCP hosts or agent hooks', async t => {
  const f = await fixture(t);
  for (const [name, data] of [['.mcp.json', '{"mcpServers":{}}'], ['.claude/settings.json', '{"hooks":{}}'], ['.claude/hooks/run.sh', 'echo'], ['.codex/config.toml', 'x=1']] as const) {
    f.remote.set(name, data);
    // Refused while planning, so no plan for such content can exist; the operator can exclude or review the path.
    await assert.rejects(f.sync.plan({ project: 'app', direction: 'pull' }), (error: unknown) => error instanceof RemoteError && error.code === 'ACCESS_DENIED' && /exclude list/.test(error.message), name);
    await assert.rejects(stat(path.join(f.workspace, name)), { code: 'ENOENT' }, name);
    f.remote.files.delete(name);
  }
  // Excluding the path is the explicit operator decision that lets the rest of the project pull.
  f.remote.set('.mcp.json', '{}'); f.remote.set('readme.txt', 'ok');
  const excluded = f.service({ ...f.config, projects: { app: { ...f.config.projects.app!, exclude: ['.mcp.json'] } } });
  t.after(() => excluded.close());
  const preview = await excluded.plan({ project: 'app', direction: 'pull' });
  assert.equal((await excluded.apply({ plan_id: planId(preview) })).files_changed, 1);
  await assert.rejects(stat(path.join(f.workspace, '.mcp.json')), { code: 'ENOENT' });
});

test('push preview refuses files the remote cannot store (flat release assets) before any plan exists', async t => {
  const f = await fixture(t);
  await f.put('app.zip', 'built');
  await mkdir(path.join(f.workspace, 'dist')); await f.put('dist/nested.js', 'nested');
  const original = f.remote.connect.bind(f.remote);
  f.remote.connect = () => ({ ...original(), assertWritable: (name: string) => {
    if (name.includes('/')) throw new RemoteError('INVALID_ARGUMENT', 'Release assets need plain names.');
  } });
  await assert.rejects(f.sync.plan({ project: 'app', direction: 'push' }), (error: unknown) => error instanceof RemoteError && error.code === 'INVALID_ARGUMENT');
  // Excluding the folder makes the same project deployable; pulls are judged by the local tree instead.
  const sync = f.service({ ...f.config, projects: { app: { ...f.config.projects.app!, exclude: ['dist/'] } } });
  t.after(() => sync.close());
  const plan = await sync.plan({ project: 'app', direction: 'push' });
  assert.equal(plan.change_count, 1);
  assert.equal(f.remote.commits, 0);
});
