import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { RemoteError } from './errors.js';

/**
 * Windows private storage ACL checks. Node has no API for security descriptors, so built-in Windows PowerShell 5.1
 * applies and verifies them with the .NET Framework ACL APIs. Starting PowerShell takes about a second, and every
 * private file step needs a check, so one long-lived checker answers the checks of a whole Remote MCP process.
 */
export type WindowsAclAction = 'protect' | 'verify' | 'ssh-key';

// Fixed PowerShell source, invoked by absolute system path without a shell. One JSON request per stdin line
// ({"id":n,"path":...,"action":...}) gets one answer per stdout line, "n ok" or "n fail". Only paths and actions
// cross the pipes; credential contents never enter this process. The loop ends when stdin closes.
export const WINDOWS_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# Node writes UTF-8 bytes even when Windows uses a different console code page.
# Decode the redirected stream explicitly; never change the caller's console.
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false)
function Test-PrivateAcl($request) {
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
    return
  }
  if ($request.action -ne 'protect' -and $request.action -ne 'verify') { throw 'action' }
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
}
while ($null -ne ($line = $reader.ReadLine())) {
  $id = 0
  $verdict = 'fail'
  try {
    $request = Microsoft.PowerShell.Utility\ConvertFrom-Json $line
    $id = [long]$request.id
    # Anything the checks print is discarded, so stdout carries only verdict lines.
    $null = Test-PrivateAcl $request
    $verdict = 'ok'
  } catch { $verdict = 'fail' }
  [Console]::Out.Write("$id $verdict" + [char]10)
  [Console]::Out.Flush()
}
`;

/** Starts one checker process. Production runs Windows PowerShell 5.1; tests use a fake speaking the same protocol. */
export type WindowsAclSpawner = () => ChildProcessWithoutNullStreams;

export interface WindowsAclClientOptions {
  readonly spawn: WindowsAclSpawner;
  /** The long-lived checker must answer within this time; its first answer includes PowerShell's start. */
  readonly workerTimeoutMs?: number;
  /** A one-check process, used once the long-lived checker has failed, must answer within this time. */
  readonly singleTimeoutMs?: number;
  /** An idle long-lived checker is stopped after this time and started again on the next check. */
  readonly idleMs?: number;
}

/** Windows PowerShell 5.1 starts in about a second, but much later on a loaded machine. */
export const WINDOWS_ACL_TIMEOUT_MS = 30_000;
const WORKER_TIMEOUT_MS = 15_000;
const WORKER_IDLE_MS = 30_000;
const MAX_PENDING_OUTPUT = 256;

class CheckerTimeout extends Error {}

/** One checker process and the single request it may have outstanding. */
class CheckerProcess {
  private output = '';
  private waiting: { readonly id: number; readonly settle: (result: boolean | Error) => void } | undefined;
  private ended = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    // The checker never keeps Node running by itself; while a check is outstanding, its deadline timer does.
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
    child.stdout.setEncoding('latin1');
    child.stdout.on('data', (chunk: string) => this.receive(chunk));
    // Diagnostics are never surfaced; the stream is drained so the checker cannot block on it.
    child.stderr.resume();
    child.stdin.on('error', () => this.fail(new Error('The checker closed its input.')));
    child.once('error', () => this.fail(new Error('The checker could not be started.')));
    // close, not exit: a final answer still buffered in stdout is delivered first.
    child.once('close', () => this.fail(new Error('The checker exited.')));
  }

  get usable(): boolean { return !this.ended; }

  ask(id: number, target: string, action: WindowsAclAction, timeoutMs: number, last: boolean): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      if (this.ended) { reject(new Error('The checker exited.')); return; }
      const timer = setTimeout(() => this.fail(new CheckerTimeout('The checker did not answer in time.')), timeoutMs);
      this.waiting = { id, settle: result => {
        clearTimeout(timer);
        this.waiting = undefined;
        if (result instanceof Error) reject(result); else resolve(result);
      } };
      // JSON escapes line breaks, so one request is always exactly one line whatever the path holds.
      const line = `${JSON.stringify({ id, path: target, action })}\n`;
      if (last) this.child.stdin.end(line); else this.child.stdin.write(line);
    });
  }

  /** Ends input so an idle checker leaves its loop and exits by itself. */
  finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.child.stdin.end();
  }

  /** Stops the checker and fails the outstanding check, if any; it is never used again. */
  fail(reason: Error): void {
    if (!this.ended) {
      this.ended = true;
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    }
    this.waiting?.settle(reason);
  }

  private receive(chunk: string): void {
    this.output += chunk;
    for (let end = this.output.indexOf('\n'); end >= 0; end = this.output.indexOf('\n')) {
      const line = this.output.slice(0, end).replace(/\r$/u, '');
      this.output = this.output.slice(end + 1);
      const answer = /^(\d{1,15}) (ok|fail)$/u.exec(line);
      // Only the answer to the outstanding request counts; anything else means the checker cannot be trusted.
      if (this.waiting === undefined || answer === null || Number(answer[1]) !== this.waiting.id) {
        this.fail(new Error('The checker answered out of turn.'));
        return;
      }
      this.waiting.settle(answer[2] === 'ok');
    }
    if (this.output.length > MAX_PENDING_OUTPUT) this.fail(new Error('The checker answered out of turn.'));
  }
}

/**
 * Serializes checks through one long-lived checker, started on first use and stopped when idle. If that checker
 * stops answering, exits or answers out of turn, it is stopped and never trusted again in this process: each check
 * then runs in its own process with its input closed at once, the slower mode Remote MCP used before. Only an
 * explicit "ok" passes; every other outcome refuses the path.
 */
export class WindowsAclClient {
  private worker: CheckerProcess | undefined;
  private workerFailed = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private nextId = 1;

  constructor(private readonly options: WindowsAclClientOptions) {}

  /** Resolves true only for an explicit "ok"; rejects only when a one-check process runs out of time. */
  check(target: string, action: WindowsAclAction): Promise<boolean> {
    const result = this.queue.then(() => this.run(target, action));
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Whether checks now run one process each because the long-lived checker failed. */
  get fallback(): boolean { return this.workerFailed; }

  private async run(target: string, action: WindowsAclAction): Promise<boolean> {
    clearTimeout(this.idleTimer);
    if (!this.workerFailed) {
      try {
        if (!this.worker?.usable) this.worker = new CheckerProcess(this.options.spawn());
        const verdict = await this.worker.ask(this.nextId++, target, action, this.options.workerTimeoutMs ?? WORKER_TIMEOUT_MS, false);
        this.idleTimer = setTimeout(() => { this.worker?.finish(); this.worker = undefined; }, this.options.idleMs ?? WORKER_IDLE_MS);
        this.idleTimer.unref();
        return verdict;
      } catch {
        this.workerFailed = true;
        this.worker?.fail(new Error('The checker was replaced.'));
        this.worker = undefined;
      }
    }
    const timeoutMs = this.options.singleTimeoutMs ?? WINDOWS_ACL_TIMEOUT_MS;
    let single: CheckerProcess;
    try { single = new CheckerProcess(this.options.spawn()); } catch { return false; }
    try { return await single.ask(this.nextId++, target, action, timeoutMs, true); }
    catch (error) {
      if (error instanceof CheckerTimeout) {
        // Fails closed, but not as an ACL verdict: a busy machine can delay PowerShell's start.
        throw new RemoteError('IO_ERROR', `Windows PowerShell did not finish checking private storage permissions within ${Math.ceil(timeoutMs / 1000)} seconds. Retry; nothing was changed.`);
      }
      return false;
    }
  }
}

let defaultClient: WindowsAclClient | undefined;

function powershellClient(): WindowsAclClient {
  if (defaultClient !== undefined) return defaultClient;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  if (!path.win32.isAbsolute(systemRoot) || systemRoot.startsWith('\\\\') || systemRoot.includes('\0')) {
    throw new RemoteError('ACCESS_DENIED', 'A trusted Windows system directory is required to verify private storage ACLs.');
  }
  const powershellDirectory = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const executable = path.win32.join(powershellDirectory, 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_ACL_SCRIPT, 'utf16le').toString('base64')];
  const env = { SystemRoot: systemRoot, WINDIR: systemRoot, PSModulePath: path.win32.join(powershellDirectory, 'Modules') };
  // System32 as working directory: the long-lived checker never holds a user or project folder open.
  const cwd = path.win32.join(systemRoot, 'System32');
  defaultClient = new WindowsAclClient({ spawn: () => spawn(executable, args, { shell: false, windowsHide: true, cwd, env }) });
  return defaultClient;
}

/** Applies or verifies the private storage ACL (or OpenSSH's key-file rule); anything but an explicit pass refuses. */
export async function windowsAcl(target: string, action: WindowsAclAction): Promise<void> {
  if (!(await powershellClient().check(target, action))) {
    throw new RemoteError('ACCESS_DENIED', action === 'ssh-key'
      ? 'The SSH private key file must be owned by you, SYSTEM or Administrators and grant access to no one else, as OpenSSH for Windows requires. Fix it with icacls or recreate the key with ssh-keygen.'
      : 'Private storage requires a protected Windows ACL owned by this user (or by Administrators, for files an elevated administrator created), granting access only to this user and SYSTEM.');
  }
}

/** Applies OpenSSH for Windows' private-key ACL rule through the same fixed PowerShell script. */
export async function verifyWindowsKeyFile(target: string): Promise<void> { await windowsAcl(target, 'ssh-key'); }
