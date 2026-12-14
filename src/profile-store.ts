import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkCancelled, RemoteError, errorCode } from './errors.js';
import type { Credential } from './remote/types.js';
import { CredentialStoreError, defaultKeyProtector, PRODUCTION_BACKENDS, type KeyProtector, type ProtectorStatus } from './secure-store.js';

/** Names inside a Remote MCP home that are private storage, never a configuration file. */
export const RESERVED_PRIVATE_NAMES: readonly string[] = Object.freeze(['credentials.vault.json', 'vault.key.dpapi.json', 'state', '.profile.lock']);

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
  if (configFile !== undefined && RESERVED_PRIVATE_NAMES.includes(path.basename(configFile).toLowerCase())) {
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
  if ($request.action -eq 'ssh-key') {
    # OpenSSH for Windows: the key belongs to this user, SYSTEM or Administrators, and only they are granted access.
    if (-not [IO.File]::Exists($target)) { throw 'file' }
    $trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
    $keyAcl = [IO.File]::GetAccessControl($target)
    if ($trusted -notcontains $keyAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw 'owner' }
    foreach ($rule in $keyAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and $trusted -notcontains $rule.IdentityReference.Value) { throw 'principal' }
    }
    [Console]::Out.Write('ok')
    exit 0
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
  # Files an elevated administrator creates (an editor's atomic save, for example) are owned by
  # BUILTIN\Administrators, Windows' default owner for such tokens. Administrators may take ownership of any
  # file anyway, so, as OpenSSH for Windows does, that owner is trusted; who may access the data is still
  # limited to exactly this user and SYSTEM by the rules below.
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -ne $user.Value -and $owner -ne 'S-1-5-32-544') { throw 'owner' }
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

/** Windows PowerShell 5.1 starts in about a second, but much later on a loaded machine; same bound as the OS store helpers. */
const WINDOWS_ACL_TIMEOUT_MS = 30_000;

async function windowsAcl(target: string, action: 'protect' | 'verify' | 'ssh-key'): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  if (!path.win32.isAbsolute(systemRoot) || systemRoot.startsWith('\\\\') || systemRoot.includes('\0')) {
    throw new RemoteError('ACCESS_DENIED', 'A trusted Windows system directory is required to verify private storage ACLs.');
  }
  const powershellDirectory = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const executable = path.win32.join(powershellDirectory, 'powershell.exe');
  await new Promise<void>((resolve, reject) => {
    const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_ACL_SCRIPT, 'utf16le').toString('base64')], {
      windowsHide: true, timeout: WINDOWS_ACL_TIMEOUT_MS, maxBuffer: 4096,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot, PSModulePath: path.win32.join(powershellDirectory, 'Modules') },
    }, (error, stdout) => {
      if (error !== null && error.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        // Fails closed, but not as an ACL verdict: a busy machine can delay PowerShell's start.
        reject(new RemoteError('IO_ERROR', `Windows PowerShell did not finish checking private storage permissions within ${WINDOWS_ACL_TIMEOUT_MS / 1000} seconds. Retry; nothing was changed.`));
      } else if (error || stdout.trim() !== 'ok') {
        reject(new RemoteError('ACCESS_DENIED', action === 'ssh-key'
          ? 'The SSH private key file must be owned by you, SYSTEM or Administrators and grant access to no one else, as OpenSSH for Windows requires. Fix it with icacls or recreate the key with ssh-keygen.'
          : 'Private storage requires a protected Windows ACL owned by this user (or by Administrators, for files an elevated administrator created), granting access only to this user and SYSTEM.'));
      } else resolve();
    });
    child.stdin?.on('error', () => { /* The bounded child completion reports failure. */ });
    child.stdin?.end(JSON.stringify({ path: target, action }));
  });
}

/** Applies OpenSSH for Windows' private-key ACL rule through the same fixed PowerShell script. */
export async function verifyWindowsKeyFile(target: string): Promise<void> { await windowsAcl(target, 'ssh-key'); }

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

