import { createHmac, randomBytes } from 'node:crypto';

/**
 * A digest keyed with a random per-process key. Sync plans record which authentication identity produced a preview,
 * so an apply can refuse a changed identity, without retaining secret values or making them guessable offline.
 * Digests never leave the process: they are compared in memory and never returned through MCP or written to disk.
 */
const key = randomBytes(32);

export function identityDigest(...parts: readonly (string | Buffer)[]): string {
  const hmac = createHmac('sha256', key);
  for (const part of parts) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part, 'utf8');
    hmac.update(`${bytes.length}:`).update(bytes);
  }
  return hmac.digest('hex').slice(0, 32);
}
