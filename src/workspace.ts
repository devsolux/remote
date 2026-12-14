import { constants } from 'node:fs';
import { link, lstat, mkdir, open, opendir, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import ignore from 'ignore';
import { checkCancelled, errorCode, RemoteError } from './errors.js';
import { PathPolicy } from './path-policy.js';
import { validateRemotePath } from './remote/paths.js';
import type { RemoteLimits } from './remote/types.js';

export interface FileSnapshot {
  readonly hash: string;
  readonly size: number;
  readonly revision?: string;
}

export interface Snapshot {
  readonly files: Map<string, FileSnapshot>;
  readonly directories?: readonly string[];
  readonly revision?: string;
  /** Paths whose contents are a private key: never compared, transferred or shown, whatever their name. */
  readonly privateKeys?: readonly string[];
}

/**
 * True when a file's contents start (after an optional UTF-8 byte-order mark and whitespace) with a private key:
 * any PEM `-----BEGIN … PRIVATE KEY-----` armor (OpenSSH, PKCS#1/#8, EC, DSA, encrypted, PGP key blocks) or a PuTTY
 * key file. Only the start counts, so documentation that quotes a key header inside other text still syncs.
 */
export function privateKeyContent(data: Buffer): boolean {
  let start = data.subarray(0, 4096).toString('latin1');
  if (start.startsWith('\u00ef\u00bb\u00bf')) start = start.slice(3);
  return /^\s*(?:-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:)/u.test(start);
}

export function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Credential files sync never transfers in either direction or previews, whatever ignore files or negations say:
 * package-registry and HTTP credentials, Git's credential store, SSH private keys, PEM/key files, PKCS#12, Java and
 * KeePass key stores, AWS/SSH/GnuPG directories, database, PyPI, s3cmd/boto, Terraform and Vault tokens, Remote MCP's
 * own vault files, and (by parent directory, since the names alone are common) GitHub CLI's hosts.yml, Docker's
 * config.json and kubectl's config. Files whose contents are a private key are excluded by content as well.
 */
const SECRET_NAMES = new Set([
  '.npmrc', '.netrc', '_netrc', '.git-credentials', '.aws', '.ssh', '.gnupg', '.pgpass', '.pypirc',
  '.my.cnf', '.s3cfg', '.boto', '.dockercfg', '.terraformrc', 'terraform.rc', '.vault-token',
  'credentials.vault.json', 'vault.key.dpapi.json',
]);
const SECRET_PATTERN = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?$|\.(?:pem|key|ppk|p12|pfx|jks|keystore|kdbx)$/u;
const SECRET_IN_DIRECTORY: ReadonlyMap<string, string> = new Map([['gh', 'hosts.yml'], ['.docker', 'config.json'], ['.kube', 'config']]);

/** A shared filter makes local and remote comparisons use the same project boundary. */
export class ProjectFilter {
  private readonly rules;
  readonly fingerprint: string;

  constructor(patterns: readonly string[], gitignore: string, remoteignore: string) {
    this.rules = ignore({ ignorecase: false }).add(gitignore).add(remoteignore).add([...patterns]);
    this.fingerprint = sha256(JSON.stringify([patterns, gitignore, remoteignore]));
  }

  excludes(relative: string, directory = false): boolean {
    const parts = relative.toLowerCase().split('/');
    if (parts.some(part => part === '.git' || part === 'node_modules' || part === '.devsolux' ||
      part === '.env' || part.startsWith('.env.') || /^\.remote-mcp-.+\.tmp$/u.test(part) ||
      SECRET_NAMES.has(part) || SECRET_PATTERN.test(part))) return true;
    if (parts.some((part, index) => index > 0 && SECRET_IN_DIRECTORY.get(parts[index - 1]!) === part)) return true;
    return this.rules.ignores(directory ? `${relative}/` : relative);
  }
}

/** Only regular, portable files participate in sync. Symlinks never cross a project boundary. */
export class LocalWorkspace {
  constructor(
    readonly root: string,
    private readonly policy: PathPolicy,
    private readonly limits: RemoteLimits,
  ) {}

  async assertRoot(): Promise<void> {
    if (await this.policy.resolve(this.root) !== this.root || !(await lstat(this.root)).isDirectory()) {
      throw new RemoteError('CONFLICT', 'The local project directory changed. Restart Remote MCP after checking its configuration.');
    }
  }

  private async resolve(relative: string, allowMissing = false): Promise<string> {
    validateRemotePath(relative);
    await this.assertRoot();
    const absolute = path.join(this.root, ...relative.split('/'));
    const canonical = await this.policy.resolve(absolute, { allowMissing });
    if (!contains(this.root, canonical) || canonical !== absolute) {
      throw new RemoteError('ACCESS_DENIED', 'Synchronization cannot follow symbolic links or leave its local project directory.');
    }
    // Resolve also checks canonical containment. Inspect each lexical component so
    // even in-project links are rejected, including links that resolve to themselves.
    let current = this.root;
    for (const component of relative.split('/')) {
      current = path.join(current, component);
      try {
        if ((await lstat(current)).isSymbolicLink()) {
          throw new RemoteError('ACCESS_DENIED', 'Synchronization does not follow symbolic links.');
        }
      } catch (error) {
        if (allowMissing && errorCode(error) === 'ENOENT') break;
        throw error;
      }
    }
    return canonical;
  }

  async read(relative: string, signal?: AbortSignal): Promise<{ data: Buffer; hash: string; mode: number }> {
    checkCancelled(signal);
    const canonical = await this.resolve(relative);
    const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await file.stat();
      if (!before.isFile() || before.nlink !== 1) throw new RemoteError('NOT_SUPPORTED', 'Sync supports regular files with a single hard link.');
      if (before.size > this.limits.maxFileBytes) throw new RemoteError('LIMIT_EXCEEDED', 'A local file exceeds maxFileBytes. Exclude it or raise the configured limit.');
      if (await this.resolve(relative) !== canonical) throw new RemoteError('CONFLICT', 'A local path changed during synchronization.');
      // The path re-check is textual; the descriptor must also be the file that path names now.
      const named = await lstat(canonical);
      if (named.dev !== before.dev || named.ino !== before.ino) throw new RemoteError('CONFLICT', 'A local path changed during synchronization.');
      const buffer = Buffer.alloc(Math.min(before.size + 1, this.limits.maxFileBytes + 1));
      let used = 0;
      while (used < buffer.length) {
        checkCancelled(signal);
        const { bytesRead } = await file.read(buffer, used, Math.min(65_536, buffer.length - used), used);
        if (bytesRead === 0) break;
        used += bytesRead;
      }
      const after = await file.stat();
      if (used !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
        throw new RemoteError('CONFLICT', 'A local file changed while being read. Retry the operation.');
      }
      const data = buffer.subarray(0, used);
      return { data, hash: sha256(data), mode: after.mode & 0o777 };
    } finally { await file.close(); }
  }

  async filter(patterns: readonly string[], signal?: AbortSignal): Promise<ProjectFilter> {
    const readRules = async (file: string): Promise<string> => {
      try {
        const { data } = await this.read(file, signal);
        if (data.length > 65_536) throw new RemoteError('LIMIT_EXCEEDED', 'Project ignore files must be at most 64 KiB.');
        try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
        catch { throw new RemoteError('INVALID_CONFIG', 'Project ignore files must contain valid UTF-8 text.'); }
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return '';
        throw error;
      }
    };
    return new ProjectFilter(patterns, await readRules('.gitignore'), await readRules('.remoteignore'));
  }

  async snapshot(filter: ProjectFilter, signal?: AbortSignal): Promise<Snapshot> {
    await this.assertRoot();
    const files = new Map<string, FileSnapshot>();
    const directories: string[] = [];
    const privateKeys: string[] = [];
    const portableNames = new Set<string>();
    const pending = [''];
    let bytes = 0;
    let examined = 0;
    while (pending.length > 0) {
      checkCancelled(signal);
      const relativeDirectory = pending.pop()!;
      const absolute = relativeDirectory === '' ? this.root : await this.resolve(relativeDirectory);
      const names: string[] = [];
      for await (const entry of await opendir(absolute)) {
        checkCancelled(signal);
        examined++;
        if (examined > this.limits.maxFiles * 4 + 100) throw new RemoteError('LIMIT_EXCEEDED', 'The project contains too many directory entries. Exclude generated directories or raise maxSyncFiles.');
        names.push(entry.name);
      }
      names.sort();
      const children: string[] = [];
      for (const name of names) {
        checkCancelled(signal);
        const relative = relativeDirectory === '' ? name : `${relativeDirectory}/${name}`;
        const native = path.join(absolute, name);
        if (this.policy.isSensitive(native) || filter.excludes(relative)) continue;
        const info = await lstat(native);
        if (filter.excludes(relative, info.isDirectory())) continue;
        validateRemotePath(relative);
        const portable = relative.normalize('NFC').toLowerCase();
        if (portableNames.has(portable)) throw new RemoteError('NOT_SUPPORTED', 'Case or Unicode filename collisions cannot be synchronized portably.');
        portableNames.add(portable);
        if (info.isSymbolicLink()) throw new RemoteError('NOT_SUPPORTED', 'A project contains a symbolic link. Exclude symlinks with .remoteignore before syncing.');
        if (info.isDirectory()) { children.push(relative); directories.push(relative); }
        else if (info.isFile()) {
          if (files.size >= this.limits.maxFiles) throw new RemoteError('LIMIT_EXCEEDED', 'The local project exceeds maxSyncFiles.');
          const content = await this.read(relative, signal);
          bytes += content.data.length;
          if (bytes > this.limits.maxTotalBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The local project exceeds maxSyncBytes.');
          if (privateKeyContent(content.data)) privateKeys.push(relative);
          else files.set(relative, { hash: content.hash, size: content.data.length });
        } else throw new RemoteError('NOT_SUPPORTED', 'Special local files cannot be synchronized. Exclude them with .remoteignore.');
      }
      pending.push(...children.reverse());
    }
    return { files, directories, privateKeys };
  }

  async assertWritable(relative: string): Promise<void> {
    const canonical = await this.resolve(relative, true);
    this.policy.assertWritable(canonical);
    this.policy.assertNotRoot(canonical);
    // Pulled remote content must not become an execution grant, exactly as for file tools.
    this.policy.assertNotCommandControl(canonical, 'pull');
    let parent = this.root;
    const parts = relative.split('/');
    for (const [index, component] of parts.entries()) {
      let seen = 0;
      for await (const entry of await opendir(parent)) {
        if (++seen > this.limits.maxFiles * 4 + 100) throw new RemoteError('LIMIT_EXCEEDED', 'A local target directory contains too many entries.');
        if (entry.name !== component && entry.name.normalize('NFC').toLowerCase() === component.normalize('NFC').toLowerCase()) {
          throw new RemoteError('CONFLICT', 'A local target conflicts with an existing filename spelling on another operating system.');
        }
      }
      parent = path.join(parent, component);
      let info;
      try { info = await lstat(parent); }
      catch (error) { if (errorCode(error) === 'ENOENT') break; throw error; }
      if (info.isSymbolicLink() || (index < parts.length - 1 ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
        throw new RemoteError('CONFLICT', 'A local target or its parent has an incompatible file type.');
      }
    }
  }

  /** Atomic per-file update; the caller serializes batches and reports partial progress. */
  async write(relative: string, bytes: Buffer, expectedHash: string | null, signal?: AbortSignal): Promise<void> {
    checkCancelled(signal);
    if (bytes.length > this.limits.maxFileBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The file exceeds maxFileBytes.');
    await this.assertWritable(relative);
    const canonical = await this.resolve(relative, true);
    const segments = relative.split('/').slice(0, -1);
    let parent = '';
    for (const segment of segments) {
      parent = parent === '' ? segment : `${parent}/${segment}`;
      const directory = await this.resolve(parent, true);
      this.policy.assertWritable(directory);
      try { await mkdir(directory, { mode: 0o755 }); }
      catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
      if (!(await lstat(directory)).isDirectory()) throw new RemoteError('CONFLICT', 'A local parent directory was replaced.');
    }
    const prior = async () => {
      try { return await this.read(relative, signal); }
      catch (error) { if (errorCode(error) === 'ENOENT') return undefined; throw error; }
    };
    const before = await prior();
    if ((before?.hash ?? null) !== expectedHash) throw new RemoteError('CONFLICT', 'A local target changed after the sync preview.');
    const temporary = path.join(path.dirname(canonical), `.remote-mcp-${randomUUID()}.tmp`);
    let created = false;
    let committed = false;
    let failed = false;
    try {
      // Replacements stage privately, then take the prior mode; new files get the process umask like any other new file.
      const file = await open(temporary, 'wx', before ? 0o600 : 0o666);
      created = true;
      try {
        await file.writeFile(bytes);
        if (before) await file.chmod(before.mode);
        await file.sync();
      } finally { await file.close(); }
      checkCancelled(signal);
      if (await this.resolve(relative, true) !== canonical || (await prior())?.hash !== before?.hash) {
        throw new RemoteError('CONFLICT', 'A local target changed before synchronization committed.');
      }
      await this.assertWritable(relative);
      if (before) await rename(temporary, canonical);
      else await link(temporary, canonical); // Exclusive create; never overwrite an unexpected file.
      committed = true;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      // A leftover temporary file is excluded from sync; its cleanup failure must not mask the transfer's own error.
      if (created) await unlink(temporary).catch(error => {
        if (errorCode(error) === 'ENOENT' || failed) return;
        throw Object.assign(new RemoteError('IO_ERROR', committed
          ? 'A local file was written, but its temporary-file cleanup failed.'
          : 'Local temporary-file cleanup failed before the transfer was confirmed.'), { writtenPaths: committed ? [relative] : [] });
      });
    }
  }
}
