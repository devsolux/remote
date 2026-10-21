import { constants } from 'node:fs';
import { link, lstat, mkdir, open, opendir, rename, stat, unlink } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { RuntimeConfig } from './config.js';
import { checkCancelled, errorCode, publicError, RemoteError } from './errors.js';
import { PathPolicy } from './path-policy.js';
import { serializeMutation as serialize } from './mutations.js';

type Json = Record<string, unknown>;
type ReadResult = { bytes: Buffer; text: string; sha256: string; info: Stats };
type Entry = { path: string; relative_path: string; type: 'file' | 'directory' | 'symlink' | 'other'; depth: number };
type Scan = { examined: number; deadline: number; truncated: boolean; stop_reason?: string };

function hash(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }
function size(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)); }
function integer(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) {
    throw new RemoteError('INVALID_ARGUMENT', `${name} must be an integer between ${min} and ${max}.`);
  }
  return result;
}
function expectedHash(value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new RemoteError('INVALID_ARGUMENT', 'expected_hash must be a lowercase SHA-256 digest.');
}
function decode(bytes: Buffer): string {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new RemoteError('NOT_SUPPORTED', 'Only valid UTF-8 text files are supported.'); }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new RemoteError('NOT_SUPPORTED', 'Binary files and text containing control bytes are unsupported.');
  }
  return text;
}
function textBytes(text: string, limit: number): Buffer {
  if (typeof text !== 'string') throw new RemoteError('INVALID_ARGUMENT', 'Content must be a string.');
  if (Buffer.byteLength(text) > limit) throw new RemoteError('LIMIT_EXCEEDED', 'The content exceeds the configured file size limit.');
  const bytes = Buffer.from(text);
  // Reject unpaired UTF-16 surrogates instead of silently replacing requested content.
  if (decode(bytes) !== text) throw new RemoteError('INVALID_ARGUMENT', 'Content must contain valid Unicode text.');
  return bytes;
}

export class FileService {
  constructor(private readonly config: RuntimeConfig, private readonly policy: PathPolicy) {}

  /** Read from a descriptor, bounded even if another process grows the file. */
  private async read(canonical: string, signal?: AbortSignal): Promise<ReadResult> {
    checkCancelled(signal);
    const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await handle.stat();
      if (!before.isFile()) throw new RemoteError('NOT_SUPPORTED', 'Only regular files are supported.');
      if (before.nlink > 1) throw new RemoteError('NOT_SUPPORTED', 'Reading hard-linked files is unsupported.');
      if (before.size > this.config.maxFileBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The file exceeds the configured file size limit.');
      if (await this.policy.resolve(canonical) !== canonical) throw new RemoteError('CONFLICT', 'The file path changed during access.');
      // The path re-check is textual; the descriptor must also be the file that path names now.
      const named = await lstat(canonical);
      if (named.dev !== before.dev || named.ino !== before.ino) throw new RemoteError('CONFLICT', 'The file path changed during access.');
      const buffer = Buffer.alloc(this.config.maxFileBytes + 1);
      let used = 0;
      while (used < buffer.length) {
        checkCancelled(signal);
        const { bytesRead } = await handle.read(buffer, used, Math.min(65_536, buffer.length - used), used);
        if (bytesRead === 0) break;
        used += bytesRead;
      }
      if (used > this.config.maxFileBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The file exceeds the configured file size limit.');
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || used !== after.size) {
        throw new RemoteError('CONFLICT', 'The file changed while it was being read. Retry the read.');
      }
      const bytes = buffer.subarray(0, used);
      return { bytes, text: decode(bytes), sha256: hash(bytes), info: after };
    } finally { await handle.close(); }
  }

