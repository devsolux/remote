import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { RemoteError } from '../src/errors.js';
import { connectS3, type S3Transport } from '../src/remote/s3.js';
import type { PartialCommitError, RemoteLimits, S3Definition } from '../src/remote/types.js';

type Command = Parameters<S3Transport['send']>[0];
const definition: S3Definition = { type: 's3', bucket: 'project-bucket', region: 'eu-central-1', prefix: 'project/', credential: 's3-test' };
const credential = { type: 's3' as const, accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-never-printed' };
const limits: RemoteLimits = { maxFiles: 5, maxFileBytes: 1_024, maxTotalBytes: 4_096, timeoutMs: 1_000 };
const code = (expected: string) => (error: unknown) => error instanceof RemoteError && error.code === expected;
const providerError = (status: number) => Object.assign(new Error(`provider details ${credential.secretAccessKey}`), { $metadata: { httpStatusCode: status } });

class FakeS3 implements S3Transport {
  readonly requests: Command[] = [];
  destroyed = 0;
  constructor(private readonly handle: (command: Command, signal: AbortSignal) => Promise<unknown> | unknown) {}
  async send(command: Command, options: { abortSignal: AbortSignal }): Promise<unknown> {
    this.requests.push(command);
    return this.handle(command, options.abortSignal);
  }
  destroy(): void { this.destroyed++; }
}

test('S3 lists bounded pages under its exact prefix and preserves opaque ETags', async t => {
  const client = new FakeS3(command => {
    assert.ok(command instanceof ListObjectsV2Command);
    assert.equal(command.input.Bucket, definition.bucket);
    assert.equal(command.input.Prefix, 'project/');
    assert.equal(command.input.MaxKeys, 6);
    if (command.input.ContinuationToken === undefined) return {
      Contents: [{ Key: 'project/b.txt', Size: 2, ETag: '"opaque-multipart-2"' }],
      IsTruncated: true, NextContinuationToken: 'next-page',
    };
    assert.equal(command.input.ContinuationToken, 'next-page');
    return { Contents: [{ Key: 'project/a.txt', Size: 3, ETag: '"a"' }], IsTruncated: false };
  });
  const remote = await connectS3(definition, credential, limits, { client });
  t.after(() => remote.close());
  assert.deepEqual(await remote.list(), { files: [
    { path: 'a.txt', size: 3, revision: '"a"' }, { path: 'b.txt', size: 2, revision: '"opaque-multipart-2"' },
  ] });
  assert.deepEqual(remote.capabilities, { conditionalWrites: true, atomicBatch: false });
  assert.equal(client.requests.length, 2);
});

test('S3 rejects escaping paths, unexpected listing paths, duplicate tokens, and oversized snapshots', async () => {
  const client = new FakeS3(() => ({ Contents: [{ Key: 'other-project/file', Size: 1, ETag: '"a"' }], IsTruncated: false }));
  const remote = await connectS3(definition, credential, limits, { client });
  for (const file of ['../escape', '/absolute', 'a//b', 'a/../b', 'a\\b', 'bad\0path', 'C:/drive']) await assert.rejects(remote.read(file), code('INVALID_ARGUMENT'));
  assert.equal(client.requests.length, 0);
  await assert.rejects(remote.list(), code('IO_ERROR'));
  await remote.close();

  const cycling = new FakeS3(() => ({ Contents: [], IsTruncated: true, NextContinuationToken: 'same-token' }));
  const cycleRemote = await connectS3(definition, credential, limits, { client: cycling });
  await assert.rejects(cycleRemote.list(), code('IO_ERROR'));
  assert.equal(cycling.requests.length, 2);
  await cycleRemote.close();

  const oversized = new FakeS3(() => ({ Contents: [{ Key: 'project/large', Size: 1_025, ETag: '"x"' }], IsTruncated: false }));
  const largeRemote = await connectS3(definition, credential, limits, { client: oversized });
  await assert.rejects(largeRemote.list(), code('LIMIT_EXCEEDED'));
  await largeRemote.close();
});

test('S3 reads use the listed ETag precondition and return bounded binary content', async t => {
  const bytes = Buffer.from([0, 255, 128]);
  const client = new FakeS3(command => {
    if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: 'project/file', Size: 3, ETag: '"opaque"' }], IsTruncated: false };
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Key, 'project/file');
    assert.equal(command.input.IfMatch, '"opaque"');
    return { ETag: '"opaque"', ContentLength: 3, Body: Readable.from([bytes]) };
  });
  const remote = await connectS3(definition, credential, limits, { client });
  t.after(() => remote.close());
  await remote.list();
  assert.deepEqual(await remote.read('file'), { data: bytes, revision: '"opaque"' });
});

