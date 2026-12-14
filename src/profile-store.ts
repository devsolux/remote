import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkCancelled, RemoteError, errorCode } from './errors.js';
import type { Credential } from './remote/types.js';

export interface ProfilePathOptions {
  readonly dataDirectory?: string;
  readonly configPath?: string;
  readonly homeDir?: string;
}

export interface ProfilePaths {
  readonly dataDirectory: string;
  readonly configFile: string;
  readonly explicitConfig: boolean;
}

function absolutePath(value: string, label: string): string {
  if (!path.isAbsolute(value) || value.includes('\0') || value.length > 4096) {
    throw new RemoteError('INVALID_CONFIG', `${label} must be an absolute path without NUL bytes.`);
  }
  const resolved = path.resolve(value);
  if (process.platform === 'win32' && (resolved.startsWith('\\\\') || resolved.slice(2).includes(':'))) {
    throw new RemoteError('INVALID_CONFIG', `${label} must be a local path without alternate data streams.`);
  }
  return resolved;
}

/** An explicit config travels with its credentials and state, in its parent directory. */
export function resolveProfilePaths(env: NodeJS.ProcessEnv = process.env, options: ProfilePathOptions = {}): ProfilePaths {
  const explicit = options.configPath ?? env.REMOTE_MCP_CONFIG;
  const requestedHome = options.dataDirectory ?? env.REMOTE_MCP_HOME;
  const configFile = explicit === undefined ? undefined : absolutePath(explicit, 'The configuration file path');
  if (configFile !== undefined && ['credentials.json', 'state', '.profile.lock'].includes(path.basename(configFile).toLowerCase())) {
    throw new RemoteError('INVALID_CONFIG', 'The configuration filename must not use a reserved private storage name.');
  }
  const dataDirectory = absolutePath(requestedHome ?? (configFile === undefined
    ? path.join(options.homeDir ?? os.homedir(), '.devsolux', 'remote')
    : path.dirname(configFile)), 'The Remote MCP home directory');
  if (path.dirname(dataDirectory) === dataDirectory) {
    throw new RemoteError('INVALID_CONFIG', 'The Remote MCP home must be a dedicated directory, not a filesystem root.');
  }
  const sameDirectory = (left: string, right: string) => process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase() : left === right;
  if (configFile !== undefined && !sameDirectory(path.dirname(configFile), dataDirectory)) {
    throw new RemoteError('INVALID_CONFIG', 'The explicit configuration file must be inside REMOTE_MCP_HOME when both are set.');
  }
  return Object.freeze({ dataDirectory, configFile: configFile ?? path.join(dataDirectory, 'config.json'), explicitConfig: explicit !== undefined });
}

export function resolveDataDirectory(env: NodeJS.ProcessEnv = process.env, options: ProfilePathOptions = {}): string {
  return resolveProfilePaths(env, options).dataDirectory;
}

export function validateProfileName(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(value)
    || ['constructor', 'prototype', '__proto__'].includes(value) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(value)) {
    throw new RemoteError('INVALID_CONFIG', 'Profile names must contain 1–64 ASCII letters, digits, underscores or hyphens, starting with a letter or digit.');
  }
}

