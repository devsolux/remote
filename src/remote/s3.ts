import {
  GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client,
  type GetObjectCommandOutput, type ListObjectsV2CommandOutput, type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { fromIni } from '@aws-sdk/credential-provider-ini';
import { abortError, checkCancelled, RemoteError } from '../errors.js';
import { identityDigest } from './identity.js';
import type { S3Definition, S3Credential, RemoteFileSystem, RemoteLimits } from './types.js';
import { validateRemotePath as relativePath, normalizeRemotePrefix } from './paths.js';
interface AwsCredentialIdentity { readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken?: string; readonly expiration?: Date }
type AwsCredentialIdentityProvider = () => Promise<AwsCredentialIdentity>;
type S3Command = GetObjectCommand | ListObjectsV2Command | PutObjectCommand;
type Change = Parameters<RemoteFileSystem['commit']>[0][number];

/** A narrow SDK seam for deterministic tests; normal calls use the official SDK. */
export interface S3Transport {
  send(command: S3Command, options: { abortSignal: AbortSignal }): Promise<unknown>;
  destroy(): void;
}

function prefixPath(input?: string): string {
  const prefix = normalizeRemotePrefix(input);
  return prefix === '' ? '' : `${prefix}/`;
}

function revision(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1_024 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new RemoteError('NOT_SUPPORTED', 'The S3 service did not supply a usable opaque ETag revision.');
  }
  return value;
}

function mappedError(error: unknown, writing = false): RemoteError {
  if (error instanceof RemoteError) return error;
  const value = typeof error === 'object' && error !== null ? error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } : {};
  const status = value.$metadata?.httpStatusCode;
  if (status === 401 || status === 403) return new RemoteError('ACCESS_DENIED', 'S3 denied the configured credentials or object permission.');
  if (status === 404 || value.name === 'NoSuchKey') return new RemoteError('NOT_FOUND', 'The S3 object or bucket does not exist.');
  if (status === 409 || status === 412) return new RemoteError('CONFLICT', 'The S3 object changed. Refresh before applying the change again.');
  if (status === 501 || status === 301 || status === 307 || (writing && status === 400)) {
    return new RemoteError('NOT_SUPPORTED', 'The configured S3 service did not accept the required operation or write precondition. No unconditional fallback was attempted.');
  }
  return new RemoteError('IO_ERROR', 'The S3 request failed. Provider details and credentials are not exposed.');
}

function validateChanges(changes: readonly Change[], limits: RemoteLimits): Change[] {
  if (!Array.isArray(changes) || changes.length > limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'The remote change count exceeds the configured limit.');
  const seen = new Set<string>();
  let total = 0;
  return changes.map(change => {
    const file = relativePath(change.path);
    if (seen.has(file)) throw new RemoteError('INVALID_ARGUMENT', 'A remote batch cannot contain duplicate paths.');
    seen.add(file);
    if (!Buffer.isBuffer(change.data)) throw new RemoteError('INVALID_ARGUMENT', 'Remote file content must be bytes.');
    total += change.data.length;
    if (change.data.length > limits.maxFileBytes || total > limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'Remote file content exceeds the configured byte limit.');
    if (change.expectedRevision !== null) revision(change.expectedRevision);
    return { path: file, data: Buffer.from(change.data), expectedRevision: change.expectedRevision };
  });
}

class S3FileSystem implements RemoteFileSystem {
  readonly kind = 's3' as const;
  readonly capabilities = Object.freeze({ conditionalWrites: true, atomicBatch: false });
  private readonly prefix: string;
  private readonly shutdown = new AbortController();
  private listedRevisions = new Map<string, string>();
  private closed = false;

  constructor(private readonly definition: S3Definition, private readonly limits: RemoteLimits, private readonly client: S3Transport, readonly identity: string) {
    this.prefix = prefixPath(definition.prefix);
  }

  private key(file: string): string {
    const key = this.prefix + relativePath(file);
    if (Buffer.byteLength(key) > 1_024) throw new RemoteError('INVALID_ARGUMENT', 'The prefixed S3 key exceeds 1024 bytes.');
    return key;
  }

