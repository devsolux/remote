import { spawn } from 'node:child_process';
import os from 'node:os';
import { abortError, RemoteError } from './errors.js';

/**
 * Internal helper processes (OS credential tools and the GitHub CLI). Never exposed through MCP and independent of
 * allowExec: callers pass a fixed, trusted executable and literal arguments; no shell, no inherited environment.
 */
export interface HelperOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly stdin?: Buffer | string;
  readonly timeoutMs: number;
  readonly maxStdout: number;
  readonly maxStderr?: number;
  readonly signal?: AbortSignal;
  readonly cwd?: string;
}

export interface HelperResult {
  /** Exit code, or null when the helper was terminated by a signal. */
  readonly code: number | null;
  readonly stdout: Buffer;
  /** Bounded diagnostic text for classification only; never surfaced to MCP clients or logs. */
  readonly stderr: string;
}

export type HelperRunner = (executable: string, args: readonly string[], options: HelperOptions) => Promise<HelperResult>;

export const runHelper: HelperRunner = (executable, args, options) => new Promise<HelperResult>((resolve, reject) => {
  if (options.signal?.aborted) { reject(abortError(options.signal, 'The operation was cancelled.')); return; }
  const maxStderr = options.maxStderr ?? 16_384;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(executable, [...args], {
      shell: false, windowsHide: true, detached: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...options.env }, cwd: options.cwd ?? os.homedir(),
    });
  } catch {
    reject(new RemoteError('NOT_SUPPORTED', 'A required helper program could not be started.'));
    return;
  }
  const stdout: Buffer[] = [];
  let stdoutLength = 0;
  let stderr = '';
  let failure: RemoteError | undefined;
  let settled = false;
  let killTimer: NodeJS.Timeout | undefined;
  const terminate = (reason: RemoteError) => {
    failure ??= reason;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      killTimer ??= setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 1_000);
      killTimer.unref();
    }
  };
  const timer = setTimeout(() => terminate(new RemoteError('IO_ERROR', 'A helper program exceeded its time limit and was stopped.')), options.timeoutMs);
  const onAbort = () => terminate(abortError(options.signal, 'The operation was cancelled.'));
  options.signal?.addEventListener('abort', onAbort, { once: true });
  child.stdout!.on('data', (chunk: Buffer) => {
    stdoutLength += chunk.length;
    if (stdoutLength > options.maxStdout) { chunk.fill(0); terminate(new RemoteError('LIMIT_EXCEEDED', 'A helper program produced more output than allowed.')); return; }
    stdout.push(chunk);
  });
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { if (stderr.length < maxStderr) stderr += chunk.slice(0, maxStderr - stderr.length); });
  child.stdin!.on('error', () => { /* A helper may exit before reading stdin; its exit status reports the outcome. */ });
  const finish = (code: number | null, error?: RemoteError) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    options.signal?.removeEventListener('abort', onAbort);
    const output = Buffer.concat(stdout, Math.min(stdoutLength, options.maxStdout));
    for (const chunk of stdout) chunk.fill(0);
    if (error ?? failure) { output.fill(0); reject(error ?? failure); return; }
    resolve({ code, stdout: output, stderr });
  };
  child.once('error', (error: NodeJS.ErrnoException) => finish(null, error.code === 'ENOENT' || error.code === 'EACCES'
    ? new RemoteError('NOT_SUPPORTED', 'A required helper program is missing or not executable.')
    : new RemoteError('IO_ERROR', 'A helper program could not be run.')));
  child.once('close', code => finish(code));
  child.stdin!.end(options.stdin ?? '');
});

/** A minimal environment for system helpers: only what locating the user's own stores requires. */
export function helperEnvironment(source: NodeJS.ProcessEnv, names: readonly string[], fixed: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const name of names) {
    // Windows environment names are case-insensitive; Node exposes them with their original spelling.
    const key = process.platform === 'win32' ? Object.keys(source).find(candidate => candidate.toUpperCase() === name.toUpperCase()) : name;
    const value = key === undefined ? undefined : source[key];
    if (typeof value === 'string' && value.length > 0 && !value.includes('\0')) env[name] = value;
  }
  return Object.assign(env, fixed);
}