test('S3 caps streaming reads even when Content-Length is absent and destroys the body', async t => {
  const body = Readable.from([Buffer.alloc(4), Buffer.alloc(4)]);
  const client = new FakeS3(() => ({ ETag: '"x"', Body: body }));
  const remote = await connectS3(definition, credential, { ...limits, maxFileBytes: 5 }, { client });
  t.after(() => remote.close());
  await assert.rejects(remote.read('file'), code('LIMIT_EXCEEDED'));
  assert.equal(body.destroyed, true);
});

test('S3 sends create-only and matching-ETag PUT preconditions without an unconditional fallback', async t => {
  const client = new FakeS3(command => {
    assert.ok(command instanceof PutObjectCommand);
    return { ETag: '"updated"' };
  });
  const remote = await connectS3(definition, credential, limits, { client });
  t.after(() => remote.close());
  const result = await remote.commit([
    { path: 'new', data: Buffer.from('new'), expectedRevision: null },
    { path: 'existing', data: Buffer.from('changed'), expectedRevision: '"old-opaque"' },
  ], {});
  assert.deepEqual(result, { writtenPaths: ['new', 'existing'] });
  const first = client.requests[0] as PutObjectCommand;
  const second = client.requests[1] as PutObjectCommand;
  assert.equal(first.input.IfNoneMatch, '*');
  assert.equal(first.input.IfMatch, undefined);
  assert.equal(second.input.IfMatch, '"old-opaque"');
  assert.equal(second.input.IfNoneMatch, undefined);
  assert.equal(first.input.Key, 'project/new');
  assert.equal(second.input.ContentLength, 7);
  assert.equal(client.requests.length, 2);
});

test('S3 precondition and unsupported-service failures are sanitized and never retried unconditionally', async () => {
  for (const [status, expected] of [[412, 'CONFLICT'], [501, 'NOT_SUPPORTED'], [403, 'ACCESS_DENIED']] as const) {
    const client = new FakeS3(() => { throw providerError(status); });
    const remote = await connectS3(definition, credential, limits, { client });
    await assert.rejects(remote.commit([{ path: 'file', data: Buffer.from('x'), expectedRevision: '"old"' }], {}), error => {
      assert.ok(error instanceof RemoteError);
      assert.equal(error.code, expected);
      assert.ok(!error.message.includes(credential.secretAccessKey));
      return true;
    });
    assert.equal(client.requests.length, 1);
    assert.equal((client.requests[0] as PutObjectCommand).input.IfMatch, '"old"');
    await remote.close();
  }
});

test('S3 reports known partial writes and an uncertain in-flight object on batch failure', async () => {
  for (const uncertain of [false, true]) {
    let writes = 0;
    const client = new FakeS3(() => {
      if (++writes === 1) return { ETag: '"new"' };
      throw uncertain ? new Error(`network ${credential.secretAccessKey}`) : providerError(412);
    });
    const remote = await connectS3(definition, credential, limits, { client });
    await assert.rejects(remote.commit([
      { path: 'one', data: Buffer.from('1'), expectedRevision: null },
      { path: 'two', data: Buffer.from('2'), expectedRevision: '"old"' },
    ], {}), error => {
      assert.ok(error instanceof RemoteError);
      const progress = error as RemoteError & PartialCommitError;
      assert.deepEqual(progress.writtenPaths, ['one']);
      assert.equal(progress.uncertainPath, uncertain ? 'two' : undefined);
      assert.match(error.message, /non-atomic/);
      assert.ok(!error.message.includes(credential.secretAccessKey));
      return true;
    });
    assert.equal(client.requests.length, 2);
    await remote.close();
  }
});

