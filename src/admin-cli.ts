import { validateConfigDocument, validateRemoteDefinition, type ConfigDocument } from './config.js';
import { RemoteError } from './errors.js';
import { runDoctor } from './doctor.js';
import {
  CredentialStore, readPrivateJson, resolveProfilePaths, validateCredential, validateProfileName,
  withPrivateLock, writePrivateJson, type ProfilePathOptions, type ProfilePaths,
} from './profile-store.js';
import type { KeyProtector } from './secure-store.js';

type InputStream = AsyncIterable<string | Uint8Array> & { readonly isTTY?: boolean };

export interface AdminCommandOptions extends ProfilePathOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: InputStream | string;
  readonly stdout?: { write(chunk: string): unknown };
  /** In-process test seam only; the published entry point always uses the platform's OS credential store. */
  readonly protector?: KeyProtector;
}

async function stdinJson(input: InputStream | string, maxBytes: number): Promise<unknown> {
  if (typeof input !== 'string' && input.isTTY) {
    throw new RemoteError('INVALID_ARGUMENT', 'Supply a JSON object through stdin from a pipe or private file. Interactive secret entry is not supported.');
  }
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    if (typeof input === 'string') {
      length = Buffer.byteLength(input);
      if (length > maxBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The stdin JSON exceeds the command byte limit.');
      chunks.push(Buffer.from(input));
    } else {
      for await (const chunk of input) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
        length += bytes.length;
        if (length > maxBytes) throw new RemoteError('LIMIT_EXCEEDED', 'The stdin JSON exceeds the command byte limit.');
        chunks.push(bytes);
      }
    }
    const combined = Buffer.concat(chunks, length);
    // ignoreBOM: false strips a UTF-8 BOM, which Windows redirection and PowerShell commonly add.
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(combined)) as unknown; }
    catch { throw new RemoteError('INVALID_ARGUMENT', 'Stdin must contain one valid JSON object encoded as UTF-8. Submitted values are not included in errors.'); }
    finally { combined.fill(0); }
  } finally { for (const chunk of chunks) chunk.fill(0); }
}

function output(options: AdminCommandOptions, value: unknown): void {
  (options.stdout ?? process.stdout).write(`${JSON.stringify(value, null, 2)}\n`);
}

async function readConfig(locations: ProfilePaths): Promise<ConfigDocument> {
  return validateConfigDocument(await readPrivateJson(locations.configFile, 65_536) ?? {}, locations.dataDirectory);
}

async function updateConfig(locations: ProfilePaths, update: (current: ConfigDocument) => unknown): Promise<void> {
  await withPrivateLock(locations.dataDirectory, async () => {
    const current = await readConfig(locations);
    const next = await validateConfigDocument(update(current), locations.dataDirectory);
    await writePrivateJson(locations.configFile, next, 65_536);
  });
}

function usage(message: string): never { throw new RemoteError('INVALID_ARGUMENT', message); }

function projectArguments(args: readonly string[]): { localPath: string; remote: string; allowPull: true; allowPush: boolean } {
  let localPath: string | undefined;
  let remote: string | undefined;
  let allowPush = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (seen.has(flag)) usage('Project flags may be supplied only once.');
    seen.add(flag);
    if (flag === '--allow-push') { allowPush = true; continue; }
    if (flag !== '--local' && flag !== '--remote') usage('Usage: project add NAME --local ABSOLUTE_DIRECTORY --remote REMOTE_NAME [--allow-push]');
    const value = args[++index];
    if (value === undefined || value.startsWith('--')) usage('Every --local and --remote option requires a value.');
    if (flag === '--local') localPath = value;
    else remote = value;
  }
  if (localPath === undefined || remote === undefined) usage('Usage: project add NAME --local ABSOLUTE_DIRECTORY --remote REMOTE_NAME [--allow-push]');
  validateProfileName(remote);
  return { localPath, remote, allowPull: true, allowPush };
}