  private async run<T>(external: AbortSignal | undefined, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed) throw new RemoteError('IO_ERROR', 'The remote connection is closed.');
    checkCancelled(external);
    const deadline = new AbortController();
    const signal = AbortSignal.any([deadline.signal, this.shutdown.signal, ...(external ? [external] : [])]);
    const timer = setTimeout(() => deadline.abort(), this.limits.timeoutMs);
    let listener: (() => void) | undefined;
    try {
      return await Promise.race([
        operation(signal),
        new Promise<never>((_, reject) => {
          listener = () => reject(external?.aborted ? abortError(external, 'The remote operation was cancelled.') : new RemoteError('IO_ERROR', 'The S3 operation timed out or the connection closed.'));
          signal.addEventListener('abort', listener, { once: true });
          if (signal.aborted) listener();
        }),
      ]);
    } catch (error) {
      if (signal.aborted) {
        throw external?.aborted ? abortError(external, 'The remote operation was cancelled.') : new RemoteError('IO_ERROR', 'The S3 operation timed out or the connection closed.');
      }
      throw mappedError(error);
    } finally {
      clearTimeout(timer);
      if (listener) signal.removeEventListener('abort', listener);
    }
  }

  async list(external?: AbortSignal): ReturnType<RemoteFileSystem['list']> {
    return this.run(external, async signal => {
      const files: Array<{ path: string; size: number; revision: string }> = [];
      const seen = new Set<string>();
      const tokens = new Set<string>();
      let token: string | undefined;
      let total = 0;
      let scanned = 0;
      for (;;) {
        const result = await this.client.send(new ListObjectsV2Command({
          Bucket: this.definition.bucket, Prefix: this.prefix, MaxKeys: Math.min(1_000, this.limits.maxFiles + 1),
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }), { abortSignal: signal }) as ListObjectsV2CommandOutput;
        checkCancelled(signal);
        if (result.Contents !== undefined && !Array.isArray(result.Contents)) throw new RemoteError('IO_ERROR', 'S3 returned an invalid object listing.');
        for (const entry of result.Contents ?? []) {
          if (++scanned > this.limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'The S3 listing exceeds the configured entry limit. Narrow the configured prefix.');
          if (typeof entry.Key !== 'string' || !entry.Key.startsWith(this.prefix)) throw new RemoteError('IO_ERROR', 'S3 returned an object outside the configured prefix.');
          if (entry.Key.endsWith('/')) continue;
          const file = relativePath(entry.Key.slice(this.prefix.length));
          if (seen.has(file)) throw new RemoteError('IO_ERROR', 'S3 returned duplicate object paths.');
          seen.add(file);
          if (!Number.isSafeInteger(entry.Size) || entry.Size! < 0) throw new RemoteError('IO_ERROR', 'S3 returned an invalid object size.');
          total += entry.Size!;
          if (entry.Size! > this.limits.maxFileBytes || total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The S3 snapshot exceeds the configured byte limit. Narrow the configured prefix.');
          files.push({ path: file, size: entry.Size!, revision: revision(entry.ETag) });
        }
        if (!result.IsTruncated) break;
        if (typeof result.NextContinuationToken !== 'string' || result.NextContinuationToken.length === 0
          || result.NextContinuationToken.length > 8_192 || tokens.has(result.NextContinuationToken)
          || tokens.size >= this.limits.maxFiles) throw new RemoteError('IO_ERROR', 'S3 returned an invalid pagination sequence.');
        token = result.NextContinuationToken;
        tokens.add(token);
      }
      files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
      this.listedRevisions = new Map(files.map(file => [file.path, file.revision]));
      return { files };
    });
  }

  async read(file: string, external?: AbortSignal): ReturnType<RemoteFileSystem['read']> {
    const key = this.key(file);
    return this.run(external, async signal => {
      const expected = this.listedRevisions.get(file);
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.definition.bucket, Key: key,
        ...(expected === undefined ? {} : { IfMatch: expected }),
      }), { abortSignal: signal }) as GetObjectCommandOutput;
      const body = result.Body as unknown as AsyncIterable<Uint8Array> & { destroy?: () => void } | undefined;
      const cancelBody = () => body?.destroy?.();
      signal.addEventListener('abort', cancelBody, { once: true });
      try {
        const currentRevision = revision(result.ETag);
        if (expected !== undefined && currentRevision !== expected) throw new RemoteError('CONFLICT', 'S3 did not honor the snapshot read precondition.');
        if (result.ContentLength !== undefined && (!Number.isSafeInteger(result.ContentLength) || result.ContentLength < 0 || result.ContentLength > this.limits.maxFileBytes)) {
          throw new RemoteError('LIMIT_EXCEEDED', 'The S3 object exceeds the configured file byte limit.');
        }
        if (!body || typeof body[Symbol.asyncIterator] !== 'function') throw new RemoteError('IO_ERROR', 'S3 returned no readable object body.');
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of body) {
          checkCancelled(signal);
          if (!(chunk instanceof Uint8Array)) throw new RemoteError('IO_ERROR', 'S3 returned an invalid object body.');
          length += chunk.byteLength;
          if (length > this.limits.maxFileBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The S3 object exceeds the configured file byte limit.');
          chunks.push(Buffer.from(chunk));
        }
        checkCancelled(signal);
        if (result.ContentLength !== undefined && length !== result.ContentLength) throw new RemoteError('IO_ERROR', 'The S3 object body was incomplete.');
        return { data: Buffer.concat(chunks, length), revision: currentRevision };
      } finally {
        signal.removeEventListener('abort', cancelBody);
        cancelBody();
      }
    });
  }

  async commit(changes: Parameters<RemoteFileSystem['commit']>[0], options: Parameters<RemoteFileSystem['commit']>[1]): ReturnType<RemoteFileSystem['commit']> {
    if (options.expectedRevision !== undefined) throw new RemoteError('NOT_SUPPORTED', 'S3 supports per-object preconditions, not an atomic snapshot revision.');
    const prepared = validateChanges(changes, this.limits);
    for (const change of prepared) this.key(change.path);
    const writtenPaths: string[] = [];
    let uncertainPath: string | undefined;
    try {
      return await this.run(options.signal, async signal => {
        for (const change of prepared) {
          checkCancelled(signal);
          uncertainPath = change.path;
          try {
            await this.client.send(new PutObjectCommand({
              Bucket: this.definition.bucket, Key: this.key(change.path), Body: change.data,
              ContentLength: change.data.length,
              ...(change.expectedRevision === null ? { IfNoneMatch: '*' } : { IfMatch: change.expectedRevision }),
            }), { abortSignal: signal });
          } catch (error) {
            const mapped = mappedError(error, true);
            if (mapped.code === 'CONFLICT' || mapped.code === 'ACCESS_DENIED' || mapped.code === 'NOT_SUPPORTED' || mapped.code === 'NOT_FOUND') uncertainPath = undefined;
            throw mapped;
          }
          writtenPaths.push(change.path);
          uncertainPath = undefined;
          this.listedRevisions.delete(change.path);
        }
        return { writtenPaths };
      });
    } catch (error) {
      const mapped = mappedError(error);
      const failure = new RemoteError(mapped.code, `${mapped.message}${writtenPaths.length || uncertainPath ? ' This batch is non-atomic; refresh remote state before retrying because earlier or in-flight writes may have applied.' : ''}`);
      Object.assign(failure, { writtenPaths: [...writtenPaths], ...(uncertainPath === undefined ? {} : { uncertainPath }) });
      throw failure;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.shutdown.abort();
    this.client.destroy();
  }
}