test('S3 validates the complete batch before writing and refuses snapshot-wide revision claims', async t => {
  const client = new FakeS3(() => ({}));
  const remote = await connectS3(definition, credential, limits, { client });
  t.after(() => remote.close());
  await assert.rejects(remote.commit([
    { path: 'valid', data: Buffer.from('x'), expectedRevision: null },
    { path: '../escape', data: Buffer.from('y'), expectedRevision: null },
  ], {}), code('INVALID_ARGUMENT'));
  await assert.rejects(remote.commit([{ path: 'file', data: Buffer.alloc(1_025), expectedRevision: null }], {}), code('LIMIT_EXCEEDED'));
  await assert.rejects(remote.commit([], { expectedRevision: 'snapshot' }), code('NOT_SUPPORTED'));
  assert.equal(client.requests.length, 0);
});

test('S3 endpoint security, deadlines, cancellation, and close remain deterministic', async () => {
  const client = new FakeS3(() => new Promise(() => {}));
  await assert.rejects(connectS3({ ...definition, endpoint: 'http://s3.example.invalid' }, credential, limits, { client }), code('INVALID_CONFIG'));
  await assert.rejects(connectS3({ ...definition, endpoint: 'https://user:secret@s3.example.invalid' }, credential, limits, { client }), code('INVALID_CONFIG'));
  const remote = await connectS3(definition, credential, { ...limits, timeoutMs: 20 }, { client });
  await assert.rejects(remote.list(), code('IO_ERROR'));
  const controller = new AbortController();
  const reading = remote.read('file', controller.signal);
  controller.abort();
  await assert.rejects(reading, code('CANCELLED'));
  const pending = remote.list();
  await remote.close();
  await assert.rejects(pending, code('IO_ERROR'));
  await remote.close();
  assert.equal(client.destroyed, 1);
  await assert.rejects(remote.list(), code('IO_ERROR'));
});

test('S3 named AWS profiles go only to AWS endpoints; expired or broken credentials fail before any request', async () => {
  const client = new FakeS3(() => ({ Contents: [], IsTruncated: false }));
  const profile: S3Definition = { type: 's3', bucket: 'project-bucket', region: 'eu-central-1', awsProfile: 'deploy' };
  const requested: string[] = [];
  const provider = (name: string) => { requested.push(name); return async () => ({ accessKeyId: 'profile-key', secretAccessKey: 'profile-secret-never-printed' }); };
  const remote = await connectS3(profile, undefined, limits, { client, profileProvider: provider });
  assert.equal(remote.identity, 's3:profile:deploy');
  assert.deepEqual(requested, ['deploy']);
  await remote.close();
  // A custom S3-compatible endpoint never receives the operator's AWS identity.
  for (const endpoint of ['https://minio.example.test', 'https://s3.amazonaws.com.evil.example', 'http://s3.eu-central-1.amazonaws.com']) {
    await assert.rejects(connectS3({ ...profile, endpoint, allowInsecure: true }, undefined, limits, { client, profileProvider: provider }), code('INVALID_CONFIG'), endpoint);
  }
  assert.deepEqual(requested, ['deploy'], 'the profile is not even resolved for a refused endpoint');
  await (await connectS3({ ...profile, endpoint: 'https://s3.eu-central-1.amazonaws.com' }, undefined, limits, { client, profileProvider: provider })).close();
  await assert.rejects(connectS3({ ...profile, credential: 's3-test' }, credential, limits, { client }), code('INVALID_CONFIG'));
  await assert.rejects(connectS3({ type: 's3', bucket: 'project-bucket', region: 'eu-central-1' }, undefined, limits, { client }), code('INVALID_CONFIG'));
  await assert.rejects(connectS3(profile, undefined, limits, { client, profileProvider: () => async () => { throw new Error(`profile error ${credential.secretAccessKey}`); } }),
    (error: unknown) => code('ACCESS_DENIED')(error) && !(error as Error).message.includes(credential.secretAccessKey));
  const past = new Date(Date.now() - 60_000);
  await assert.rejects(connectS3(profile, undefined, limits, { client, profileProvider: () => async () => ({ accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c', expiration: past }) }),
    (error: unknown) => error instanceof RemoteError && /expired/.test(error.message));
  await assert.rejects(connectS3(definition, { ...credential, sessionToken: 'session', expiration: past.toISOString() }, limits, { client }),
    (error: unknown) => error instanceof RemoteError && /expired/.test(error.message));
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const temporary = await connectS3(definition, { ...credential, sessionToken: 'session', expiration: future }, limits, { client });
  assert.match(temporary.identity, /^s3:credential:[0-9a-f]{32}$/u);
  assert.equal(client.requests.length, 0, 'connecting performs no S3 request');
  await temporary.close();
});
