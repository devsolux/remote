import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { errorCode, RemoteError, type ErrorCode } from './errors.js';
import { helperEnvironment, runHelper, type HelperRunner } from './subprocess.js';

/**
 * Operating-system protection for the one random key that encrypts a Remote MCP home's credential vault.
 * Credentials themselves never enter a helper process, its arguments or its environment.
 */
export type CredentialState = 'available' | 'locked' | 'unavailable' | 'missing' | 'invalid';

/** A credential-store failure that names its state for operators without including any secret. */
export class CredentialStoreError extends RemoteError {
  constructor(code: ErrorCode, message: string, readonly state: CredentialState) {
    super(code, message);
    this.name = 'CredentialStoreError';
  }
}

export interface VaultKeyReference {
  /** Random identifier recorded in the vault: isolates independent homes in a shared OS store. */
  readonly homeId: string;
  readonly dataDirectory: string;
}

export interface ProtectorStatus {
  readonly backend: string;
  readonly state: 'available' | 'locked' | 'unavailable';
  readonly detail: string;
}

export interface KeyProtector {
  /** Recorded in the vault, so a vault is never opened through a different mechanism. */
  readonly backend: string;
  readonly description: string;
  status(): Promise<ProtectorStatus>;
  /** The key, or undefined when no item exists. Locked or unavailable stores throw CredentialStoreError. */
  read(reference: VaultKeyReference): Promise<Buffer | undefined>;
  /** Creates a new item and never replaces an existing one. */
  create(reference: VaultKeyReference, key: Buffer): Promise<void>;
  /** Removes an item this process just created after a failed vault write. */
  remove(reference: VaultKeyReference): Promise<boolean>;
}

export const SERVICE_NAMESPACE = 'devsolux.remote';
const KEY_BYTES = 32;
const HELPER_TIMEOUT_MS = 30_000;

function account(reference: VaultKeyReference): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(reference.homeId)) {
    throw new CredentialStoreError('INVALID_CONFIG', 'The credential vault has an invalid home identifier.', 'invalid');
  }
  return `vault-key/${reference.homeId}`;
}

function decodeKey(output: Buffer): Buffer {
  const text = output.toString('utf8').trim();
  output.fill(0);
  const key = Buffer.from(text, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== text) {
    key.fill(0);
    throw new CredentialStoreError('INVALID_CONFIG', 'The OS credential store returned an invalid vault key. Credentials were not decrypted.', 'invalid');
  }
  return key;
}

function lockedError(store: string, guidance: string): CredentialStoreError {
  return new CredentialStoreError('ACCESS_DENIED', `${store} is locked or refused access. ${guidance}`, 'locked');
}

function unavailableError(store: string, guidance: string): CredentialStoreError {
  return new CredentialStoreError('NOT_SUPPORTED', `${store} is unavailable. ${guidance} Credentials are never stored in plaintext as a fallback.`, 'unavailable');
}

/** macOS: a generic-password item in the user's default (login) keychain via the system security tool. */
export class MacKeychainProtector implements KeyProtector {
  readonly backend = 'macos-keychain';
  readonly description = 'macOS Keychain (login keychain, via /usr/bin/security)';
  private readonly executable = '/usr/bin/security';