/** AWS-operated endpoints only: a named AWS profile's credentials are never signed for a third-party S3 service. */
export function awsOperatedEndpoint(endpoint: string | undefined): boolean {
  if (endpoint === undefined) return true;
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  return url.protocol === 'https:' && /(?:^|\.)amazonaws\.com(?:\.cn)?$/u.test(url.hostname);
}

function assertUnexpired(expiration: Date | string | undefined): void {
  if (expiration === undefined) return;
  const time = expiration instanceof Date ? expiration.getTime() : Date.parse(expiration);
  // A margin keeps a long preview or apply from starting with credentials about to lapse.
  if (Number.isFinite(time) && time <= Date.now() + 60_000) {
    throw new RemoteError('ACCESS_DENIED', 'The S3 credentials have expired or expire within a minute. Store fresh temporary credentials with remote-mcp credential set, or refresh the AWS profile session.');
  }
}

export async function connectS3(definition: S3Definition, credential: S3Credential | undefined, limits: RemoteLimits, options: {
  client?: S3Transport;
  /** Exercise the real SDK's endpoint resolution and signing without network I/O in tests. */
  requestHandler?: S3ClientConfig['requestHandler'];
  /** Test seam for a named AWS profile; production reads the operator's shared AWS configuration with fromIni. */
  profileProvider?: (profile: string) => AwsCredentialIdentityProvider;
} = {}): Promise<RemoteFileSystem> {
  if (definition.type !== 's3'
    || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(definition.bucket)
    || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(definition.region)) throw new RemoteError('INVALID_CONFIG', 'Invalid S3 connection configuration.');
  prefixPath(definition.prefix);
  if ((credential === undefined) === (definition.awsProfile === undefined)) throw new RemoteError('INVALID_CONFIG', 'S3 needs exactly one of a saved credential or an awsProfile.');
  if (credential !== undefined && (credential.type !== 's3' || !credential.accessKeyId || !credential.secretAccessKey)) throw new RemoteError('INVALID_CONFIG', 'The S3 credential must contain an access key and secret key.');
  let endpoint: string | undefined;
  if (definition.endpoint !== undefined) {
    let url: URL;
    try { url = new URL(definition.endpoint); } catch { throw new RemoteError('INVALID_CONFIG', 'The S3 endpoint must be an absolute URL.'); }
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(definition.allowInsecure && url.protocol === 'http:'))) {
      throw new RemoteError('INVALID_CONFIG', 'S3 requires HTTPS without embedded credentials; HTTP requires explicit operator opt-in.');
    }
    endpoint = url.toString();
  }
  let resolved: AwsCredentialIdentity;
  let identity: string;
  if (definition.awsProfile !== undefined) {
    if (!awsOperatedEndpoint(endpoint)) throw new RemoteError('INVALID_CONFIG', 'awsProfile credentials are only sent to AWS-operated HTTPS endpoints. Use a saved credential for other S3-compatible services.');
    const provider = (options.profileProvider ?? (profile => fromIni({ profile })))(definition.awsProfile);
    try { resolved = await provider(); }
    catch { throw new RemoteError('ACCESS_DENIED', 'The configured AWS profile could not provide credentials. Check it with the AWS CLI (for example, aws sts get-caller-identity --profile NAME); provider details are not exposed.'); }
    if (typeof resolved?.accessKeyId !== 'string' || !resolved.accessKeyId || typeof resolved.secretAccessKey !== 'string' || !resolved.secretAccessKey) {
      throw new RemoteError('ACCESS_DENIED', 'The configured AWS profile returned incomplete credentials.');
    }
    assertUnexpired(resolved.expiration);
    // Profiles may legitimately rotate temporary keys between preview and apply; the profile is the identity.
    identity = `s3:profile:${definition.awsProfile}`;
  } else {
    assertUnexpired(credential!.expiration);
    resolved = { accessKeyId: credential!.accessKeyId, secretAccessKey: credential!.secretAccessKey,
      ...(credential!.sessionToken === undefined ? {} : { sessionToken: credential!.sessionToken }) };
    identity = `s3:credential:${identityDigest('s3', credential!.accessKeyId, credential!.secretAccessKey, credential!.sessionToken ?? '')}`;
  }
  const client = options.client ?? new S3Client({
    region: definition.region,
    credentials: { accessKeyId: resolved.accessKeyId, secretAccessKey: resolved.secretAccessKey,
      ...(resolved.sessionToken === undefined ? {} : { sessionToken: resolved.sessionToken }) },
    ...(endpoint === undefined ? {} : { endpoint }),
    // Authority comes from this project's definition, never AWS_ENDPOINT_URL*,
    // AWS_PROFILE, or a shared AWS config's endpoint_url (which can be HTTP).
    ignoreConfiguredEndpointUrls: true,
    forcePathStyle: definition.forcePathStyle ?? false,
    followRegionRedirects: false, maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED',
    ...(options.requestHandler === undefined ? {} : { requestHandler: options.requestHandler }),
  });
  return new S3FileSystem(definition, limits, client, identity);
}