/** Operator CLI only. Does not exit the process or start an MCP server; only doctor contacts a provider (read-only gh auth status). */
export async function runAdminCommand(args: string[], options: AdminCommandOptions = {}): Promise<boolean> {
  const command = args[0];
  if (command !== 'init' && command !== 'remote' && command !== 'project' && command !== 'credential' && command !== 'doctor') return false;
  const locations = resolveProfilePaths(options.env ?? process.env, options);
  const input = options.stdin ?? process.stdin;
  const store = () => new CredentialStore(locations.dataDirectory, options.protector ? { protector: options.protector } : {});
  if (command === 'doctor') {
    if (args.length !== 1) usage('Usage: doctor');
    output(options, await runDoctor(locations, { store: store(), env: options.env ?? process.env }));
    return true;
  }
  if (command === 'init') {
    if (args.length !== 1 && !(args.length === 2 && args[1] === '--allow-write')) usage('Usage: init [--allow-write]');
    let initialized = false;
    await withPrivateLock(locations.dataDirectory, async () => {
      const existing = await readPrivateJson(locations.configFile, 65_536);
      if (existing !== undefined) { await validateConfigDocument(existing, locations.dataDirectory); return; }
      const template = { roots: [], allowWrite: args[1] === '--allow-write', allowExec: false, remotes: {}, projects: {} };
      await writePrivateJson(locations.configFile, template, 65_536);
      initialized = true;
    });
    output(options, { initialized, dataDirectory: locations.dataDirectory, configFile: locations.configFile });
    return true;
  }
  const action = args[1];
  if (command === 'remote') {
    if (action === 'list' && args.length === 2) {
      const config = await readConfig(locations);
      output(options, { remotes: Object.entries(config.remotes ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, definition]) => ({ name, ...definition })) });
      return true;
    }
    if (action !== 'add' || args.length !== 3) usage('Usage: remote add NAME < remote.json | remote list');
    const name = args[2];
    validateProfileName(name);
    const remote = validateRemoteDefinition(await stdinJson(input, 65_536));
    // Mirror credential set: a saved credential of another type would only fail at the first sync.
    const saved = remote.credential === undefined ? undefined : (await store().list()).find(item => item.name === remote.credential);
    if (saved && saved.type !== remote.type) throw new RemoteError('INVALID_CONFIG', 'The saved credential with that name has a different type than this remote.');
    await updateConfig(locations, current => {
      if (Object.hasOwn(current.remotes ?? {}, name)) throw new RemoteError('CONFLICT', 'That remote name already exists. Edit the operator config deliberately to change it.');
      return { ...current, remotes: { ...current.remotes, [name]: remote } };
    });
    output(options, { added: { name, type: remote.type, ...(remote.credential === undefined ? {} : { credential: remote.credential }) } });
    return true;
  }
  if (command === 'project') {
    if (action === 'list' && args.length === 2) {
      const config = await readConfig(locations);
      output(options, { projects: Object.entries(config.projects ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([name, definition]) => ({ name, ...definition })) });
      return true;
    }
    if (action !== 'add' || args.length < 7) usage('Usage: project add NAME --local ABSOLUTE_DIRECTORY --remote REMOTE_NAME [--allow-push] | project list');
    const name = args[2];
    validateProfileName(name);
    const project = projectArguments(args.slice(3));
    await updateConfig(locations, current => {
      if (Object.hasOwn(current.projects ?? {}, name)) throw new RemoteError('CONFLICT', 'That project name already exists. Edit the operator config deliberately to change it.');
      return { ...current, projects: { ...current.projects, [name]: project } };
    });
    output(options, { added: { name, ...project } });
    return true;
  }
  const credentials = store();
  if (action === 'list' && args.length === 2) {
    output(options, { storage: credentials.backend, credentials: await credentials.list() });
    return true;
  }
  if ((action !== 'set' && action !== 'remove') || args.length !== 3) usage('Usage: credential set NAME < credential.json | credential list | credential remove NAME');
  const name = args[2];
  validateProfileName(name);
  if (action === 'remove') {
    output(options, { removed: await credentials.remove(name), name });
    return true;
  }
  const credential = validateCredential(await stdinJson(input, 262_144));
  const config = await readConfig(locations);
  if (Object.values(config.remotes ?? {}).some(remote => remote.credential === name && remote.type !== credential.type)) {
    throw new RemoteError('INVALID_CONFIG', 'The credential type does not match a remote that references this name.');
  }
  const { replaced } = await credentials.set(name, credential);
  output(options, { saved: { name, type: credential.type, replaced, storage: credentials.backend } });
  return true;
}