  /** keychain selects a specific keychain file; used only by in-process integration tests. */
  constructor(private readonly options: { keychain?: string; run?: HelperRunner; env?: NodeJS.ProcessEnv } = {}) {
    if (options.keychain !== undefined && (!path.isAbsolute(options.keychain) || /[\s"\\]/u.test(options.keychain))) {
      throw new RemoteError('INVALID_ARGUMENT', 'A keychain path must be absolute and contain no whitespace, quotes or backslashes.');
    }
  }

  private async run(args: string[], stdin?: string) {
    const env = helperEnvironment(this.options.env ?? process.env, ['HOME', 'USER', 'LOGNAME', 'TMPDIR'], { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' });
    try {
      return await (this.options.run ?? runHelper)(this.executable, args, { env, timeoutMs: HELPER_TIMEOUT_MS, maxStdout: 65_536, ...(stdin === undefined ? {} : { stdin }) });
    } catch (error) {
      // In a desktop session macOS asks the user to unlock a locked keychain; an unanswered prompt times out here.
      if (error instanceof RemoteError && error.code === 'IO_ERROR') throw lockedError('The macOS Keychain', 'It did not answer in time, usually because an unlock or access prompt is waiting. Unlock the login keychain and retry.');
      throw error;
    }
  }

  private keychainArgs(): string[] { return this.options.keychain === undefined ? [] : [this.options.keychain]; }

  private failure(code: number | null): CredentialStoreError {
    // 128: user canceled / interaction not allowed; 51: errSecInteractionNotAllowed; 36: errSecAuthFailed (locked).
    if (code === 128 || code === 51 || code === 36 || code === 25) return lockedError('The macOS Keychain', 'Unlock the login keychain (log in to the desktop session or run `security unlock-keychain`) and retry.');
    return unavailableError('The macOS Keychain', 'Check that the login keychain exists and is the default keychain (`security default-keychain`).');
  }

  async status(): Promise<ProtectorStatus> {
    if (process.platform !== 'darwin' && this.options.run === undefined) return { backend: this.backend, state: 'unavailable', detail: 'Not running on macOS.' };
    try {
      const result = await this.run(['show-keychain-info', ...this.keychainArgs()]);
      result.stdout.fill(0);
      if (result.code === 0) return { backend: this.backend, state: 'available', detail: 'The default keychain is reachable and unlocked.' };
      const error = this.failure(result.code);
      return { backend: this.backend, state: error.state === 'locked' ? 'locked' : 'unavailable', detail: error.message };
    } catch (error) {
      return { backend: this.backend, state: 'unavailable', detail: error instanceof RemoteError ? error.message : 'The security tool could not be run.' };
    }
  }

  async read(reference: VaultKeyReference): Promise<Buffer | undefined> {
    const result = await this.run(['find-generic-password', '-s', SERVICE_NAMESPACE, '-a', account(reference), '-w', ...this.keychainArgs()]);
    if (result.code === 44) { result.stdout.fill(0); return undefined; }
    if (result.code !== 0) { result.stdout.fill(0); throw this.failure(result.code); }
    return decodeKey(result.stdout);
  }

  async create(reference: VaultKeyReference, key: Buffer): Promise<void> {
    if (key.length !== KEY_BYTES) throw new RemoteError('INVALID_ARGUMENT', 'Vault keys must contain 32 bytes.');
    // Interactive mode reads the command from stdin, so the key never appears in any process argument list.
    // The whole command is far below the tool's line limit and contains no user-controlled text.
    const keychain = this.keychainArgs().map(item => ` ${item}`).join('');
    const command = `add-generic-password -s ${SERVICE_NAMESPACE} -a ${account(reference)} -l "Remote MCP vault key" -D "application password" -j "Encrypts the Remote MCP credential vault; deleting it makes stored credentials unrecoverable." -w ${key.toString('base64')}${keychain}\n`;
    const result = await this.run(['-i'], command);
    result.stdout.fill(0);
    if (result.code === 45) throw new CredentialStoreError('CONFLICT', 'A keychain item for this Remote MCP home already exists; it was not replaced.', 'invalid');
    if (result.code !== 0) throw this.failure(result.code);
  }

  async remove(reference: VaultKeyReference): Promise<boolean> {
    const result = await this.run(['delete-generic-password', '-s', SERVICE_NAMESPACE, '-a', account(reference), ...this.keychainArgs()]);
    result.stdout.fill(0);
    if (result.code === 44) return false;
    if (result.code !== 0) throw this.failure(result.code);
    return true;
  }
}

const SECRET_TOOL_PATHS = ['/usr/bin/secret-tool', '/bin/secret-tool', '/usr/local/bin/secret-tool'];

/** Linux and other freedesktop systems: the Secret Service API (GNOME Keyring, KWallet, KeePassXC) via libsecret's secret-tool. */
export class SecretServiceProtector implements KeyProtector {
  readonly backend = 'linux-secret-service';
  readonly description = 'Secret Service API (GNOME Keyring, KDE Wallet or another provider, via secret-tool)';

  constructor(private readonly options: { executable?: string; run?: HelperRunner; env?: NodeJS.ProcessEnv } = {}) {}

  private executable(): string | undefined {
    if (this.options.executable !== undefined) return this.options.executable;
    return SECRET_TOOL_PATHS.find(candidate => existsSync(candidate));
  }

  private environment(): Record<string, string> {
    return helperEnvironment(this.options.env ?? process.env,
      ['HOME', 'USER', 'LOGNAME', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE'],
      { PATH: '/usr/bin:/bin', LC_ALL: 'C' });
  }

  private async run(args: string[], stdin?: string) {
    const executable = this.executable();
    if (executable === undefined) throw unavailableError('The Secret Service', 'Install secret-tool (Debian/Ubuntu: libsecret-tools; Fedora/RHEL: libsecret; Arch: libsecret) and run a provider such as GNOME Keyring or KWallet.');
    const env = this.environment();
    if (env.DBUS_SESSION_BUS_ADDRESS === undefined && env.XDG_RUNTIME_DIR === undefined) {
      throw unavailableError('The Secret Service', 'No D-Bus session bus is available (common for headless servers, containers and SSH sessions without a desktop login).');
    }
    return (this.options.run ?? runHelper)(executable, args, { env, timeoutMs: HELPER_TIMEOUT_MS, maxStdout: 65_536, ...(stdin === undefined ? {} : { stdin }) });
  }

  private failure(stderr: string): CredentialStoreError {
    if (/lock|unlock|dismiss|cancel|denied|prompt/iu.test(stderr)) return lockedError('The Secret Service collection', 'Unlock the default keyring or wallet in the desktop session and retry.');
    return unavailableError('The Secret Service', 'Check that a provider such as GNOME Keyring or KWallet is running in this login session and reachable over D-Bus.');
  }

  private attributes(reference: VaultKeyReference): string[] { return ['service', SERVICE_NAMESPACE, 'account', account(reference)]; }

  async status(): Promise<ProtectorStatus> {
    try {
      const probe = await this.run(['lookup', 'service', SERVICE_NAMESPACE, 'account', 'availability-probe']);
      probe.stdout.fill(0);
      if (probe.code === 0 || (probe.code === 1 && probe.stderr.trim() === '')) return { backend: this.backend, state: 'available', detail: 'The Secret Service answered over D-Bus.' };
      const error = this.failure(probe.stderr);
      return { backend: this.backend, state: error.state === 'locked' ? 'locked' : 'unavailable', detail: error.message };
    } catch (error) {
      return { backend: this.backend, state: 'unavailable', detail: error instanceof RemoteError ? error.message : 'secret-tool could not be run.' };
    }
  }

  async read(reference: VaultKeyReference): Promise<Buffer | undefined> {
    const result = await this.run(['lookup', ...this.attributes(reference)]);
    if (result.code === 0 && result.stdout.length > 0) return decodeKey(result.stdout);
    result.stdout.fill(0);
    // secret-tool exits 1 without output when no item matches; failures explain themselves on stderr.
    if (result.code === 1 && result.stderr.trim() === '') return undefined;
    throw this.failure(result.stderr);
  }

  async create(reference: VaultKeyReference, key: Buffer): Promise<void> {
    if (key.length !== KEY_BYTES) throw new RemoteError('INVALID_ARGUMENT', 'Vault keys must contain 32 bytes.');
    const existing = await this.read(reference);
    if (existing !== undefined) { existing.fill(0); throw new CredentialStoreError('CONFLICT', 'A Secret Service item for this Remote MCP home already exists; it was not replaced.', 'invalid'); }
    // secret-tool reads the secret from stdin when it is not a terminal; it never appears in arguments.
    const result = await this.run(['store', '--label=Remote MCP vault key', ...this.attributes(reference)], key.toString('base64'));
    result.stdout.fill(0);
    if (result.code !== 0) throw this.failure(result.stderr);
    const stored = await this.read(reference);
    const matches = stored !== undefined && stored.equals(key);
    stored?.fill(0);
    if (!matches) throw unavailableError('The Secret Service', 'The stored vault key could not be read back for verification.');
  }

  async remove(reference: VaultKeyReference): Promise<boolean> {
    const result = await this.run(['clear', ...this.attributes(reference)]);
    result.stdout.fill(0);
    if (result.code !== 0) throw this.failure(result.stderr);
    return true;
  }
}

// Fixed PowerShell source, run by absolute system path without a shell. The key and its DPAPI-protected form
// travel only through stdin and stdout pipes. CurrentUser scope binds decryption to this Windows account.
const WINDOWS_DPAPI_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  # Read the request first, exactly as the private storage ACL script does, before loading anything else.
  $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false)
  try { $request = Microsoft.PowerShell.Utility\ConvertFrom-Json ($reader.ReadToEnd()) }
  finally { $reader.Dispose() }
  Add-Type -AssemblyName System.Security
  $data = [Convert]::FromBase64String([string]$request.data)
  $entropy = [Text.Encoding]::UTF8.GetBytes([string]$request.entropy)
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($request.action -eq 'protect') { $result = [Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope) }
  elseif ($request.action -eq 'unprotect') { $result = [Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope) }
  else { throw 'action' }
  [Console]::Out.Write([Convert]::ToBase64String($result))
  [Array]::Clear($data, 0, $data.Length)
  [Array]::Clear($result, 0, $result.Length)
} catch { exit 1 }
`;

/** Windows: the vault key protected by DPAPI for the current user, stored as a private file in the home. */
export class WindowsDpapiProtector implements KeyProtector {
  readonly backend = 'windows-dpapi';
  readonly description = 'Windows Data Protection API (current user), via Windows PowerShell 5.1';

  constructor(private readonly options: {
    run?: HelperRunner; env?: NodeJS.ProcessEnv;
    files?: { read(file: string): Promise<unknown | undefined>; write(file: string, value: unknown): Promise<void> };
  } = {}) {}

  private executable(): { executable: string; env: Record<string, string> } {
    const systemRoot = (this.options.env ?? process.env).SystemRoot ?? 'C:\\Windows';
    if (!path.win32.isAbsolute(systemRoot) || systemRoot.startsWith('\\\\') || systemRoot.includes('\0')) {
      throw unavailableError('Windows DPAPI', 'A trusted Windows system directory is required.');
    }
    const directory = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
    // DPAPI's CurrentUser scope follows the process token, not environment variables. The environment is the same
    // minimal one the private storage ACL helper runs with, so the user's profile settings cannot slow or redirect it.
    const env = helperEnvironment({}, [], { SystemRoot: systemRoot, WINDIR: systemRoot, PSModulePath: path.win32.join(directory, 'Modules') });
    return { executable: path.win32.join(directory, 'powershell.exe'), env };
  }

  private keyFile(reference: VaultKeyReference): string { return path.join(reference.dataDirectory, 'vault.key.dpapi.json'); }

  private async transform(action: 'protect' | 'unprotect', data: Buffer, reference: VaultKeyReference): Promise<Buffer> {
    const { executable, env } = this.executable();
    const request = Buffer.from(JSON.stringify({ action, data: data.toString('base64'), entropy: `${SERVICE_NAMESPACE}/${account(reference)}` }));
    try {
      const result = await (this.options.run ?? runHelper)(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_DPAPI_SCRIPT, 'utf16le').toString('base64')],
        { env, stdin: request, timeoutMs: HELPER_TIMEOUT_MS, maxStdout: 65_536 });
      const text = result.stdout.toString('ascii').trim();
      result.stdout.fill(0);
      const output = Buffer.from(text, 'base64');
      if (result.code !== 0 || output.length === 0 || output.toString('base64') !== text) {
        output.fill(0);
        throw action === 'unprotect'
          ? new CredentialStoreError('ACCESS_DENIED', 'Windows DPAPI could not unprotect the vault key for this Windows user. A vault key is bound to the account that created it; credentials must be added again under this account.', 'invalid')
          : unavailableError('Windows DPAPI', 'Windows PowerShell 5.1 and the user profile must be available.');
      }
      return output;
    } finally { request.fill(0); }
  }

  async status(): Promise<ProtectorStatus> {
    if (process.platform !== 'win32' && this.options.run === undefined) return { backend: this.backend, state: 'unavailable', detail: 'Not running on Windows.' };
    const reference = { homeId: '00000000-0000-4000-8000-000000000000', dataDirectory: os.tmpdir() };
    const probe = Buffer.alloc(KEY_BYTES, 7);
    try {
      const protectedProbe = await this.transform('protect', probe, reference);
      const restored = await this.transform('unprotect', protectedProbe, reference);
      const ok = restored.equals(probe);
      restored.fill(0);
      return ok ? { backend: this.backend, state: 'available', detail: 'DPAPI protected and restored a probe value for this user.' }
        : { backend: this.backend, state: 'unavailable', detail: 'DPAPI returned an unexpected value.' };
    } catch (error) {
      return { backend: this.backend, state: 'unavailable', detail: error instanceof RemoteError ? error.message : 'DPAPI could not be used.' };
    }
  }

  private async files() {
    if (this.options.files) return this.options.files;
    const { readPrivateJson, writePrivateJson } = await import('./profile-store.js');
    return { read: (file: string) => readPrivateJson(file, 65_536), write: (file: string, value: unknown) => writePrivateJson(file, value, 65_536) };
  }

  async read(reference: VaultKeyReference): Promise<Buffer | undefined> {
    const stored = await (await this.files()).read(this.keyFile(reference));
    if (stored === undefined) return undefined;
    const data = stored as Record<string, unknown> | null;
    if (typeof data !== 'object' || data === null || data.format !== `${SERVICE_NAMESPACE}.dpapi-key` || data.version !== 1
      || data.homeId !== reference.homeId || typeof data.protected !== 'string' || data.protected.length > 16_384) {
      throw new CredentialStoreError('INVALID_CONFIG', 'The DPAPI-protected vault key file is invalid or belongs to another vault.', 'invalid');
    }
    const restored = await this.transform('unprotect', Buffer.from(data.protected, 'base64'), reference);
    if (restored.length !== KEY_BYTES) { restored.fill(0); throw new CredentialStoreError('INVALID_CONFIG', 'DPAPI returned an invalid vault key.', 'invalid'); }
    return restored;
  }

  async create(reference: VaultKeyReference, key: Buffer): Promise<void> {
    if (key.length !== KEY_BYTES) throw new RemoteError('INVALID_ARGUMENT', 'Vault keys must contain 32 bytes.');
    const files = await this.files();
    if (await files.read(this.keyFile(reference)) !== undefined) throw new CredentialStoreError('CONFLICT', 'A DPAPI-protected vault key already exists for this home; it was not replaced.', 'invalid');
    const protectedKey = await this.transform('protect', key, reference);
    await files.write(this.keyFile(reference), { format: `${SERVICE_NAMESPACE}.dpapi-key`, version: 1, homeId: reference.homeId, protected: protectedKey.toString('base64') });
  }

  async remove(reference: VaultKeyReference): Promise<boolean> {
    try { await unlink(this.keyFile(reference)); return true; }
    catch (error) { if (errorCode(error) === 'ENOENT') return false; throw error; }
  }
}

/** Placeholder for platforms without a supported OS store: every use fails closed. */
class UnsupportedProtector implements KeyProtector {
  readonly backend = 'unsupported';
  readonly description = `No supported OS credential store for platform ${process.platform}`;
  async status(): Promise<ProtectorStatus> { return { backend: this.backend, state: 'unavailable', detail: this.description }; }
  private fail(): never { throw unavailableError('Secure credential storage', `Platform ${process.platform} has no supported OS credential store.`); }
  async read(): Promise<Buffer | undefined> { this.fail(); }
  async create(): Promise<void> { this.fail(); }
  async remove(): Promise<boolean> { this.fail(); }
}

/** The production backend is chosen by platform only; there is no configuration switch and no plaintext mode. */
export function defaultKeyProtector(platform: NodeJS.Platform = process.platform): KeyProtector {
  switch (platform) {
    case 'darwin': return new MacKeychainProtector();
    case 'win32': return new WindowsDpapiProtector();
    case 'linux': case 'freebsd': case 'openbsd': case 'netbsd': return new SecretServiceProtector();
    default: return new UnsupportedProtector();
  }
}

export const PRODUCTION_BACKENDS: readonly string[] = Object.freeze(['macos-keychain', 'linux-secret-service', 'windows-dpapi']);
