import { createHash, randomBytes } from 'node:crypto';
import { RemoteError } from '../errors.js';
import { GithubSession, object, parseJson, safeError, type GithubTransport, type JsonObject } from './github-api.js';
import { validateRemotePath } from './paths.js';
import type { GithubReleaseDefinition, RemoteFileSystem, RemoteLimits, RemoteWrite } from './types.js';

/**
 * Plain asset names that GitHub stores unchanged: it renames names with other characters, and a leading or trailing
 * period. Nested paths cannot be release assets.
 */
const ASSET_NAME = /^[A-Za-z0-9_-](?:[A-Za-z0-9._-]{0,253}[A-Za-z0-9_-])?$/u;
/** A replacement is uploaded under this name first and renamed only after the old asset is gone. */
const STAGING_NAME = /^remote-mcp-upload-[0-9a-f]{32}\.tmp$/u;
/** Draft releases have no tag yet, so they are found by scanning the newest releases. */
const MAX_RELEASE_PAGES = 10;
/** GitHub's limit of assets per release. */
const MAX_ASSET_PAGES = 10;
const PAGE_SIZE = 100;
const JSON_ACCEPT = 'application/vnd.github+json' as const;
const NOT_RETRIED = 'No release, upload, deletion or rename was retried.';

interface Asset { readonly id: number; readonly name: string; readonly size: number; readonly digest?: string; readonly revision: string }
interface Release { readonly id: number; readonly assets: ReadonlyMap<string, Asset> }

function releaseError(status: number): RemoteError {
  if (status === 401) return new RemoteError('ACCESS_DENIED', 'GitHub rejected the authentication. Check gh auth status or replace the configured credential.');
  if (status === 403) return new RemoteError('ACCESS_DENIED', 'GitHub denied permission to the release or its assets; publishing release assets requires contents write access.');
  if (status === 404) return new RemoteError('NOT_FOUND', 'The GitHub repository, release or asset was not found, or the identity cannot see it.');
  if (status === 409 || status === 412 || status === 422) return new RemoteError('CONFLICT', 'GitHub rejected the release change. Refresh before retrying.');
  if (status >= 300 && status < 400) return new RemoteError('NOT_SUPPORTED', 'GitHub API redirects are refused. Configure the final API endpoint.');
  return new RemoteError('IO_ERROR', 'The GitHub request failed. Provider response details are not exposed.');
}

function id(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid release or asset id.');
  return value;
}

function sha256(data: Buffer): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

/** True for names this deployer can upload: one plain path component that GitHub keeps as written. */
export function releaseAssetName(name: string): boolean {
  return ASSET_NAME.test(name) && !name.includes('..') && !STAGING_NAME.test(name);
}

/**
 * Release deployer. Each file is one asset of the release named by the configured tag. Uploads are create-only
 * (GitHub refuses a second asset with the same name); a replacement is uploaded under a staging name, the previewed
 * asset is rechecked and deleted, and the upload is renamed into place. Batches are not atomic, and the recheck is
 * not a compare-and-swap, so concurrent changes by others between the recheck and the deletion remain possible.
 * Releases are never deleted and tags never moved; a release is created only when the operator set createRelease.
 */
class GithubReleaseFileSystem implements RemoteFileSystem {
  readonly kind = 'github' as const;
  readonly capabilities = Object.freeze({ conditionalWrites: false, atomicBatch: false });
  readonly identity: string;
  private readonly repository: string;
  private readonly session: GithubSession;
  private snapshot: { readonly release: Release | undefined } | undefined;

  constructor(private readonly definition: GithubReleaseDefinition, private readonly limits: RemoteLimits, transport: GithubTransport) {
    this.repository = `repos/${encodeURIComponent(definition.owner)}/${encodeURIComponent(definition.repo)}/`;
    this.identity = `github:${transport.identity}`;
    this.session = new GithubSession(transport, limits);
  }

  private async json(path: string, signal: AbortSignal, options: { method?: 'GET' | 'POST' | 'PATCH'; body?: JsonObject; tolerate?: readonly number[]; failure?: (status: number) => RemoteError } = {}): Promise<{ status: number; data: unknown }> {
    const method = options.method ?? 'GET';
    const response = await this.session.send({
      method, path: this.repository + path, accept: JSON_ACCEPT,
      ...(options.body === undefined ? {} : { body: Buffer.from(JSON.stringify(options.body), 'utf8') }),
    }, signal, { retryable: method === 'GET', failure: options.failure ?? releaseError, notRetried: NOT_RETRIED, ...(options.tolerate ? { tolerate: options.tolerate } : {}) });
    return { status: response.status, data: response.status >= 200 && response.status < 300 ? parseJson(response.body) : undefined };
  }

