import os from 'node:os';
import path from 'node:path';
import { RemoteError } from '../errors.js';

/** Shared by the path check and the file-contents check, so both mistakes get the same fix. */
export const PUBLIC_KEY_GUIDANCE = 'privateKeyPath names a public key. Use the private key file that ssh-keygen wrote beside it, '
  + 'without .pub (for example ~/.ssh/id_ed25519, not ~/.ssh/id_ed25519.pub); the .pub file belongs in the server\'s authorized_keys.';

/** An OpenSSH public key line, an RFC 4716 public key, or a PEM public key: never a private key. */
export function publicKeyContents(data: Buffer): boolean {
  const start = data.subarray(0, 256).toString('latin1').trimStart();
  return /^(?:ssh-|ecdsa-|sk-)[A-Za-z0-9@.-]+ [A-Za-z0-9+/]/u.test(start)
    || /^---- BEGIN SSH2 PUBLIC KEY ----/u.test(start)
    || /^-----BEGIN (?:RSA )?PUBLIC KEY-----/u.test(start);
}

export interface KeyPathOptions {
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * Resolves an operator-configured SSH private key path the way OpenSSH users write it on every OS:
 * an absolute path (`/home/me/.ssh/id_ed25519`, `C:\Users\me\.ssh\id_ed25519`, `C:/Users/me/.ssh/id_ed25519`) or one
 * relative to the user's home with `~/` (and `~\` on Windows), where home is os.homedir(): HOME on macOS and Linux,
 * USERPROFILE on Windows. `~user` forms, relative paths and Windows network (UNC) paths are refused.
 */
export function resolvePrivateKeyPath(value: unknown, options: KeyPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const api = platform === 'win32' ? path.win32 : path.posix;
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new RemoteError('INVALID_CONFIG', 'privateKeyPath must be a file path without control characters.');
  }
  let expanded = value;
  if (platform === 'win32' ? /^~[\\/]/u.test(value) : value.startsWith('~/')) {
    const home = options.homeDir ?? os.homedir();
    if (!api.isAbsolute(home)) throw new RemoteError('INVALID_CONFIG', 'The user home directory is unknown, so a ~ privateKeyPath cannot be resolved. Use an absolute path.');
    expanded = api.join(home, value.slice(2));
  } else if (value.startsWith('~')) {
    throw new RemoteError('INVALID_CONFIG', 'privateKeyPath supports ~/ for your own home directory only, not ~user.');
  }
  if (!api.isAbsolute(expanded)) throw new RemoteError('INVALID_CONFIG', 'privateKeyPath must be absolute or start with ~/.');
  if (platform === 'win32' && /^[\\/]{2}/u.test(expanded)) {
    throw new RemoteError('INVALID_CONFIG', 'privateKeyPath must be on a local drive, not a network share.');
  }
  const resolved = api.resolve(expanded);
  if (resolved === api.parse(resolved).root) throw new RemoteError('INVALID_CONFIG', 'privateKeyPath must name a file.');
  // ssh-keygen writes the private key without an extension and the public key beside it as NAME.pub.
  if (api.basename(resolved).toLowerCase().endsWith('.pub')) throw new RemoteError('INVALID_CONFIG', PUBLIC_KEY_GUIDANCE);
  return resolved;
}