/** Private files are never followed through symlinks, including ancestor directories. */
async function assertNoLinks(input: string): Promise<void> {
  const target = absolutePath(input, 'The private storage path');
  const root = path.parse(target).root;
  let current = root;
  for (const segment of target.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let info: Stats;
    try { info = await lstat(current); }
    catch (error) { if (errorCode(error) === 'ENOENT') return; throw error; }
    if (info.isSymbolicLink()) throw new RemoteError('ACCESS_DENIED', 'Private storage paths must not contain symbolic links or junctions.');
    if (current !== target && !info.isDirectory()) throw new RemoteError('ACCESS_DENIED', 'Private storage ancestors must be directories.');
    if (process.platform !== 'win32' && info.isDirectory() && (info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0) {
      throw new RemoteError('ACCESS_DENIED', 'Private storage ancestors must not be writable by other users.');
    }
  }
}

// Fixed PowerShell source, invoked by absolute system path without a shell. Only
// paths/actions enter its stdin; credential contents never enter a subprocess.
// Windows PowerShell 5.1 uses the built-in .NET Framework file ACL APIs.
const WINDOWS_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  # Node writes UTF-8 bytes even when Windows uses a different console code page.
  # Decode the redirected stream explicitly; never change the caller's console.
  $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false)
  try { $request = Microsoft.PowerShell.Utility\ConvertFrom-Json ($reader.ReadToEnd()) }
  finally { $reader.Dispose() }
  $target = [IO.Path]::GetFullPath([string]$request.path)
  $cursor = $target
  while ($cursor) {
    $attributes = [IO.File]::GetAttributes($cursor)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
    $parent = [IO.Path]::GetDirectoryName($cursor)
    if ($parent -eq $cursor) { break }
    $cursor = $parent
  }
  $directory = [IO.Directory]::Exists($target)
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  $inherit = [Security.AccessControl.InheritanceFlags]::None
  if ($directory) { $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' }
  if ($request.action -eq 'protect') {
    if ($directory) { $acl = [Security.AccessControl.DirectorySecurity]::new() }
    else { $acl = [Security.AccessControl.FileSecurity]::new() }
    $acl.SetOwner($user)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($identity in @($user, $system)) {
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
      $acl.AddAccessRule($rule)
    }
    if ($directory) { [IO.Directory]::SetAccessControl($target, $acl) }
    else { [IO.File]::SetAccessControl($target, $acl) }
  }
  if ($directory) { $acl = [IO.Directory]::GetAccessControl($target) }
  else { $acl = [IO.File]::GetAccessControl($target) }
  if ($directory -and -not $acl.AreAccessRulesProtected) { throw 'inheritance' }
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user.Value) { throw 'owner' }
  $seenUser = $false
  $seenSystem = $false
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if (($directory -and $rule.IsInherited) -or $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or $rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'rule' }
    if ($rule.IdentityReference.Value -eq $user.Value) { $seenUser = $true }
    if ($rule.IdentityReference.Value -eq $system.Value) { $seenSystem = $true }
    if ($rule.IdentityReference.Value -ne $user.Value -and $rule.IdentityReference.Value -ne $system.Value) { throw 'principal' }
  }
  if (-not $seenUser -or -not $seenSystem) { throw 'missing rule' }
  [Console]::Out.Write('ok')
} catch { exit 1 }
`;

async function windowsAcl(target: string, action: 'protect' | 'verify'): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  if (!path.win32.isAbsolute(systemRoot) || systemRoot.startsWith('\\\\') || systemRoot.includes('\0')) {
    throw new RemoteError('ACCESS_DENIED', 'A trusted Windows system directory is required to verify private storage ACLs.');
  }
  const powershellDirectory = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const executable = path.win32.join(powershellDirectory, 'powershell.exe');
  await new Promise<void>((resolve, reject) => {
    const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_ACL_SCRIPT, 'utf16le').toString('base64')], {
      windowsHide: true, timeout: 10_000, maxBuffer: 4096,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PSModulePath: path.win32.join(powershellDirectory, 'Modules') },
    }, (error, stdout) => {
      if (error || stdout.trim() !== 'ok') reject(new RemoteError('ACCESS_DENIED', 'Private storage requires a protected Windows ACL owned by this user, granting access only to this user and SYSTEM.'));
      else resolve();
    });
    child.stdin?.on('error', () => { /* The bounded child completion reports failure. */ });
    child.stdin?.end(JSON.stringify({ path: target, action }));
  });
}

function assertPrivateInfo(info: Stats, directory: boolean): void {
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) || (!directory && info.nlink !== 1)) {
    throw new RemoteError('ACCESS_DENIED', 'Private storage requires ordinary directories and singly linked regular files.');
  }
  if (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || (!directory && (info.mode & 0o7000) !== 0))) {
    throw new RemoteError('ACCESS_DENIED', 'Private storage must be owned by this user with permissions 0700 for directories and 0600 for files.');
  }
}

async function verifyPrivatePath(target: string, directory: boolean): Promise<Stats> {
  await assertNoLinks(target);
  const info = await lstat(target);
  assertPrivateInfo(info, directory);
  // Files may inherit these exact two identities from a separately verified
  // protected parent, allowing an operator editor's ordinary atomic save.
  if (process.platform === 'win32') await windowsAcl(target, 'verify');
  return info;
}

/** Creates missing directories privately; existing unsafe directories are never silently repaired. */
export async function ensurePrivateDirectory(directory: string): Promise<void> {
  const target = absolutePath(directory, 'The private storage directory');
  if (path.dirname(target) === target) throw new RemoteError('ACCESS_DENIED', 'A filesystem root cannot be private application storage.');
  await assertNoLinks(target);
  const missing: string[] = [];
  let cursor = target;
  for (;;) {
    try {
      if (!(await lstat(cursor)).isDirectory()) throw new RemoteError('ACCESS_DENIED', 'Private storage ancestors must be directories.');
      break;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      missing.push(cursor);
      cursor = path.dirname(cursor);
    }
  }
  for (const next of missing.reverse()) {
    let created = false;
    try { await mkdir(next, { mode: 0o700 }); created = true; }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
    if (created && process.platform === 'win32') await windowsAcl(next, 'protect');
    await verifyPrivatePath(next, true);
  }
  await verifyPrivatePath(target, true);
}

const DEFAULT_MAX_BYTES = 1_048_576;
const noFollow = process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0);
const nonblocking = process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0);

function validateByteLimit(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 16_777_216) throw new RemoteError('INVALID_ARGUMENT', 'The private JSON byte limit must be between 1 and 16777216.');
}

function sameFile(left: Stats, right: Stats): boolean { return left.dev === right.dev && left.ino === right.ino; }

/** Bounded, no-follow read; missing files return undefined, unsafe or malformed files fail. */
export async function readPrivateJson(filePath: string, maxBytes = DEFAULT_MAX_BYTES): Promise<unknown | undefined> {
  validateByteLimit(maxBytes);
  const target = absolutePath(filePath, 'The private JSON file');
  await assertNoLinks(target);
  try { await verifyPrivatePath(path.dirname(target), true); }
  catch (error) { if (errorCode(error) === 'ENOENT') return undefined; throw error; }
  let before: Stats;
  try { before = await verifyPrivatePath(target, false); }
  catch (error) { if (errorCode(error) === 'ENOENT') return undefined; throw error; }
  const handle = await open(target, constants.O_RDONLY | noFollow | nonblocking);
  try {
    const info = await handle.stat();
    assertPrivateInfo(info, false);
    if (!sameFile(before, info)) throw new RemoteError('CONFLICT', 'The private file changed while it was being opened.');
    if (info.size > maxBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The private JSON file exceeds its byte limit.');
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The private JSON file exceeds its byte limit.');
    const after = await verifyPrivatePath(target, false);
    const current = await handle.stat();
    if (!sameFile(before, after) || current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs) {
      throw new RemoteError('CONFLICT', 'The private file changed during the read.');
    }
    // ignoreBOM: false strips a UTF-8 BOM, which Windows editors and PowerShell commonly write.
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buffer.subarray(0, length))) as unknown; }
    catch { throw new RemoteError('INVALID_CONFIG', 'The private JSON file must contain valid JSON encoded as UTF-8.'); }
  } finally { await handle.close(); }
}

/** Atomic replacement in the same private directory. Call withPrivateLock for read-modify-write. */
export async function writePrivateJson(filePath: string, data: unknown, maxBytes = DEFAULT_MAX_BYTES): Promise<void> {
  validateByteLimit(maxBytes);
  const target = absolutePath(filePath, 'The private JSON file');
  let serialized: string | undefined;
  try { serialized = JSON.stringify(data, null, 2); }
  catch { throw new RemoteError('INVALID_ARGUMENT', 'Private storage accepts JSON values only.'); }
  if (serialized === undefined) throw new RemoteError('INVALID_ARGUMENT', 'Private storage accepts JSON values only.');
  const content = Buffer.from(`${serialized}\n`, 'utf8');
  if (content.length > maxBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The private JSON file exceeds its byte limit.');
  const directory = path.dirname(target);
  await ensurePrivateDirectory(directory);
  let before: Stats | undefined;
  try { before = await verifyPrivatePath(target, false); }
  catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  const temporary = path.join(directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  let renamed = false;
  try {
    if (process.platform === 'win32') await windowsAcl(temporary, 'protect');
    assertPrivateInfo(await handle.stat(), false);
    await handle.writeFile(content);
    await handle.sync();
    const staged = await verifyPrivatePath(temporary, false);
    if (!sameFile(staged, await handle.stat())) throw new RemoteError('CONFLICT', 'Private storage changed during the write.');
    await handle.close();
    let current: Stats | undefined;
    try { current = await verifyPrivatePath(target, false); }
    catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    if ((before === undefined) !== (current === undefined) || (before && current && (!sameFile(before, current)
      || before.size !== current.size || before.mtimeMs !== current.mtimeMs || before.ctimeMs !== current.ctimeMs))) {
      throw new RemoteError('CONFLICT', 'The private file changed before replacement.');
    }
    await verifyPrivatePath(directory, true);
    await rename(temporary, target);
    renamed = true;
    if (!sameFile(staged, await verifyPrivatePath(target, false))) throw new RemoteError('CONFLICT', 'Private storage changed during replacement.');
    if (process.platform !== 'win32') {
      const parent = await open(directory, constants.O_RDONLY | noFollow);
      try { await parent.sync(); }
      finally { await parent.close(); }
    }
  } finally {
    await handle.close().catch(() => undefined);
    if (!renamed) await unlink(temporary).catch(() => undefined);
    content.fill(0);
  }
}

/** Names the holder without trusting or removing the lock: a live process is still working; a dead one left it stale. */
async function lockConflict(lockPath: string): Promise<RemoteError> {
  let pid = Number.NaN;
  try { pid = Number((await readFile(lockPath, { encoding: 'utf8', flag: constants.O_RDONLY | noFollow })).trim()); }
  catch { /* unreadable or already released: report without a process */ }
  if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
    let running = true;
    try { process.kill(pid, 0); } catch (error) { running = errorCode(error) !== 'ESRCH'; }
    return new RemoteError('CONFLICT', running
      ? `Another Remote MCP operation (process ${pid}) is still updating this private storage. Retry after it finishes.`
      : `Process ${pid}, which is no longer running, left a stale .profile.lock. Inspect and remove it, then retry.`);
  }
  return new RemoteError('CONFLICT', 'Another private storage update is in progress. If no Remote MCP process is running, inspect and remove the stale .profile.lock file.');
}

/** An exclusive cross-process lock avoids lost profile updates; stale locks fail closed. */
export async function withPrivateLock<T>(directory: string, operation: () => Promise<T>, waitMs = 5000, signal?: AbortSignal): Promise<T> {
  checkCancelled(signal);
  await ensurePrivateDirectory(directory);
  const lockPath = path.join(directory, '.profile.lock');
  const deadline = Date.now() + waitMs;
  let handle: Awaited<ReturnType<typeof open>>;
  for (;;) {
    checkCancelled(signal);
    try { handle = await open(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600); break; }
    catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      // A newly created Windows lock may still be receiving its explicit ACL;
      // the already verified private parent protects this brief transition.
      try { await assertNoLinks(lockPath); assertPrivateInfo(await lstat(lockPath), false); }
      catch (inspectionError) { if (errorCode(inspectionError) === 'ENOENT') continue; throw inspectionError; }
      if (Date.now() >= deadline) throw await lockConflict(lockPath);
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
  }
  const identity = await handle.stat();
  let failed = false;
  try {
    if (process.platform === 'win32') await windowsAcl(lockPath, 'protect');
    assertPrivateInfo(identity, false);
    await handle.writeFile(`${process.pid}\n`);
    checkCancelled(signal);
    return await operation();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Release always attempts both steps; a cleanup failure is reported only when it would not mask the operation's error.
    let cleanup: unknown;
    await handle.close().catch((error: unknown) => { cleanup = error; });
    try { if (sameFile(identity, await lstat(lockPath))) await unlink(lockPath); }
    catch (error) { if (errorCode(error) !== 'ENOENT') cleanup ??= error; }
    if (cleanup !== undefined && !failed) throw cleanup;
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RemoteError('INVALID_CONFIG', 'Credentials must contain a JSON object.');
  return value as Record<string, unknown>;
}

function secretText(value: unknown, maximum: number, allowEmpty = false, multiline = false): asserts value is string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || Buffer.byteLength(value) > maximum
    || value.includes('\0') || (!multiline && /[\r\n]/u.test(value))) {
    throw new RemoteError('INVALID_CONFIG', 'The credential has a missing or invalid text field.');
  }
}

/** Errors describe the schema only and never include a submitted credential value. */
export function validateCredential(value: unknown): Credential {
  const data = objectValue(value);
  const allowed: Readonly<Record<Credential['type'], readonly string[]>> = {
    ftp: ['type', 'username', 'password'], sftp: ['type', 'username', 'password', 'privateKey', 'passphrase'],
    s3: ['type', 'accessKeyId', 'secretAccessKey', 'sessionToken'], github: ['type', 'token'],
  };
  if (typeof data.type !== 'string' || !Object.hasOwn(allowed, data.type)) throw new RemoteError('INVALID_CONFIG', 'Credential type must be ftp, sftp, s3 or github.');
  const type = data.type as Credential['type'];
  if (Object.keys(data).some(key => !allowed[type].includes(key))) throw new RemoteError('INVALID_CONFIG', 'The credential contains an unsupported field.');
  switch (type) {
    case 'ftp':
      secretText(data.username, 256); secretText(data.password, 8192, true);
      return Object.freeze({ type, username: data.username, password: data.password });
    case 'sftp': {
      secretText(data.username, 256);
      if (/[\u0000-\u001f\u007f]/u.test(data.username)) throw new RemoteError('INVALID_CONFIG', 'The SFTP username must not contain control characters.');
      if (data.password !== undefined) secretText(data.password, 8192, false, true);
      if (data.privateKey !== undefined) secretText(data.privateKey, 65_536, false, true);
      if (data.passphrase !== undefined) secretText(data.passphrase, 8192, true, true);
      if (data.password === undefined && data.privateKey === undefined) throw new RemoteError('INVALID_CONFIG', 'SFTP credentials require a password or privateKey.');
      if (data.password !== undefined && data.privateKey !== undefined) throw new RemoteError('INVALID_CONFIG', 'SFTP credentials must choose exactly one authentication method: password or privateKey.');
      if (data.passphrase !== undefined && data.privateKey === undefined) throw new RemoteError('INVALID_CONFIG', 'An SFTP passphrase requires privateKey.');
      return Object.freeze({ type, username: data.username,
        ...(data.password === undefined ? {} : { password: data.password as string }),
        ...(data.privateKey === undefined ? {} : { privateKey: data.privateKey as string }),
        ...(data.passphrase === undefined ? {} : { passphrase: data.passphrase as string }),
      });
    }
    case 's3':
      secretText(data.accessKeyId, 1024); secretText(data.secretAccessKey, 65_536);
      if (data.sessionToken !== undefined) secretText(data.sessionToken, 65_536);
      return Object.freeze({ type, accessKeyId: data.accessKeyId, secretAccessKey: data.secretAccessKey,
        ...(data.sessionToken === undefined ? {} : { sessionToken: data.sessionToken as string }),
      });
    case 'github':
      secretText(data.token, 8192);
      if (/[\s\u0000-\u001f\u007f]/u.test(data.token)) throw new RemoteError('INVALID_CONFIG', 'GitHub tokens must not contain whitespace or control characters.');
      return Object.freeze({ type, token: data.token });
  }
}

export interface CredentialMetadata { readonly name: string; readonly type: Credential['type']; }

/** Separate secret store, intentionally unavailable through any MCP tool. */
export class CredentialStore {
  readonly filePath: string;
  readonly dataDirectory: string;

  constructor(dataDirectory: string) {
    this.dataDirectory = absolutePath(dataDirectory, 'The Remote MCP home directory');
    this.filePath = path.join(this.dataDirectory, 'credentials.json');
  }

  private async entries(): Promise<Record<string, Credential>> {
    const value = await readPrivateJson(this.filePath);
    if (value === undefined) return Object.create(null) as Record<string, Credential>;
    const raw = objectValue(value);
    if (Object.keys(raw).length > 128) throw new RemoteError('LIMIT_EXCEEDED', 'At most 128 named credentials are supported.');
    const entries: Record<string, Credential> = Object.create(null) as Record<string, Credential>;
    for (const [name, credential] of Object.entries(raw)) { validateProfileName(name); entries[name] = validateCredential(credential); }
    return entries;
  }

  async read(name: string): Promise<Credential>;
  async read<T extends Credential['type']>(name: string, type: T): Promise<Extract<Credential, { type: T }>>;
  async read(name: string, type?: Credential['type']): Promise<Credential> {
    validateProfileName(name);
    const credential = (await this.entries())[name];
    if (!credential) throw new RemoteError('INVALID_CONFIG', 'The configured credential reference was not found. Use the operator credential CLI to add it.');
    if (type !== undefined && credential.type !== type) throw new RemoteError('INVALID_CONFIG', 'The credential type does not match the configured remote.');
    return credential;
  }

  async list(): Promise<readonly CredentialMetadata[]> {
    return Object.freeze(Object.entries(await this.entries()).sort(([left], [right]) => left.localeCompare(right, 'en'))
      .map(([name, credential]) => Object.freeze({ name, type: credential.type })));
  }

  async set(name: string, value: unknown): Promise<void> {
    validateProfileName(name);
    const credential = validateCredential(value);
    await withPrivateLock(this.dataDirectory, async () => {
      const entries = await this.entries();
      if (!Object.hasOwn(entries, name) && Object.keys(entries).length >= 128) throw new RemoteError('LIMIT_EXCEEDED', 'At most 128 named credentials are supported.');
      entries[name] = credential;
      await writePrivateJson(this.filePath, entries);
    });
  }

  async remove(name: string): Promise<boolean> {
    validateProfileName(name);
    return withPrivateLock(this.dataDirectory, async () => {
      const entries = await this.entries();
      if (!Object.hasOwn(entries, name)) return false;
      delete entries[name];
      await writePrivateJson(this.filePath, entries);
      return true;
    });
  }
}