/**
 * How long a second operation waits for a busy private lock before reporting a conflict. On Windows every private
 * file step inside a locked section runs a PowerShell ACL check, so a normal section can take several seconds.
 */
const LOCK_WAIT_MS = process.platform === 'win32' ? 30_000 : 5_000;

/** An exclusive cross-process lock avoids lost profile updates; stale locks fail closed. */
export async function withPrivateLock<T>(directory: string, operation: () => Promise<T>, waitMs = LOCK_WAIT_MS, signal?: AbortSignal): Promise<T> {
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
    s3: ['type', 'accessKeyId', 'secretAccessKey', 'sessionToken', 'expiration'], github: ['type', 'token'],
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
    case 's3': {
      secretText(data.accessKeyId, 1024); secretText(data.secretAccessKey, 65_536);
      if (data.sessionToken !== undefined) secretText(data.sessionToken, 65_536);
      let expiration: string | undefined;
      if (data.expiration !== undefined) {
        // Temporary credentials expire; recording when lets Remote MCP refuse them before contacting S3.
        if (typeof data.expiration !== 'string' || data.expiration.length > 64 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u.test(data.expiration)
          || !Number.isFinite(Date.parse(data.expiration))) {
          throw new RemoteError('INVALID_CONFIG', 'The S3 credential expiration must be an ISO 8601 timestamp with a time zone.');
        }
        if (data.sessionToken === undefined) throw new RemoteError('INVALID_CONFIG', 'An S3 credential expiration applies only to temporary credentials with a sessionToken.');
        expiration = new Date(Date.parse(data.expiration)).toISOString();
      }
      return Object.freeze({ type, accessKeyId: data.accessKeyId, secretAccessKey: data.secretAccessKey,
        ...(data.sessionToken === undefined ? {} : { sessionToken: data.sessionToken as string }),
        ...(expiration === undefined ? {} : { expiration }),
      });
    }
    case 'github':
      secretText(data.token, 8192);
      if (/[\s\u0000-\u001f\u007f]/u.test(data.token)) throw new RemoteError('INVALID_CONFIG', 'GitHub tokens must not contain whitespace or control characters.');
      return Object.freeze({ type, token: data.token });
  }
}

export interface CredentialMetadata { readonly name: string; readonly type: Credential['type']; readonly updatedAt?: string }

export interface CredentialStoreStatus {
  readonly backend: ProtectorStatus;
  readonly vault: 'absent' | 'present' | 'invalid';
  readonly credential_count: number;
  readonly vault_key: 'not_created' | 'available' | 'missing' | 'locked' | 'unavailable' | 'invalid';
  readonly detail?: string;
}

const VAULT_FILE = 'credentials.vault.json';
const VAULT_FORMAT = 'devsolux.remote.credentials';
const VAULT_MAX_BYTES = 8_388_608;
const MAX_CREDENTIALS = 128;

interface VaultEntry {
  readonly type: Credential['type'];
  readonly updatedAt: string;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly tag: string;
}

interface Vault {
  readonly format: typeof VAULT_FORMAT;
  readonly version: 1;
  readonly homeId: string;
  readonly backend: string;
  readonly keyCheck: string;
  readonly credentials: Readonly<Record<string, VaultEntry>>;
}

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function base64Field(value: unknown, maximum: number, exact?: number): Buffer {
  if (typeof value !== 'string' || value.length > maximum || !base64Pattern.test(value)) throw new CredentialStoreError('INVALID_CONFIG', 'The credential vault is malformed. Restore it from a private backup or add the credentials again.', 'invalid');
  const bytes = Buffer.from(value, 'base64');
  if (exact !== undefined && bytes.length !== exact) throw new CredentialStoreError('INVALID_CONFIG', 'The credential vault is malformed. Restore it from a private backup or add the credentials again.', 'invalid');
  return bytes;
}

