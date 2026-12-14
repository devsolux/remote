import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, constants, lstat, readdir, readFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const readJSON = async path => JSON.parse(await readFile(resolve(root, path), 'utf8'));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function fail(message) { console.error(message); process.exitCode = 1; }
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (result.error || result.status !== 0) throw new Error(`${command} failed with status ${result.status ?? 'unavailable'}`);
  return result;
}
/** Child environment without inherited REMOTE_MCP_* policy, so probes never read the operator's profile. */
export function isolatedEnv(settings = {}) {
  const env = { ...process.env, NODE_PATH: '' };
  for (const key of Object.keys(env)) if (key.startsWith('REMOTE_MCP_')) delete env[key];
  return { ...env, ...settings };
}
/** PATH lookup only; the program is never executed. */
export async function onPath(name) {
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      try { await access(join(directory, name + suffix), constants.X_OK); return join(directory, name + suffix); } catch { /* keep looking */ }
    }
  }
  return null;
}

/**
 * The installable plugin lives in plugin/, apart from the development package.json and lockfile at the
 * repository root: hosts copy only the plugin directory, and Claude Code installs npm packages for a plugin
 * whose root holds a package.json and a lockfile. The marketplaces at the root point to ./plugin.
 */
export const PLUGIN_DIR = 'plugin';
export const BUNDLE = `${PLUGIN_DIR}/dist/remote.mjs`;
export const LICENSES = `${PLUGIN_DIR}/dist/THIRD_PARTY_LICENSES.txt`;
const HOST_FILES = [
  '.agents/plugins/marketplace.json', '.claude-plugin/marketplace.json', `${PLUGIN_DIR}/.claude-plugin/plugin.json`,
  `${PLUGIN_DIR}/.mcp.json`, `${PLUGIN_DIR}/plugin.json`, `${PLUGIN_DIR}/mcp.json`, `${PLUGIN_DIR}/LICENSE`, `${PLUGIN_DIR}/NOTICE`,
];
const BUNDLE_FILES = [BUNDLE, LICENSES];

/** Complete source release: never private profiles, credentials, baselines, dependency trees, logs or caches. */
export const RELEASE_ENTRIES = [
  ...HOST_FILES, '.gitattributes', '.gitignore', '.npmrc', '.gitleaks.toml', '.trivyignore.yaml', '.pre-commit-config.yaml',
  'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.test.json',
  'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'SECURITY.md', 'AGENTS.md', 'CLAUDE.md', 'Makefile', 'remote.sh', 'SOURCE-MANIFEST.json',
  'probe/package.json', 'probe/package-lock.json', 'probe/sdk-client.mjs',
  'src', 'test', 'scripts', 'schemas', 'docs', ...BUNDLE_FILES,
];
/** Installable marketplace root: the marketplaces, the plugin directory, notices, documentation and its self-check. */
export const PLUGIN_ENTRIES = [
  ...HOST_FILES, 'package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'SECURITY.md',
  'docs', ...BUNDLE_FILES, 'scripts/validate-packaging.mjs',
];
/** Fixed modes keep archives identical across checkouts whose executable bits differ. */
const EXECUTABLES = new Set([BUNDLE, 'remote.sh']);
const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** Regular files under the given entries, sorted; links, devices and operating-system junk never enter a release. */
export async function collectFiles(entries) {
  const files = [];
  const seen = new Set();
  async function collect(relative) {
    const key = relative.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new Error(`Release path collides on case-insensitive filesystems: ${relative}`);
    seen.add(key);
    const info = await lstat(resolve(root, relative));
    if (info.isSymbolicLink()) throw new Error(`Refusing to package a symbolic link: ${relative}`);
    if (info.isDirectory()) {
      for (const entry of (await readdir(resolve(root, relative))).sort()) if (!JUNK.has(entry)) await collect(`${relative}/${entry}`);
    } else if (info.isFile()) files.push(relative);
    else throw new Error(`Unsupported release entry: ${relative}`);
  }
  for (const entry of entries) await collect(entry);
  return files.sort();
}

