import { RemoteError } from '../errors.js';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

/** Validate, do not normalize: collapsing '..' can hide an attempted escape. */
export function validateRemotePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 4096 ||
      input.startsWith('/') || input.includes('\\') || CONTROL_CHARACTERS.test(input) ||
      /^[A-Za-z]:/u.test(input) ||
      input.split('/').some((segment) => segment === '' || segment === '.' || segment === '..' ||
        /[<>:"|?*]/u.test(segment) || /[. ]$/u.test(segment) || WINDOWS_RESERVED.test(segment))) {
    throw new RemoteError('INVALID_ARGUMENT', 'Remote file paths must be portable relative POSIX paths without traversal, controls, or reserved filenames.');
  }
  return input;
}

/** Object/repository prefix, without a leading or trailing slash. */
export function normalizeRemotePrefix(input: string = ''): string {
  if (input === '') return '';
  const value = input.endsWith('/') ? input.slice(0, -1) : input;
  return validateRemotePath(value);
}

/** FTP/SFTP roots are explicit absolute POSIX paths. */
export function validateRemoteRoot(input: string): string {
  if (input === '/') return input;
  if (!input.startsWith('/')) {
    throw new RemoteError('INVALID_ARGUMENT', 'FTP and SFTP roots must be absolute POSIX paths.');
  }
  const value = input.endsWith('/') ? input.slice(0, -1) : input;
  validateRemotePath(value.slice(1));
  return value;
}

export function joinRemotePrefix(prefix: string, path: string): string {
  const safePath = validateRemotePath(path);
  const safePrefix = normalizeRemotePrefix(prefix);
  return safePrefix === '' ? safePath : `${safePrefix}/${safePath}`;
}