function invalidVault(): CredentialStoreError {
  return new CredentialStoreError('INVALID_CONFIG', 'The credential vault is malformed. Restore it from a private backup or add the credentials again.', 'invalid');
}

function parseVault(value: unknown): Vault {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalidVault();
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => !['format', 'version', 'homeId', 'backend', 'keyCheck', 'credentials'].includes(key))
    || data.format !== VAULT_FORMAT || data.version !== 1 || typeof data.homeId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(data.homeId)
    || typeof data.backend !== 'string' || !/^[a-z0-9-]{1,64}$/u.test(data.backend)
    || typeof data.credentials !== 'object' || data.credentials === null || Array.isArray(data.credentials)) throw invalidVault();
  base64Field(data.keyCheck, 64, 32);
  const credentials: Record<string, VaultEntry> = Object.create(null) as Record<string, VaultEntry>;
  const raw = data.credentials as Record<string, unknown>;
  if (Object.keys(raw).length > MAX_CREDENTIALS) throw new CredentialStoreError('LIMIT_EXCEEDED', 'At most 128 named credentials are supported.', 'invalid');
  for (const [name, entry] of Object.entries(raw)) {
    validateProfileName(name);
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw invalidVault();
    const item = entry as Record<string, unknown>;
    if (Object.keys(item).some(key => !['type', 'updatedAt', 'nonce', 'ciphertext', 'tag'].includes(key))
      || !['ftp', 'sftp', 's3', 'github'].includes(item.type as string) || typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))) throw invalidVault();
    base64Field(item.nonce, 32, 12); base64Field(item.tag, 32, 16); base64Field(item.ciphertext, 400_000);
    credentials[name] = Object.freeze({ type: item.type as Credential['type'], updatedAt: item.updatedAt,
      nonce: item.nonce as string, ciphertext: item.ciphertext as string, tag: item.tag as string });
  }
  return Object.freeze({ format: VAULT_FORMAT, version: 1, homeId: data.homeId, backend: data.backend, keyCheck: data.keyCheck as string, credentials: Object.freeze(credentials) });
}

function associatedData(homeId: string, name: string, type: Credential['type']): Buffer {
  // Binds every ciphertext to its vault, name and type: entries cannot be swapped or renamed undetected.
  return Buffer.from(JSON.stringify([VAULT_FORMAT, 1, homeId, name, type]), 'utf8');
}

function keyCheck(key: Buffer, homeId: string): string {
  return createHmac('sha256', key).update(`${VAULT_FORMAT}/key-check/${homeId}`).digest('base64');
}

function canonical(credential: Credential): Buffer {
  const data = credential as unknown as Record<string, unknown>;
  return Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(data).sort().map(key => [key, data[key]]))), 'utf8');
}

