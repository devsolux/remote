import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fail, isolatedEnv, sha256 } from './common.mjs';
import { releaseContents } from './inspect-source.mjs';

// Installs only an archive whose bytes match its reviewed .sha256 pin; it never edits host settings or the operator profile.
try {
  const { values } = parseArgs({ options: { db: { type: 'string' } }, strict: true });
  if (!values.db) throw new Error('Usage: node scripts/install-db.mjs --db /path/remote-plugin-<version>.zip with REMOTE_DB_DIR naming the target directory.');
  const target = process.env.REMOTE_DB_DIR;
  if (!target || !isAbsolute(target)) throw new Error('Set REMOTE_DB_DIR to an absolute operator-owned directory; nothing was installed.');
  const artifact = resolve(values.db);
  if (!(await lstat(artifact).catch(() => undefined))?.isFile()) throw new Error(`No release archive at ${values.db}; run make package first or pass SKILLS_DB=/path/file.zip.`);
  const bytes = await readFile(artifact); const digest = sha256(bytes);
  const pin = (await readFile(`${artifact}.sha256`, 'utf8').catch(() => ''))?.split(/\s+/u)[0];
  if (!pin) throw new Error(`${basename(artifact)} has no reviewed .sha256 pin beside it; inspect it with make refresh-releases first. Nothing was installed.`);
  if (pin !== digest) throw new Error(`${basename(artifact)} is not the reviewed artifact (SHA-256 differs from its pin); nothing was installed.`);
  const release = releaseContents(bytes);
  if (release.problems.length) throw new Error(`The archive failed inspection: ${release.problems.join('; ')}. Nothing was installed.`);

  let info = await lstat(target).catch(() => undefined);
  if (!info) { await mkdir(target, { recursive: true, mode: 0o700 }); info = await lstat(target); }
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('REMOTE_DB_DIR must be a real directory, not a symlink or file.');
  if (process.platform !== 'win32' && ((process.getuid && info.uid !== process.getuid()) || (info.mode & 0o022))) throw new Error('REMOTE_DB_DIR must be owned by this user and not writable by group or others.');
  const destination = join(target, `remote-${release.version}-${digest.slice(0, 12)}`);
  const existing = await lstat(destination).catch(() => undefined);
  let status = 'UNCHANGED';
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error(`Refusing to replace ${destination}: it is not a directory created by this installer.`);
    for (const [name, entry] of release.files) {
      const current = await readFile(join(destination, name)).catch(() => null);
      if (!current?.equals(entry.data)) throw new Error(`Refusing to overwrite ${destination}: its ${name} differs from the pinned archive.`);
    }
  } else {
    const staging = `${destination}.tmp-${process.pid}`;
    await mkdir(staging, { mode: 0o755 });
    try {
      for (const [name, entry] of release.files) {
        const path = join(staging, name);
        await mkdir(dirname(path), { recursive: true, mode: 0o755 });
        await writeFile(path, entry.data, { flag: 'wx', mode: entry.mode & 0o111 ? 0o755 : 0o644 });
      }
      await rename(staging, destination);
      status = 'INSTALLED';
    } finally { await rm(staging, { recursive: true, force: true }); }
  }

  // Probe the installed copy as a host launches it: an empty private home and no inherited REMOTE_MCP_* policy.
  const home = await mkdtemp(join(await realpath(tmpdir()), 'remote-mcp-install-probe-'));
  try {
    const launch = (file, args) => spawnSync(process.execPath, [file, ...args], { cwd: home, encoding: 'utf8', timeout: 30_000, env: isolatedEnv({ REMOTE_MCP_HOME: join(home, 'home') }) });
    const bundle = join(destination, 'plugin', 'dist', 'remote.mjs');
    const version = launch(bundle, ['--version']);
    if (version.status !== 0 || !version.stdout.includes(release.version)) throw new Error(`The installed runtime failed --version: ${version.stderr.trim().slice(0, 300)}`);
    const config = launch(bundle, ['--check-config']);
    let described = null;
    try { described = JSON.parse(config.stdout); } catch { /* reported below */ }
    if (config.status !== 0 || described?.configured !== false || described?.version !== release.version) throw new Error(`The installed runtime failed its closed --check-config probe: ${config.stderr.trim().slice(0, 300)}`);
    const validator = join(destination, 'scripts', 'validate-packaging.mjs');
    if ((await lstat(validator).catch(() => undefined))?.isFile()) {
      const validated = launch(validator, []);
      if (validated.status !== 0) throw new Error(`The installed manifests failed validation: ${validated.stderr.trim().slice(0, 300)}`);
    }
  } finally { await rm(home, { recursive: true, force: true }); }

  console.log(JSON.stringify({ status, installed: destination, pin: { file: basename(artifact), sha256: digest, version: release.version, kind: release.kind },
    verified: 'pinned SHA-256, ZIP CRC-32 and entry names, required files, --version, closed --check-config and manifest consistency',
    host_settings: 'unchanged', next: `claude plugin marketplace add "${destination}" (or codex plugin marketplace add "${destination}")` }, null, 2));
} catch (error) { fail(error.message); }