  private fitText(result: Json & { text: string }, budget: number): Json {
    if (size(result) <= budget) return result;
    const original = result.text;
    const shortened: Json & { text: string } = { ...result, text: '', truncated: true, stop_reason: 'output_limit' };
    delete shortened.next_offset;
    if (size(shortened) > budget) throw new RemoteError('LIMIT_EXCEEDED', 'Metadata alone exceeds the configured output limit.');
    let low = 0;
    let high = original.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      shortened.text = original.slice(0, middle);
      if (size(shortened) <= budget) low = middle; else high = middle - 1;
    }
    // Never return half of a Unicode surrogate pair.
    if (low > 0 && /[\uD800-\uDBFF]/.test(original[low - 1]!)) low--;
    shortened.text = original.slice(0, low);
    if ('lines_returned' in shortened) shortened.lines_returned = shortened.text === '' ? 0 : shortened.text.split('\n').length;
    return shortened;
  }

  private async readResult(args: { path: string; offset?: number; length?: number }, budget: number, signal?: AbortSignal): Promise<Json> {
    const offset = integer(args.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
    const length = integer(args.length, 200, 1, 10_000, 'length');
    const canonical = await this.policy.resolve(args.path);
    const file = await this.read(canonical, signal);
    const lines = file.text === '' ? [] : file.text.split('\n');
    const selected = lines.slice(offset, offset + length);
    const next = offset + selected.length;
    return this.fitText({
      path: canonical, text: selected.join('\n'), sha256: file.sha256, bytes: file.bytes.length,
      total_lines: lines.length, offset, lines_returned: selected.length, truncated: next < lines.length,
      ...(next < lines.length ? { next_offset: next } : {}),
    }, budget);
  }

  async readFile(args: { path: string; offset?: number; length?: number }, signal?: AbortSignal): Promise<Json> {
    return this.readResult(args, this.config.maxOutputBytes, signal);
  }

  async readMultipleFiles(args: { paths: string[] }, signal?: AbortSignal): Promise<Json> {
    if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > 20) {
      throw new RemoteError('INVALID_ARGUMENT', 'Provide between 1 and 20 file paths.');
    }
    const files: Json[] = [];
    const result: Json = { files, truncated: false };
    for (const requested of args.paths) {
      checkCancelled(signal);
      const remaining = this.config.maxOutputBytes - size(result) - 32;
      if (remaining < 512) { result.truncated = true; break; }
      let item: Json;
      try { item = await this.readResult({ path: requested }, remaining, signal); }
      catch (error) {
        if (errorCode(error) === 'CANCELLED') throw error;
        item = { path: requested, error: publicError(error) };
      }
      if (size({ ...result, files: [...files, item] }) > this.config.maxOutputBytes) { result.truncated = true; break; }
      files.push(item);
    }
    return result;
  }

  async getFileInfo(args: { path: string }): Promise<Json> {
    const canonical = await this.policy.resolve(args.path);
    const info = await stat(canonical);
    if (!info.isFile() && !info.isDirectory()) throw new RemoteError('NOT_SUPPORTED', 'Only regular files and directories are supported.');
    return { path: canonical, type: info.isFile() ? 'file' : 'directory', bytes: info.size, modified_at: info.mtime.toISOString(), mode: info.mode & 0o777 };
  }

  private timeLeft(scan: Scan, signal?: AbortSignal): boolean {
    checkCancelled(signal);
    if (performance.now() >= scan.deadline) { scan.truncated = true; scan.stop_reason = 'time_limit'; return false; }
    return true;
  }

  private async *walk(root: string, depth: number, scan: Scan, signal?: AbortSignal): AsyncGenerator<Entry> {
    const pending = [{ directory: root, relative: '', level: 0 }];
    while (pending.length > 0) {
      if (!this.timeLeft(scan, signal)) return;
      const current = pending.pop()!;
      const canonical = await this.policy.resolve(current.directory);
      // Do not follow a directory replaced by a link after it was queued.
      if (canonical !== current.directory || (await lstat(current.directory)).isSymbolicLink()) continue;
      const names: string[] = [];
      const directory = await opendir(canonical);
      for await (const entry of directory) {
        if (!this.timeLeft(scan, signal)) return;
        if (scan.examined >= this.config.maxSearchEntries) { scan.truncated = true; scan.stop_reason = 'entry_limit'; return; }
        scan.examined++;
        names.push(entry.name);
      }
      names.sort();
      const children: typeof pending = [];
      for (const name of names) {
        if (!this.timeLeft(scan, signal)) return;
        const itemPath = path.join(canonical, name);
        if (this.policy.isSensitive(itemPath)) continue;
        let info: Stats;
        try { info = await lstat(itemPath); }
        catch (error) { if (errorCode(error) === 'ENOENT') continue; throw error; }
        const type = info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other';
        // Relative paths are portable POSIX paths on every OS, like sync paths.
        const relative = current.relative === '' ? name : `${current.relative}/${name}`;
        yield { path: itemPath, relative_path: relative, type, depth: current.level + 1 };
        if (type === 'directory' && current.level + 1 < depth) children.push({ directory: itemPath, relative, level: current.level + 1 });
      }
      pending.push(...children.reverse());
    }
  }

  async listDirectory(args: { path: string; depth?: number; limit?: number }, signal?: AbortSignal): Promise<Json> {
    const root = await this.policy.resolve(args.path);
    const depth = integer(args.depth, 1, 1, 20, 'depth');
    const limit = integer(args.limit, 200, 1, 1000, 'limit');
    const entries: Entry[] = [];
    const scan: Scan = { examined: 0, deadline: performance.now() + this.config.maxSearchMs, truncated: false };
    for await (const entry of this.walk(root, depth, scan, signal)) {
      if (entries.length >= limit) { scan.truncated = true; scan.stop_reason = 'result_limit'; break; }
      if (size({ path: root, entries: [...entries, entry], ...scan }) > this.config.maxOutputBytes - 128) {
        scan.truncated = true; scan.stop_reason = 'output_limit'; break;
      }
      entries.push(entry);
    }
    return { path: root, entries, examined: scan.examined, truncated: scan.truncated, ...(scan.stop_reason ? { stop_reason: scan.stop_reason } : {}) };
  }

  async searchFiles(args: { path: string; pattern: string; search_type?: 'files' | 'content'; ignore_case?: boolean; max_results?: number }, signal?: AbortSignal): Promise<Json> {
    if (typeof args.pattern !== 'string' || args.pattern.length === 0 || args.pattern.length > 1000) {
      throw new RemoteError('INVALID_ARGUMENT', 'Search pattern must contain between 1 and 1000 characters.');
    }
    const type = args.search_type ?? 'files';
    if (type !== 'files' && type !== 'content') throw new RemoteError('INVALID_ARGUMENT', 'search_type must be files or content.');
    const root = await this.policy.resolve(args.path);
    const limit = integer(args.max_results, 100, 1, 1000, 'max_results');
    const needle = args.ignore_case ? args.pattern.toLowerCase() : args.pattern;
    const matches: Json[] = [];
    let skipped = 0;
    const scan: Scan = { examined: 0, deadline: performance.now() + this.config.maxSearchMs, truncated: false };
    const matchesText = (text: string) => (args.ignore_case ? text.toLowerCase() : text).includes(needle);
    const append = (match: Json): boolean => {
      if (matches.length >= limit) { scan.truncated = true; scan.stop_reason = 'result_limit'; return false; }
      if (size({ path: root, matches: [...matches, match], skipped_files: skipped, ...scan }) > this.config.maxOutputBytes - 128) {
        scan.truncated = true; scan.stop_reason = 'output_limit'; return false;
      }
      matches.push(match); return true;
    };
    outer: for await (const entry of this.walk(root, Number.POSITIVE_INFINITY, scan, signal)) {
      if (entry.type !== 'file') continue;
      if (type === 'files') {
        if (matchesText(entry.relative_path) && !append({ path: entry.path, relative_path: entry.relative_path })) break;
      } else {
        let file: ReadResult;
        try { file = await this.read(await this.policy.resolve(entry.path), signal); }
        catch (error) {
          if (errorCode(error) === 'CANCELLED') throw error;
          if (['NOT_SUPPORTED', 'LIMIT_EXCEEDED', 'ENOENT', 'EACCES', 'EPERM', 'CONFLICT'].includes(errorCode(error) ?? '')) { skipped++; continue; }
          throw error;
        }
        const lines = file.text.split('\n');
        for (let index = 0; index < lines.length; index++) {
          if (!this.timeLeft(scan, signal)) break outer;
          const line = lines[index]!;
          if (matchesText(line)) {
            const preview = this.fitText({ text: line, truncated: false }, Math.min(2048, this.config.maxOutputBytes - 512));
            if (!append({ path: entry.path, relative_path: entry.relative_path, line: index + 1, ...preview })) break outer;
          }
        }
      }
    }
    return { path: root, matches, skipped_files: skipped, examined: scan.examined, truncated: scan.truncated, ...(scan.stop_reason ? { stop_reason: scan.stop_reason } : {}) };
  }

  private async mutationPath(requested: string, allowMissing = true): Promise<string> {
    this.policy.assertWritable();
    const canonical = await this.policy.resolve(requested, { allowMissing });
    this.policy.assertWritable(canonical);
    this.policy.assertNotRoot(canonical);
    this.policy.assertNotCommandControl(canonical);
    return canonical;
  }

  private async unchanged(requested: string, canonical: string): Promise<void> {
    if (await this.mutationPath(requested) !== canonical) throw new RemoteError('CONFLICT', 'The path changed before the operation committed.');
  }

  private async replace(requested: string, canonical: string, bytes: Buffer, prior: ReadResult | undefined, signal?: AbortSignal): Promise<Json> {
    const temporary = path.join(path.dirname(canonical), `.remote-mcp-${randomUUID()}.tmp`);
    let created = false;
    try {
      // Replacements stage privately, then take the prior mode; new files get the process umask like any other new file.
      const file = await open(temporary, 'wx', prior ? 0o600 : 0o666);
      created = true;
      try {
        await file.writeFile(bytes);
        if (prior) await file.chmod(prior.info.mode & 0o777);
        await file.sync();
      } finally { await file.close(); }
      checkCancelled(signal);
      await this.unchanged(requested, canonical);
      if (prior) {
        let current: ReadResult;
        try { current = await this.read(canonical, signal); }
        catch (error) { if (errorCode(error) === 'ENOENT') throw new RemoteError('CONFLICT', 'The file disappeared before the write committed.'); throw error; }
        if (current.sha256 !== prior.sha256 || current.info.ino !== prior.info.ino || current.info.dev !== prior.info.dev) {
          throw new RemoteError('CONFLICT', 'The file changed before the write committed.');
        }
        checkCancelled(signal);
        await rename(temporary, canonical);
        created = false;
      } else {
        // link is an atomic create-if-absent; rename would overwrite a concurrent creator.
        await link(temporary, canonical);
        // Until the temporary name is gone the new file has two links, and reads and sync refuse hard-linked files.
        created = false;
        try { await unlink(temporary); }
        catch (error) {
          if (errorCode(error) !== 'ENOENT') throw new RemoteError('IO_ERROR', `The file was created, but its temporary link ${path.basename(temporary)} could not be removed. Remove it before reading or syncing the file.`);
        }
      }
      return { path: canonical, bytes: bytes.length, sha256: hash(bytes), created: !prior };
    } finally {
      if (created) await unlink(temporary).catch(() => undefined);
    }
  }

  async writeFile(args: { path: string; content: string; expected_hash?: string }, signal?: AbortSignal): Promise<Json> {
    return serialize(async () => {
      checkCancelled(signal);
      const canonical = await this.mutationPath(args.path);
      const bytes = textBytes(args.content, this.config.maxFileBytes);
      let prior: ReadResult | undefined;
      if (args.expected_hash !== undefined) {
        expectedHash(args.expected_hash);
        try { prior = await this.read(canonical, signal); }
        catch (error) { if (errorCode(error) === 'ENOENT') throw new RemoteError('CONFLICT', 'The expected file no longer exists.'); throw error; }
        if (prior.sha256 !== args.expected_hash) throw new RemoteError('CONFLICT', 'The file changed. Read it again before writing.');
      } else {
        const lexical = path.resolve(this.config.roots[0]!, args.path);
        try { await lstat(lexical); throw new RemoteError('CONFLICT', 'The destination exists. Supply its current SHA-256 digest to overwrite it.'); }
        catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
      }
      return this.replace(args.path, canonical, bytes, prior, signal);
    });
  }

  async editBlock(args: { path: string; old_text: string; new_text: string; expected_hash: string; expected_replacements?: number }, signal?: AbortSignal): Promise<Json> {
    return serialize(async () => {
      checkCancelled(signal);
      const canonical = await this.mutationPath(args.path, false);
      expectedHash(args.expected_hash);
      if (typeof args.old_text !== 'string' || args.old_text.length === 0) throw new RemoteError('INVALID_ARGUMENT', 'old_text must not be empty.');
      const oldBytes = textBytes(args.old_text, this.config.maxFileBytes);
      const newBytes = textBytes(args.new_text, this.config.maxFileBytes);
      const expected = integer(args.expected_replacements, 1, 1, 1000, 'expected_replacements');
      const prior = await this.read(canonical, signal);
      if (prior.sha256 !== args.expected_hash) throw new RemoteError('CONFLICT', 'The file changed. Read it again before editing.');
      let count = 0;
      let index = 0;
      while ((index = prior.text.indexOf(args.old_text, index)) !== -1) {
        count++;
        if (count > expected) throw new RemoteError('CONFLICT', `More than ${expected} exact matches were found.`);
        index += args.old_text.length;
      }
      if (count !== expected) throw new RemoteError('CONFLICT', `Expected ${expected} exact matches, found ${count}.`);
      if (prior.bytes.length + count * (newBytes.length - oldBytes.length) > this.config.maxFileBytes) {
        throw new RemoteError('LIMIT_EXCEEDED', 'The edited content would exceed the configured file size limit.');
      }
      const bytes = textBytes(prior.text.split(args.old_text).join(args.new_text), this.config.maxFileBytes);
      const result = await this.replace(args.path, canonical, bytes, prior, signal);
      return { ...result, replacements: count };
    });
  }

  async createDirectory(args: { path: string }, signal?: AbortSignal): Promise<Json> {
    return serialize(async () => {
      checkCancelled(signal);
      const canonical = await this.mutationPath(args.path);
      await this.unchanged(args.path, canonical);
      checkCancelled(signal);
      await mkdir(canonical, { recursive: true });
      return { path: canonical, type: 'directory' };
    });
  }

  async moveFile(args: { source: string; destination: string }, signal?: AbortSignal): Promise<Json> {
    return serialize(async () => {
      checkCancelled(signal);
      const source = await this.mutationPath(args.source, false);
      const destination = await this.mutationPath(args.destination);
      // A move acts on an entry, so accepting a source symlink would silently move its target instead.
      const lexicalSource = path.resolve(this.config.roots[0]!, args.source);
      if ((await lstat(lexicalSource)).isSymbolicLink()) throw new RemoteError('NOT_SUPPORTED', 'Moving symbolic links is unsupported.');
      const lexicalDestination = path.resolve(this.config.roots[0]!, args.destination);
      try { await lstat(lexicalDestination); throw new RemoteError('CONFLICT', 'The destination already exists.'); }
      catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
      const original = await lstat(source);
      if (!original.isFile()) throw new RemoteError('NOT_SUPPORTED', 'Only regular files can be moved.');
      await this.unchanged(args.source, source);
      await this.unchanged(args.destination, destination);
      checkCancelled(signal);
      try { await link(source, destination); }
      catch (error) { if (errorCode(error) === 'EXDEV') throw new RemoteError('NOT_SUPPORTED', 'Moves across filesystems are unsupported.'); throw error; }
      const current = await lstat(source);
      const linked = await lstat(destination);
      if (current.ino !== original.ino || current.dev !== original.dev || linked.ino !== original.ino || linked.dev !== original.dev) {
        // Only remove the link we created; never remove an entry another actor replaced.
        if (linked.ino === original.ino && linked.dev === original.dev) await unlink(destination);
        throw new RemoteError('CONFLICT', 'The source changed during the move.');
      }
      try { await unlink(source); }
      catch {
        throw new RemoteError('IO_ERROR', 'The destination was created, but the source could not be removed. Both paths may exist; inspect them before retrying.');
      }
      return { source, destination, moved: true };
    });
  }
}