function encrypt(key: Buffer, homeId: string, name: string, credential: Credential): VaultEntry {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(associatedData(homeId, name, credential.type));
  const plaintext = canonical(credential);
  try {
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { type: credential.type, updatedAt: new Date().toISOString(), nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  } finally { plaintext.fill(0); }
}

function decrypt(key: Buffer, homeId: string, name: string, entry: VaultEntry): Credential {
  const decipher = createDecipheriv('aes-256-gcm', key, base64Field(entry.nonce, 32, 12), { authTagLength: 16 });
  decipher.setAAD(associatedData(homeId, name, entry.type));
  decipher.setAuthTag(base64Field(entry.tag, 32, 16));
  let plaintext: Buffer;
  try { plaintext = Buffer.concat([decipher.update(base64Field(entry.ciphertext, 400_000)), decipher.final()]); }
  catch { throw new CredentialStoreError('INVALID_CONFIG', 'A stored credential failed integrity verification. Remove it and add it again.', 'invalid'); }
  try {
    let value: unknown;
    try { value = JSON.parse(plaintext.toString('utf8')) as unknown; } catch { throw invalidVault(); }
    const credential = validateCredential(value);
    if (credential.type !== entry.type) throw invalidVault();
    return credential;
  } finally { plaintext.fill(0); }
}

/**
 * Credentials live in credentials.vault.json, encrypted with AES-256-GCM under a random per-home key that only the
 * operating system's credential store holds. Names and types stay readable for listing; values never leave the
 * process except to the provider that needs them. Intentionally unavailable through any MCP tool.
 */
export class CredentialStore {
  readonly dataDirectory: string;
  readonly vaultPath: string;
  private readonly protector: KeyProtector;

  /** protector is an in-process seam for tests; production always uses the platform's OS store. */
  constructor(dataDirectory: string, options: { protector?: KeyProtector } = {}) {
    this.dataDirectory = absolutePath(dataDirectory, 'The Remote MCP home directory');
    this.vaultPath = path.join(this.dataDirectory, VAULT_FILE);
    this.protector = options.protector ?? defaultKeyProtector();
  }

  get backend(): string { return this.protector.backend; }

  private async loadVault(): Promise<Vault | undefined> {
    const raw = await readPrivateJson(this.vaultPath, VAULT_MAX_BYTES);
    if (raw === undefined) return undefined;
    const vault = parseVault(raw);
    if (vault.backend !== this.protector.backend) {
      throw new CredentialStoreError('NOT_SUPPORTED', `This credential vault is protected by ${PRODUCTION_BACKENDS.includes(vault.backend) ? vault.backend : 'an unsupported backend'}, but this system uses ${this.protector.backend}. Vaults are bound to the OS store that created them; add the credentials again on this system.`, 'invalid');
    }
    return vault;
  }

  private reference(vault: Vault) { return { homeId: vault.homeId, dataDirectory: this.dataDirectory }; }

  private async vaultKey(vault: Vault): Promise<Buffer> {
    const key = await this.protector.read(this.reference(vault));
    if (key === undefined) {
      // Some stores answer "not found" instead of "locked" (a dismissed Secret Service unlock prompt, a keychain
      // outside the search list under sudo or launchd), so the guidance covers both before suggesting a reset.
      throw new CredentialStoreError('NOT_FOUND', `The OS credential store (${this.protector.description}) returned no vault key for this home. If it is locked or not reachable from this session (for example under sudo, launchd or SSH), unlock it and retry. If the key was deleted, stored credentials cannot be decrypted: move ${VAULT_FILE} aside, then add the credentials again.`, 'missing');
    }
    const expected = Buffer.from(vault.keyCheck, 'base64');
    const actual = Buffer.from(keyCheck(key, vault.homeId), 'base64');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      key.fill(0);
      throw new CredentialStoreError('INVALID_CONFIG', 'The OS credential store holds a different key than this vault was created with. Credentials were not decrypted.', 'invalid');
    }
    return key;
  }

  /** Resolves one credential for immediate use. Nothing is cached between calls. */
  async read(name: string): Promise<Credential>;
  async read<T extends Credential['type']>(name: string, type: T): Promise<Extract<Credential, { type: T }>>;
  async read(name: string, type?: Credential['type']): Promise<Credential> {
    validateProfileName(name);
    const vault = await this.loadVault();
    const entry = vault && Object.hasOwn(vault.credentials, name) ? vault.credentials[name] : undefined;
    if (!vault || !entry) throw new CredentialStoreError('INVALID_CONFIG', 'The configured credential reference was not found. Use the operator credential CLI to add it.', 'missing');
    if (type !== undefined && entry.type !== type) throw new CredentialStoreError('INVALID_CONFIG', 'The credential type does not match the configured remote.', 'invalid');
    const key = await this.vaultKey(vault);
    try { return decrypt(key, vault.homeId, name, entry); }
    finally { key.fill(0); }
  }

  /** Names, types and update times only; listing never needs the OS store to be unlocked. */
  async list(): Promise<readonly CredentialMetadata[]> {
    const vault = await this.loadVault();
    return Object.freeze(Object.entries(vault?.credentials ?? {}).sort(([left], [right]) => left.localeCompare(right, 'en'))
      .map(([name, entry]) => Object.freeze({ name, type: entry.type, updatedAt: entry.updatedAt })));
  }

  /** Creates the vault and its OS-held key together; a key whose vault write failed is removed again. */
  private async mutate<T>(update: (vault: Vault, key: Buffer) => { vault?: Vault; result: T }): Promise<T> {
    return withPrivateLock(this.dataDirectory, async () => {
      let vault = await this.loadVault();
      let created = false;
      let key: Buffer;
      if (vault === undefined) {
        const homeId = randomUUID();
        key = randomBytes(32);
        vault = { format: VAULT_FORMAT, version: 1, homeId, backend: this.protector.backend, keyCheck: keyCheck(key, homeId), credentials: Object.create(null) as Record<string, VaultEntry> };
        try { await this.protector.create(this.reference(vault), key); }
        catch (error) { key.fill(0); throw error; }
        created = true;
      } else key = await this.vaultKey(vault);
      let written = false;
      try {
        const { vault: next, result } = update(vault, key);
        if (next !== undefined) {
          await writePrivateJson(this.vaultPath, { ...next, credentials: Object.fromEntries(Object.entries(next.credentials).sort(([a], [b]) => a.localeCompare(b, 'en'))) }, VAULT_MAX_BYTES);
          written = true;
        }
        return result;
      } finally {
        key.fill(0);
        if (created && !written) await this.protector.remove(this.reference(vault)).catch(() => undefined);
      }
    });
  }

  async set(name: string, value: unknown): Promise<{ replaced: boolean }> {
    validateProfileName(name);
    const credential = validateCredential(value);
    return this.mutate((vault, key) => {
      const replaced = Object.hasOwn(vault.credentials, name);
      if (!replaced && Object.keys(vault.credentials).length >= MAX_CREDENTIALS) throw new RemoteError('LIMIT_EXCEEDED', 'At most 128 named credentials are supported.');
      return { vault: { ...vault, credentials: { ...vault.credentials, [name]: encrypt(key, vault.homeId, name, credential) } }, result: { replaced } };
    });
  }

  async remove(name: string): Promise<boolean> {
    validateProfileName(name);
    return withPrivateLock(this.dataDirectory, async () => {
      const vault = await this.loadVault();
      if (!vault || !Object.hasOwn(vault.credentials, name)) return false;
      // Removal needs no key: the entry is dropped without decrypting anything.
      const credentials = Object.fromEntries(Object.entries(vault.credentials).filter(([candidate]) => candidate !== name));
      await writePrivateJson(this.vaultPath, { ...vault, credentials }, VAULT_MAX_BYTES);
      return true;
    });
  }

  /** Nonsecret diagnostics. Reading the key verifies access but never returns or prints it. */
  async status(): Promise<CredentialStoreStatus> {
    const backend = await this.protector.status();
    let vault: Vault | undefined;
    try { vault = await this.loadVault(); }
    catch (error) {
      return { backend, vault: 'invalid', credential_count: 0, vault_key: 'invalid', detail: error instanceof RemoteError ? error.message : 'The vault could not be read.' };
    }
    if (!vault) return { backend, vault: 'absent', credential_count: 0, vault_key: 'not_created' };
    const count = Object.keys(vault.credentials).length;
    try {
      (await this.vaultKey(vault)).fill(0);
      return { backend, vault: 'present', credential_count: count, vault_key: 'available' };
    } catch (error) {
      const state = error instanceof CredentialStoreError ? error.state : 'unavailable';
      const keyState = state === 'missing' || state === 'locked' || state === 'invalid' ? state : 'unavailable';
      return { backend, vault: 'present', credential_count: count, vault_key: keyState, detail: error instanceof RemoteError ? error.message : 'The vault key could not be read.' };
    }
  }
}
