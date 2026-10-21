import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { S3ClientConfig } from '@aws-sdk/client-s3';
import { connectS3 } from '../src/remote/s3.js';
import type { RemoteLimits, S3Definition } from '../src/remote/types.js';

interface CapturedRequest {
  readonly protocol: string;
  readonly hostname: string;
  readonly port?: number;
  readonly path: string;
  readonly headers: Record<string, string>;
}

const definition: S3Definition = { type: 's3', bucket: 'project-bucket', region: 'eu-central-1', prefix: 'project', credential: 'fixture' };
const credentials = { type: 's3' as const, accessKeyId: 'fixture-access-key', secretAccessKey: 'fixture-secret-key' };
const limits: RemoteLimits = { maxFiles: 5, maxFileBytes: 1_024, maxTotalBytes: 4_096, timeoutMs: 5_000 };

test('real S3 SDK ignores ambient endpoints and keeps explicit endpoint, signing, and write preconditions', async t => {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'remote s3 sdk '));
  t.after(() => rm(base, { recursive: true, force: true }));
  const configFile = path.join(base, 'aws-config');
  const credentialsFile = path.join(base, 'aws-credentials');
  await writeFile(configFile, '[default]\nendpoint_url = http://profile-global.example.invalid\nservices = fixture\n\n[services fixture]\ns3 =\n  endpoint_url = http://profile-s3.example.invalid\n');
  await writeFile(credentialsFile, '');
  const keys = ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_S3', 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS', 'AWS_USE_FIPS_ENDPOINT', 'AWS_USE_DUALSTACK_ENDPOINT'] as const;
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, {
    AWS_CONFIG_FILE: configFile, AWS_SHARED_CREDENTIALS_FILE: credentialsFile,
    AWS_PROFILE: 'default', AWS_DEFAULT_PROFILE: 'default',
    AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'false', AWS_USE_FIPS_ENDPOINT: 'false', AWS_USE_DUALSTACK_ENDPOINT: 'false',
  });

  const requests: CapturedRequest[] = [];
  // The real SDK resolves, serializes, and signs every request. This terminal
  // transport captures it before any socket can open, including regressions.
  const requestHandler: S3ClientConfig['requestHandler'] = {
    handle: async (request: CapturedRequest) => {
      requests.push(request);
      return { response: { statusCode: 200, headers: { 'content-type': 'application/xml', etag: '"new-revision"' },
        body: Readable.from(['<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>project-bucket</Name><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>']) } };
    },
  };

  for (const scenario of ['service environment', 'global environment', 'shared profile'] as const) {
    delete process.env.AWS_ENDPOINT_URL;
    delete process.env.AWS_ENDPOINT_URL_S3;
    if (scenario === 'service environment') process.env.AWS_ENDPOINT_URL_S3 = 'http://environment-s3.example.invalid';
    if (scenario === 'global environment') process.env.AWS_ENDPOINT_URL = 'http://environment-global.example.invalid';
    const remote = await connectS3(definition, credentials, limits, { requestHandler });
    try {
      assert.deepEqual(await remote.list(), { files: [] });
      const request = requests.at(-1)!;
      assert.equal(request.protocol, 'https:', `${scenario} must not downgrade HTTPS`);
      assert.equal(request.hostname, 'project-bucket.s3.eu-central-1.amazonaws.com', `${scenario} must not replace the configured provider endpoint`);
      assert.match(request.headers.authorization!, /^AWS4-HMAC-SHA256 Credential=fixture-access-key\//);
      assert(!JSON.stringify(request).includes(credentials.secretAccessKey), 'Signing must not transmit the secret key');
    } finally { await remote.close(); }
  }

  process.env.AWS_ENDPOINT_URL_S3 = 'http://environment-s3.example.invalid';
  const custom = await connectS3({ ...definition, endpoint: 'https://storage.example.invalid:9443/api', forcePathStyle: true }, credentials, limits, { requestHandler });
  try {
    await custom.list();
    assert.equal(requests.at(-1)!.hostname, 'storage.example.invalid');
    assert.equal(requests.at(-1)!.port, 9443);
    assert.equal(requests.at(-1)!.protocol, 'https:');
    assert.equal(requests.at(-1)!.path, '/api/project-bucket/');
    const before = requests.length;
    await custom.commit([
      { path: 'new.bin', data: Buffer.from([0, 255, 128]), expectedRevision: null },
      { path: 'existing.bin', data: Buffer.from([1, 254, 127]), expectedRevision: '"reviewed-revision"' },
    ], {});
    assert.equal(requests.length, before + 2);
    assert.equal(requests[before]!.headers['if-none-match'], '*');
    assert.equal(requests[before]!.headers['if-match'], undefined);
    assert.equal(requests[before + 1]!.headers['if-match'], '"reviewed-revision"');
    assert.equal(requests[before + 1]!.headers['if-none-match'], undefined);
    assert.equal(requests[before]!.path, '/api/project-bucket/project/new.bin');
  } finally { await custom.close(); }
});