/** Standard ZIP (deflate), stable timestamps and ordering; no system zip, ZIP64 or runtime dependency. */
export async function zipFiles(files, prefix) {
  const localParts = []; const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(`${prefix}/${file}`);
    const bytes = await readFile(resolve(root, file));
    const compressed = deflateRawSync(bytes, { level: 9 });
    const checksum = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8); local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(checksum, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((EXECUTABLES.has(file) ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    localParts.push(local, name, compressed); centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
    if (offset > 0xffffffff || files.length > 0xffff) throw new Error('Archive exceeds the non-ZIP64 limits.');
  }
  const centralBytes = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBytes, end]);
}

/** Reads a release ZIP: stored or deflated entries with verified sizes and CRC-32; rejects unsafe or duplicate names. */
export function unzip(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > bytes.length) throw new Error('Not a ZIP archive: the end-of-central-directory record is missing.');
  const count = bytes.readUInt16LE(end + 10);
  let cursor = bytes.readUInt32LE(end + 16);
  const entries = []; const seen = new Set();
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Corrupt ZIP central directory.');
    const flags = bytes.readUInt16LE(cursor + 8); const method = bytes.readUInt16LE(cursor + 10);
    const checksum = bytes.readUInt32LE(cursor + 16); const compressedSize = bytes.readUInt32LE(cursor + 20); const size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28); const extraLength = bytes.readUInt16LE(cursor + 30); const commentLength = bytes.readUInt16LE(cursor + 32);
    const mode = (bytes.readUInt32LE(cursor + 38) >>> 16) & 0o777; const offset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x1) throw new Error(`Encrypted ZIP entries are not supported: ${name}`);
    if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[a-zA-Z]:/u.test(name)
      || name.split('/').some(segment => segment === '..' || segment === '.')) throw new Error(`Unsafe ZIP entry name: ${JSON.stringify(name)}`);
    if (seen.has(name)) throw new Error(`Duplicate ZIP entry: ${name}`);
    seen.add(name);
    if (name.endsWith('/')) continue;
    if (offset + 30 > end || bytes.readUInt32LE(offset) !== 0x04034b50) throw new Error(`Corrupt ZIP local header: ${name}`);
    const start = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    const raw = bytes.subarray(start, start + compressedSize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : null;
    if (!data) throw new Error(`Unsupported ZIP compression method ${method}: ${name}`);
    if (data.length !== size || crc32(data) !== checksum) throw new Error(`ZIP entry failed its size or CRC-32 check: ${name}`);
    entries.push({ name, data, mode });
  }
  return entries;
}

/** Splits `remote-mcp push|pull PROJECT` output into its JSON documents; lenient mode skips diagnostic text between them. */
export function jsonDocuments(text, { lenient = false } = {}) {
  const documents = [];
  let depth = 0; let start = -1; let quoted = false; let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (depth === 0) {
      if (char === '{') { depth = 1; start = index; }
      else if (!lenient && !/\s/u.test(char)) throw new Error(`Unexpected text outside a JSON document at offset ${index}.`);
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) documents.push(JSON.parse(text.slice(start, index + 1)));
  }
  if (depth !== 0) throw new Error('The JSON output is truncated.');
  return documents;
}

/** A preview: the plan event, every page of entries, and any apply or progress record that followed it. */
export function parsePlan(text, label, options = {}) {
  const documents = jsonDocuments(text, options);
  const plan = documents.find(document => document.event === 'plan');
  if (!plan || typeof plan.plan_id !== 'string' || !['push', 'pull'].includes(plan.direction) || typeof plan.project !== 'string') {
    throw new Error(`${label} holds no plan. Save one with: node plugin/dist/remote.mjs push|pull PROJECT > preview.json`);
  }
  const pages = documents.filter(document => document.event === 'plan_page' && document.plan_id === plan.plan_id);
  const entries = [plan, ...pages].flatMap(document => document.entries?.items ?? []);
  const progress = documents.find(document => document.progress && typeof document.progress === 'object')?.progress;
  return { plan, entries, applied: documents.find(document => document.event === 'applied'), progress };
}
export const readPlan = async (file, options = {}) => parsePlan(await readFile(file, 'utf8'), file, options);
