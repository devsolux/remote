import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CredentialStoreError, type KeyProtector, type ProtectorStatus, type VaultKeyReference } from '../../src/secure-store.js';

/**
 * Deterministic stand-ins for the OS credential store. Test-only: they live outside src/, are never bundled, and use
 * backend names no production vault accepts, so they cannot become a plaintext fallback.
 */
export class MemoryProtector implements KeyProtector {
  readonly description = 'in-memory test key protector';
  readonly keys = new Map<string, Buffer>();
  state: ProtectorStatus['state'] = 'available';
  calls: string[] = [];
  onCreate: (() => Promise<void>) | undefined;

  constructor(readonly backend = 'test-memory') {}

  private check(): void {
    if (this.state === 'locked') throw new CredentialStoreError('ACCESS_DENIED', 'The test credential store is locked.', 'locked');
    if (this.state === 'unavailable') throw new CredentialStoreError('NOT_SUPPORTED', 'The test credential store is unavailable.', 'unavailable');
  }

  async status(): Promise<ProtectorStatus> { return { backend: this.backend, state: this.state, detail: 'test' }; }

  async read(reference: VaultKeyReference): Promise<Buffer | undefined> {
    this.calls.push('read'); this.check();
    const key = this.keys.get(reference.homeId);
    return key === undefined ? undefined : Buffer.from(key);
  }

  async create(reference: VaultKeyReference, key: Buffer): Promise<void> {
    this.calls.push('create'); this.check();
    if (this.keys.has(reference.homeId)) throw new CredentialStoreError('CONFLICT', 'exists', 'invalid');
    this.keys.set(reference.homeId, Buffer.from(key));
    await this.onCreate?.();
  }

  async remove(reference: VaultKeyReference): Promise<boolean> {
    this.calls.push('remove');
    return this.keys.delete(reference.homeId);
  }
}

/** For subprocess tests: keys in a test-owned JSON file, standing in for an OS store shared across processes. */
export class FileProtector implements KeyProtector {
  readonly backend = 'test-file';
  readonly description = 'file-backed test key protector';
  constructor(private readonly directory: string) {}
  private get file(): string { return path.join(this.directory, 'test-keys.json'); }
  private async load(): Promise<Record<string, string>> {
    try { return JSON.parse(await readFile(this.file, 'utf8')) as Record<string, string>; } catch { return {}; }
  }
  async status(): Promise<ProtectorStatus> { return { backend: this.backend, state: 'available', detail: 'test' }; }
  async read(reference: VaultKeyReference): Promise<Buffer | undefined> {
    const value = (await this.load())[reference.homeId];
    return value === undefined ? undefined : Buffer.from(value, 'base64');
  }
  async create(reference: VaultKeyReference, key: Buffer): Promise<void> {
    const keys = await this.load();
    if (keys[reference.homeId] !== undefined) throw new CredentialStoreError('CONFLICT', 'exists', 'invalid');
    keys[reference.homeId] = key.toString('base64');
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFile(this.file, JSON.stringify(keys), { mode: 0o600 });
  }
  async remove(reference: VaultKeyReference): Promise<boolean> {
    const keys = await this.load();
    if (keys[reference.homeId] === undefined) return false;
    delete keys[reference.homeId];
    await writeFile(this.file, JSON.stringify(keys), { mode: 0o600 });
    return true;
  }
}