  private release(data: unknown): number {
    const release = object(data);
    if (release.tag_name !== this.definition.tag) throw new RemoteError('IO_ERROR', 'GitHub returned a release for a different tag.');
    return id(release.id);
  }

  private asset(data: unknown): Asset & { readonly state: unknown } {
    const asset = object(data);
    if (typeof asset.name !== 'string' || typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) || asset.size < 0) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid release asset.');
    const digest = typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/u.test(asset.digest) ? asset.digest : undefined;
    const assetId = id(asset.id);
    return { id: assetId, name: asset.name, size: asset.size, revision: `asset:${assetId}`, state: asset.state, ...(digest === undefined ? {} : { digest }) };
  }

  /** The release for the tag: the published one, else the single draft carrying that tag name. */
  private async find(signal: AbortSignal): Promise<Release | undefined> {
    const published = await this.json(`releases/tags/${encodeURIComponent(this.definition.tag)}`, signal, { tolerate: [404] });
    let releaseId: number | undefined;
    if (published.status !== 404) releaseId = this.release(published.data);
    else {
      const drafts: number[] = [];
      for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
        const { data } = await this.json(`releases?per_page=${PAGE_SIZE}&page=${page}`, signal);
        if (!Array.isArray(data) || data.length > PAGE_SIZE) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid release list.');
        for (const item of data.map(object)) if (item.draft === true && item.tag_name === this.definition.tag) drafts.push(id(item.id));
        if (data.length < PAGE_SIZE) break;
      }
      if (drafts.length > 1) throw new RemoteError('CONFLICT', `Several draft releases use the tag ${this.definition.tag}. Delete or retag the extra drafts in GitHub, then retry.`);
      releaseId = drafts[0];
    }
    if (releaseId === undefined) return undefined;
    const assets = new Map<string, Asset>();
    let total = 0;
    for (let page = 1; ; page++) {
      if (page > MAX_ASSET_PAGES) throw new RemoteError('LIMIT_EXCEEDED', 'The release lists more assets than GitHub allows.');
      const { data } = await this.json(`releases/${releaseId}/assets?per_page=${PAGE_SIZE}&page=${page}`, signal);
      if (!Array.isArray(data) || data.length > PAGE_SIZE) throw new RemoteError('IO_ERROR', 'GitHub returned an invalid asset list.');
      for (const item of data) {
        const { state, ...asset } = this.asset(item);
        // An interrupted replacement can leave a staging upload behind; it is not one of the project's files.
        if (STAGING_NAME.test(asset.name)) continue;
        if (asset.name.includes('/') || asset.name.includes('\\') || validateRemotePath(asset.name) !== asset.name) throw new RemoteError('IO_ERROR', 'GitHub returned an unsafe release asset name.');
        if (assets.has(asset.name)) throw new RemoteError('IO_ERROR', 'GitHub returned duplicate release asset names.');
        if (state !== 'uploaded') throw new RemoteError('CONFLICT', `The release has an incomplete upload named ${asset.name}. Delete that asset in GitHub, then retry.`);
        total += asset.size;
        if (assets.size >= this.limits.maxFiles || asset.size > this.limits.maxFileBytes || total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The release assets exceed the configured file or byte limit.');
        assets.set(asset.name, asset);
      }
      if (data.length < PAGE_SIZE) break;
    }
    return { id: releaseId, assets };
  }

  private missing(): RemoteError {
    return new RemoteError('NOT_FOUND', `GitHub has no release for the tag ${this.definition.tag} that this identity can see. Create it (for example: gh release create ${this.definition.tag} --draft) or set createRelease in the remote definition.`);
  }

  async list(external?: AbortSignal): ReturnType<RemoteFileSystem['list']> {
    return this.session.run(external, async signal => {
      const release = await this.find(signal);
      if (release === undefined && this.definition.createRelease !== true) throw this.missing();
      this.snapshot = { release };
      return {
        files: [...(release?.assets.values() ?? [])].map(({ name, size, revision }) => ({ path: name, size, revision })).sort((a, b) => a.path.localeCompare(b.path, 'en')),
        revision: release ? `release:${release.id}` : 'release:none',
      };
    });
  }

  assertWritable(file: string): void {
    if (!releaseAssetName(file)) {
      throw new RemoteError('INVALID_ARGUMENT', `Release assets need plain names of letters, digits, ".", "_" and "-" without folders; ${JSON.stringify(file)} cannot be uploaded. Exclude it, or sync the folder that holds the assets.`);
    }
  }

  async read(file: string, external?: AbortSignal): ReturnType<RemoteFileSystem['read']> {
    validateRemotePath(file);
    return this.session.run(external, async signal => {
      const snapshot = this.snapshot ?? { release: await this.find(signal) };
      this.snapshot ??= snapshot;
      const asset = snapshot.release?.assets.get(file);
      if (!asset) throw new RemoteError('NOT_FOUND', 'The asset is absent from the pinned release listing.');
      const response = await this.session.send({ method: 'GET', path: `${this.repository}releases/assets/${asset.id}`, accept: 'application/octet-stream', maxBytes: this.limits.maxFileBytes },
        signal, { retryable: true, failure: releaseError, notRetried: NOT_RETRIED });
      if (response.body.length !== asset.size || (asset.digest !== undefined && sha256(response.body) !== asset.digest)) {
        throw new RemoteError('IO_ERROR', 'GitHub returned asset content that does not match the pinned asset size or digest.');
      }
      return { data: response.body, revision: asset.revision };
    });
  }

  private prepare(changes: readonly RemoteWrite[]): RemoteWrite[] {
    if (!Array.isArray(changes) || changes.length > this.limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'The remote change count exceeds the configured limit.');
    const seen = new Set<string>();
    let total = 0;
    return changes.map(change => {
      const file = validateRemotePath(change.path);
      this.assertWritable(file);
      if (seen.has(file)) throw new RemoteError('INVALID_ARGUMENT', 'A remote batch cannot contain duplicate paths.');
      seen.add(file);
      if (!Buffer.isBuffer(change.data)) throw new RemoteError('INVALID_ARGUMENT', 'Remote file content must be bytes.');
      total += change.data.length;
      if (change.data.length > this.limits.maxFileBytes || total > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'Remote file content exceeds the configured byte limit.');
      return { path: file, data: Buffer.from(change.data), expectedRevision: change.expectedRevision };
    });
  }

  private async create(message: string, signal: AbortSignal): Promise<Release> {
    const { data } = await this.json('releases', signal, {
      method: 'POST',
      body: {
        tag_name: this.definition.tag, name: this.definition.releaseName ?? this.definition.tag, body: message,
        draft: this.definition.draft ?? true, prerelease: this.definition.prerelease ?? false,
        ...(this.definition.target === undefined ? {} : { target_commitish: this.definition.target }),
      },
      failure: status => status === 422 ? new RemoteError('CONFLICT', 'GitHub refused to create the release: the tag may already have one, or the target does not exist. Refresh before retrying.') : releaseError(status),
    });
    return { id: this.release(data), assets: new Map() };
  }

  private async upload(releaseId: number, name: string, data: Buffer, signal: AbortSignal): Promise<Asset> {
    const response = await this.session.send({
      method: 'POST', upload: true, path: `${this.repository}releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
      accept: JSON_ACCEPT, body: data, contentType: 'application/octet-stream',
    }, signal, {
      retryable: false, notRetried: NOT_RETRIED,
      failure: status => status === 422 ? new RemoteError('CONFLICT', 'GitHub refused the upload: an asset with that name exists, or the release is immutable (upload to a draft, then publish).') : releaseError(status),
    });
    const { state, ...asset } = this.asset(parseJson(response.body));
    if (asset.name !== name || asset.size !== data.length || state !== 'uploaded' || (asset.digest !== undefined && asset.digest !== sha256(data))) {
      throw new RemoteError('IO_ERROR', 'GitHub stored the asset with a different name, size or digest.');
    }
    return asset;
  }

  private async remove(assetId: number, signal: AbortSignal): Promise<void> {
    await this.session.send({ method: 'DELETE', path: `${this.repository}releases/assets/${assetId}`, accept: JSON_ACCEPT }, signal, {
      retryable: false, notRetried: NOT_RETRIED,
      failure: status => status === 404 ? new RemoteError('CONFLICT', 'A release asset changed after the preview. Refresh before retrying.') : releaseError(status),
    });
  }

  async commit(changes: Parameters<RemoteFileSystem['commit']>[0], options: Parameters<RemoteFileSystem['commit']>[1]): ReturnType<RemoteFileSystem['commit']> {
    const message = options.message ?? 'Published with Remote MCP';
    if (typeof message !== 'string' || message.trim().length === 0 || Buffer.byteLength(message) > 4_096 || message.includes('\0')) throw new RemoteError('INVALID_ARGUMENT', 'The release notes must contain 1 to 4096 bytes without NUL characters.');
    const writtenPaths: string[] = [];
    let uncertainPath: string | undefined;
    let note = '';
    let previousDeleted = false;
    try {
      return await this.session.run(options.signal, async signal => {
        const prepared = this.prepare(changes);
        // Fresh state, not the pinned snapshot: the release and every previewed asset are rechecked before writing.
        let release = await this.find(signal);
        const current = release ? `release:${release.id}` : 'release:none';
        if (options.expectedRevision !== undefined && options.expectedRevision !== current) throw new RemoteError('CONFLICT', 'The release was created, deleted or replaced after the preview. Refresh before deploying.');
        for (const change of prepared) {
          if ((release?.assets.get(change.path)?.revision ?? null) !== change.expectedRevision) throw new RemoteError('CONFLICT', 'A release asset does not match the previewed revision. Refresh before deploying.');
        }
        if (prepared.length === 0) return { writtenPaths: [], revision: current };
        if (release === undefined) {
          if (this.definition.createRelease !== true) throw this.missing();
          note = ' The release may have been created; refresh remote state before retrying.';
          release = await this.create(message, signal);
          note = '';
        }
        for (const change of prepared) {
          const existing = release.assets.get(change.path);
          if (existing === undefined) {
            uncertainPath = change.path;
            await this.upload(release.id, change.path, change.data, signal);
          } else {
            const staging = `remote-mcp-upload-${randomBytes(16).toString('hex')}.tmp`;
            note = ` An upload named ${staging} may remain on the release; delete it in GitHub.`;
            const uploaded = await this.upload(release.id, staging, change.data, signal);
            note = ` The new content remains on the release as ${staging}.`;
            const { status, data } = await this.json(`releases/assets/${existing.id}`, signal, { tolerate: [404] });
            if (status === 404 || this.asset(data).name !== change.path) {
              await this.remove(uploaded.id, signal);
              note = '';
              throw new RemoteError('CONFLICT', 'A release asset changed after the preview. Refresh before deploying.');
            }
            uncertainPath = change.path;
            await this.remove(existing.id, signal);
            previousDeleted = true;
            note = ` The previous asset was deleted and the new content remains on the release as ${staging}; rename it in GitHub or deploy again.`;
            const renamed = await this.json(`releases/assets/${uploaded.id}`, signal, {
              method: 'PATCH', body: { name: change.path },
              failure: status => status === 422 ? new RemoteError('CONFLICT', 'GitHub refused to rename the upload: another asset with that name appeared.') : releaseError(status),
            });
            if (this.asset(renamed.data).name !== change.path) throw new RemoteError('IO_ERROR', 'GitHub renamed the upload to a different name.');
            note = '';
            previousDeleted = false;
          }
          writtenPaths.push(change.path);
          uncertainPath = undefined;
        }
        this.snapshot = undefined;
        return { writtenPaths: [...writtenPaths], revision: `release:${release.id}` };
      });
    } catch (error) {
      const mapped = safeError(error);
      // GitHub's explicit refusals mean the step did not apply, unless the previous asset was already deleted.
      const refused = ['CONFLICT', 'ACCESS_DENIED', 'NOT_FOUND', 'NOT_SUPPORTED', 'INVALID_ARGUMENT', 'LIMIT_EXCEEDED'].includes(mapped.code);
      if (refused && !previousDeleted) uncertainPath = undefined;
      const partial = writtenPaths.length > 0 || uncertainPath !== undefined;
      const failure = new RemoteError(mapped.code, `${mapped.message}${note}${partial ? ' Release batches are not atomic; refresh remote state before retrying because earlier or in-flight changes may have applied.' : ''}`);
      Object.assign(failure, { writtenPaths: [...writtenPaths], ...(uncertainPath === undefined ? {} : { uncertainPath }) });
      throw failure;
    }
  }

  async close(): Promise<void> {
    this.session.close();
  }
}

export function connectGithubRelease(definition: GithubReleaseDefinition, limits: RemoteLimits, transport: GithubTransport): RemoteFileSystem {
  return new GithubReleaseFileSystem(definition, limits, transport);
}
