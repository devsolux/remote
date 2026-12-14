import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { RuntimeConfig } from './config.js';
import { errorCode, RemoteError } from './errors.js';

/** OS-native comparisons preserve case on POSIX and drive semantics on Windows. */
function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Refusals (private storage, credential locations, protected runtime files) err toward refusing. macOS volumes are
 * case- and normalization-insensitive by default, so `~/.AWS` created after startup is `~/.aws`; Windows' path
 * comparison already ignores case.
 */
function foldedContains(root: string, candidate: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'darwin') return contains(root, candidate);
  const fold = (value: string) => value.normalize('NFC').toLowerCase();
  return contains(fold(root), fold(candidate));
}

/** One immutable authority snapshot, shared by the file and process services. */
export class PathPolicy {
  private readonly roots: readonly string[];
  private readonly protectedPaths: readonly string[];
  private readonly sensitivePaths: readonly string[];
  private readonly allowWrite: boolean;

  constructor(config: RuntimeConfig, private readonly platform: NodeJS.Platform = process.platform) {
    this.roots = Object.freeze([...config.roots].map((root) => path.resolve(root)));
    this.protectedPaths = Object.freeze([...config.protectedPaths].map((item) => path.resolve(item)));
    this.sensitivePaths = Object.freeze([...config.sensitivePaths].map((item) => path.resolve(item)));
    this.allowWrite = config.allowWrite;
  }

  private assertInside(candidate: string): void {
    if (!this.roots.some((root) => contains(root, candidate))) {
      throw new RemoteError('ACCESS_DENIED', 'The path is outside the configured roots.');
    }
    if (this.isSensitive(candidate)) {
      throw new RemoteError('ACCESS_DENIED', 'Remote MCP private configuration, credentials, and state cannot be accessed by file tools.');
    }
  }

  isSensitive(candidate: string): boolean {
    return this.sensitivePaths.some((item) => foldedContains(item, path.resolve(candidate), this.platform));
  }

  assertWritable(canonical?: string): void {
    if (!this.allowWrite) throw new RemoteError('ACCESS_DENIED', 'File mutations are disabled in the startup configuration.');
    if (canonical !== undefined) {
      this.assertInside(canonical);
      if (this.protectedPaths.some((item) => foldedContains(item, canonical, this.platform) || foldedContains(canonical, item, this.platform))) {
        throw new RemoteError('ACCESS_DENIED', 'The operation would modify protected configuration or runtime files.');
      }
    }
  }

  /**
   * File tools never write Git internals or agent-host settings and hooks: these run commands during ordinary
   * `git status`, commits or agent sessions, so a write grant would otherwise act as an execution grant.
   * Ordinary project files (scripts, CI, editor tasks) stay writable; sync has its own mandatory exclusions.
   */
  assertNotCommandControl(canonical: string, subject: 'file' | 'pull' = 'file'): void {
    for (const root of this.roots.filter((item) => contains(item, canonical))) {
      // Compare like case-insensitive filesystems do, including Windows' trailing dot and space stripping.
      const segments = path.relative(root, canonical).split(path.sep)
        .map((segment) => segment.normalize('NFC').toLowerCase().replace(/[ .]+$/u, ''));
      const next = (index: number) => segments[index + 1] ?? '';
      const controlled = segments.some((segment, index) => segment === '.git' || segment === '.mcp.json'
        || (segment === '.claude' && /^(?:settings(?:\.local)?\.json|hooks)$/u.test(next(index)))
        || (segment === '.codex' && next(index) === 'config.toml')
        // Other MCP hosts' project server definitions: each entry names a command the host starts.
        || ((segment === '.vscode' || segment === '.cursor') && next(index) === 'mcp.json')
        || (segment === '.gemini' && next(index) === 'settings.json'));
      if (controlled) {
        throw new RemoteError('ACCESS_DENIED', subject === 'pull'
          ? 'Pull cannot write Git internals or agent-host settings, hooks and MCP definitions (.mcp.json, .claude/settings*.json, .claude/hooks, .codex/config.toml, .vscode/mcp.json, .cursor/mcp.json, .gemini/settings.json): remote content would gain the ability to run commands. Add the path to the project exclude list, or review and copy it manually.'
          : 'File tools cannot modify Git internals or agent-host settings, hooks and MCP definitions; they run commands outside an explicit request. Edit them manually.');
      }
    }
  }

  assertNotRoot(canonical: string): void {
    if (this.roots.some((root) => path.relative(root, canonical) === '')) {
      throw new RemoteError('ACCESS_DENIED', 'An approved root itself cannot be replaced or moved.');
    }
  }

  async resolve(input: string, options: { allowMissing?: boolean } = {}): Promise<string> {
    if (this.roots.length === 0) {
      throw new RemoteError('ACCESS_DENIED', 'No approved roots are configured. Configure Remote MCP roots and restart the server.');
    }
    if (typeof input !== 'string' || input.length === 0 || input.length > 4096 || input.includes('\0')) {
      throw new RemoteError('INVALID_ARGUMENT', 'A path must contain between 1 and 4096 characters and no NUL bytes.');
    }
    if (process.platform === 'win32') {
      // Alternate data streams and device namespaces do not have ordinary file semantics.
      if (/^\\\\[?.]\\/.test(input) || input.slice(path.parse(input).root.length).includes(':')) {
        throw new RemoteError('NOT_SUPPORTED', 'Windows device paths and alternate data streams are unsupported.');
      }
    }
    const absolute = path.resolve(this.roots[0]!, input);
    this.assertInside(absolute);
    const canonical = options.allowMissing
      ? await this.resolveMissing(absolute, 0)
      : await realpath(absolute);
    this.assertInside(canonical);
    return canonical;
  }

  /** Resolve the nearest existing ancestor, including dangling links, before creation. */
  private async resolveMissing(absolute: string, followed: number): Promise<string> {
    if (followed > 40) throw new RemoteError('ACCESS_DENIED', 'Too many symbolic links in the path.');
    try { return await realpath(absolute); }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }

    this.assertNotRoot(absolute); // A root removed after startup must not be recreated implicitly.
    const parent = path.dirname(absolute);
    if (parent === absolute) throw new RemoteError('NOT_FOUND', 'An approved parent directory is unavailable.');
    const canonicalParent = await this.resolveMissing(parent, followed);
    this.assertInside(canonicalParent);
    const candidate = path.join(canonicalParent, path.basename(absolute));
    let isLink: boolean;
    try { isLink = (await lstat(candidate)).isSymbolicLink(); }
    catch (error) {
      if (errorCode(error) === 'ENOENT') return candidate;
      throw error;
    }
    if (!isLink) return candidate;
    const target = path.resolve(canonicalParent, await readlink(candidate));
    this.assertInside(target);
    return this.resolveMissing(target, followed + 1);
  }
}
