import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { RuntimeConfig } from './config.js';
import { checkCancelled, errorCode, RemoteError } from './errors.js';

interface ProcessPathPolicy {
  resolve(input: string, options?: { allowMissing?: boolean }): Promise<string>;
}

type SessionStatus = 'starting' | 'running' | 'terminating' | 'exited' | 'failed';
type TerminationReason = 'timeout' | 'terminated' | 'cancelled' | 'shutdown' | 'spawn_failed' | null;

export interface ProcessMetadata {
  session_id: string;
  status: SessionStatus;
  command: string;
  cwd: string;
  started_at: string;
  finished_at: string | null;
  exit_code: number | null;
  signal: string | null;
  termination_reason: TerminationReason;
}

export interface ProcessSnapshot extends ProcessMetadata {
  /** stdout and stderr merged in arrival order. Cursors count UTF-8 bytes. */
  output: string;
  output_offset: number;
  next_offset: number;
  dropped_bytes: number;
}

interface Session {
  metadata: ProcessMetadata;
  child: ChildProcessWithoutNullStreams;
  output: Buffer;
  outputEnd: number;
  spawned: boolean;
  changed: Set<() => void>;
  runtimeTimer: NodeJS.Timeout | undefined;
  escalationTimer: NodeJS.Timeout | undefined;
  teardownTimer: NodeJS.Timeout | undefined;
}

const MAX_ARGUMENTS = 128;
const MAX_INPUT_BYTES = 65_536;
const MAX_WAIT_MS = 1_000;
const TERMINATION_GRACE_MS = 250;
const TEARDOWN_DEADLINE_MS = 1_500;

function objectInput(value: unknown, allowed: readonly string[]): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))) {
    throw new RemoteError('INVALID_ARGUMENT', 'Invalid process parameters.');
  }
}

function textInput(value: unknown, label: string, maxBytes: number, allowEmpty = false): asserts value is string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim().length === 0)
    || value.includes('\0') || Buffer.byteLength(value) > maxBytes) {
    throw new RemoteError('INVALID_ARGUMENT', `${label} must be text without NUL bytes, within the documented size limit.`);
  }
}

function integerInput(value: unknown, label: string, min: number, max: number): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RemoteError('INVALID_ARGUMENT', `${label} must be an integer between ${min} and ${max}.`);
  }
}

function completed(session: Session): boolean {
  return session.metadata.status === 'exited' || session.metadata.status === 'failed';
}

/** Managed processes are optional and run with the operating-system user's authority. */
export class ProcessService {
  private readonly sessions = new Map<string, Session>();
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly config: RuntimeConfig, private readonly policy: ProcessPathPolicy) {}

  private requireExecution(): void {
    if (!this.config.allowExec) {
      throw new RemoteError('ACCESS_DENIED', 'Process execution is disabled by the operator.');
    }
    if (this.closed) throw new RemoteError('PROCESS_ERROR', 'The process service is shutting down.');
  }

  private findSession(id: unknown): Session {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw new RemoteError('INVALID_ARGUMENT', 'session_id must be an owned session UUID.');
    }
    const session = this.sessions.get(id);
    if (!session) throw new RemoteError('NOT_FOUND', 'The process session was not found or has expired.');
    return session;
  }

  private notify(session: Session): void {
    for (const listener of [...session.changed]) listener();
  }

  private appendOutput(session: Session, chunk: Buffer): void {
    if (chunk.length === 0) return;
    session.outputEnd += chunk.length;
    const combined = Buffer.concat([session.output, chunk]);
    let first = Math.max(0, combined.length - this.config.maxOutputBytes);
    // Do not return a partial UTF-8 character after the ring drops its prefix.
    while (first < combined.length && (combined[first]! & 0xc0) === 0x80) first++;
    session.output = Buffer.from(combined.subarray(first));
    this.notify(session);
  }

  private snapshot(session: Session, offset?: number): ProcessSnapshot {
    const oldest = session.outputEnd - session.output.length;
    const requested = offset ?? oldest;
    let relative = Math.max(requested, oldest) - oldest;
    // Callers may retain a byte cursor that falls inside a multibyte character.
    while (relative < session.output.length && (session.output[relative]! & 0xc0) === 0x80) relative++;
    return {
      ...session.metadata,
      output: session.output.subarray(relative).toString('utf8'),
      output_offset: oldest + relative,
      next_offset: session.outputEnd,
      dropped_bytes: Math.max(0, oldest + relative - requested),
    };
  }

  private pruneCompleted(): void {
    const retained = [...this.sessions.values()].filter(completed);
    while (retained.length > this.config.maxProcesses) {
      const oldest = retained.shift();
      if (oldest) this.sessions.delete(oldest.metadata.session_id);
    }
  }

  private clearTimers(session: Session): void {
    clearTimeout(session.runtimeTimer);
    clearTimeout(session.escalationTimer);
    clearTimeout(session.teardownTimer);
    session.runtimeTimer = undefined;
    session.escalationTimer = undefined;
    session.teardownTimer = undefined;
  }

  private killOwnedTree(session: Session, signal: NodeJS.Signals): void {
    const pid = session.child.pid;
    if (!pid || pid <= 0) return;
    if (process.platform === 'win32') {
      // Once the parent has exited, its numeric PID may be reused by an unrelated process.
      if (session.child.exitCode !== null || session.child.signalCode !== null) return;
      const executable = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      // No shell interpolation, and the PID only comes from this service's child.
      execFile(executable, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true, timeout: MAX_WAIT_MS, maxBuffer: 4_096,
      }, () => { /* Completion is observed on the owned child, not inferred here. */ }).unref();
      return;
    }
    try { process.kill(-pid, signal); }
    catch (error) {
      if (errorCode(error) !== 'ESRCH') {
        // If the group operation was unavailable, try only the owned child.
        try { session.child.kill(signal); } catch { /* Keep the observed status. */ }
      }
    }
  }

  private scheduleTeardown(session: Session): void {
    if (session.teardownTimer !== undefined) return;
    session.teardownTimer = setTimeout(() => {
      if (session.child.exitCode === null && session.child.signalCode === null) this.killOwnedTree(session, 'SIGKILL');
      // A detached descendant can escape its group and retain a pipe. Bound cleanup,
      // preserving the observed status if even the primary process has not exited.
      session.child.stdin.destroy();
      session.child.stdout.destroy();
      session.child.stderr.destroy();
      session.child.unref();
      this.notify(session);
    }, TEARDOWN_DEADLINE_MS);
    session.teardownTimer.unref();
  }

  private stop(session: Session, reason: Exclude<TerminationReason, null | 'spawn_failed'>): void {
    if (completed(session) || session.metadata.status === 'terminating') return;
    session.metadata.status = 'terminating';
    session.metadata.termination_reason = reason;
    clearTimeout(session.runtimeTimer);
    session.runtimeTimer = undefined;
    this.killOwnedTree(session, 'SIGTERM');
    session.escalationTimer = setTimeout(() => this.killOwnedTree(session, 'SIGKILL'), TERMINATION_GRACE_MS);
    session.escalationTimer.unref();
    this.scheduleTeardown(session);
    this.notify(session);
  }

  private async waitFor(session: Session, predicate: () => boolean, milliseconds: number, signal?: AbortSignal): Promise<void> {
    checkCancelled(signal);
    if (predicate() || milliseconds === 0) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        session.changed.delete(changed);
        signal?.removeEventListener('abort', aborted);
      };
      const done = () => { cleanup(); resolve(); };
      const changed = () => { if (predicate()) done(); };
      const aborted = () => { cleanup(); reject(new RemoteError('CANCELLED', 'The operation was cancelled.')); };
      const timer = setTimeout(done, milliseconds);
      session.changed.add(changed);
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
    });
  }

  async startProcess(input: { command: string; args?: string[]; cwd?: string; timeout_ms?: number }, signal?: AbortSignal): Promise<ProcessSnapshot> {
    this.requireExecution();
    checkCancelled(signal);
    objectInput(input, ['command', 'args', 'cwd', 'timeout_ms']);
    textInput(input.command, 'command', 4_096);
    const args = input.args ?? [];
    if (!Array.isArray(args) || args.length > MAX_ARGUMENTS) {
      throw new RemoteError('INVALID_ARGUMENT', `args must contain at most ${MAX_ARGUMENTS} strings.`);
    }
    for (const argument of args) textInput(argument, 'Each argument', 8_192, true);
    if (args.reduce((size, argument) => size + Buffer.byteLength(argument), 0) > MAX_INPUT_BYTES) {
      throw new RemoteError('LIMIT_EXCEEDED', 'The combined arguments exceed 64 KiB.');
    }
    const timeout = input.timeout_ms ?? this.config.maxProcessRuntimeMs;
    integerInput(timeout, 'timeout_ms', 1, this.config.maxProcessRuntimeMs);
    const requestedCwd = input.cwd ?? this.config.roots[0];
    if (requestedCwd === undefined) throw new RemoteError('ACCESS_DENIED', 'Configure an approved root before executing a process.');
    textInput(requestedCwd, 'cwd', 4_096);
    const cwd = await this.policy.resolve(requestedCwd);
    if (!(await stat(cwd)).isDirectory()) throw new RemoteError('INVALID_ARGUMENT', 'cwd must be a directory.');
    this.requireExecution();
    checkCancelled(signal);
    if ([...this.sessions.values()].filter(session => !completed(session)).length >= this.config.maxProcesses) {
      throw new RemoteError('LIMIT_EXCEEDED', 'The maximum number of active process sessions has been reached.');
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(input.command, args, {
        cwd, shell: false, detached: process.platform !== 'win32',
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      throw new RemoteError('PROCESS_ERROR', 'The executable could not be started.');
    }
    const session: Session = {
      metadata: {
        session_id: randomUUID(), status: 'starting', command: input.command, cwd,
        started_at: new Date().toISOString(), finished_at: null, exit_code: null,
        signal: null, termination_reason: null,
      },
      child, output: Buffer.alloc(0), outputEnd: 0, spawned: false, changed: new Set(),
      runtimeTimer: undefined, escalationTimer: undefined, teardownTimer: undefined,
    };
    this.sessions.set(session.metadata.session_id, session);
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder('utf8');
      let flushed = false;
      const flush = () => {
        if (!flushed) this.appendOutput(session, Buffer.from(decoder.end()));
        flushed = true;
      };
      stream.on('data', (chunk: Buffer) => this.appendOutput(session, Buffer.from(decoder.write(chunk))));
      stream.once('end', flush);
      stream.once('close', flush);
    }
    // EPIPE is a request error, never an uncaught server exception.
    child.stdin.on('error', () => this.notify(session));
    child.on('error', () => {
      if (session.spawned) { this.notify(session); return; }
      session.metadata.status = 'failed';
      session.metadata.termination_reason = 'spawn_failed';
      session.metadata.finished_at = new Date().toISOString();
      this.clearTimers(session);
      this.notify(session);
      this.pruneCompleted();
    });
    child.on('exit', (code, exitSignal) => {
      session.metadata.exit_code = code;
      session.metadata.signal = exitSignal;
      clearTimeout(session.runtimeTimer);
      clearTimeout(session.escalationTimer);
      session.runtimeTimer = undefined;
      session.escalationTimer = undefined;
      if (!completed(session)) session.metadata.status = 'terminating';
      // A session owns its process group. Residual descendants must not retain pipes.
      if (process.platform !== 'win32') this.killOwnedTree(session, 'SIGKILL');
      this.scheduleTeardown(session);
      this.notify(session);
    });
    child.on('close', (code, exitSignal) => {
      if (session.metadata.status !== 'failed') session.metadata.status = 'exited';
      session.metadata.exit_code = code;
      session.metadata.signal = exitSignal;
      session.metadata.finished_at = new Date().toISOString();
      this.clearTimers(session);
      this.notify(session);
      this.pruneCompleted();
    });
    session.runtimeTimer = setTimeout(() => this.stop(session, 'timeout'), timeout);
    session.runtimeTimer.unref();

    const aborted = () => this.stop(session, 'cancelled');
    signal?.addEventListener('abort', aborted, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => {
          session.spawned = true;
          if (session.metadata.status === 'starting') session.metadata.status = 'running';
          else if (session.metadata.status === 'terminating') this.killOwnedTree(session, 'SIGTERM');
          this.notify(session);
          resolve();
        });
        child.once('error', () => reject(new RemoteError('PROCESS_ERROR', 'The executable could not be started.')));
      });
      checkCancelled(signal);
      return this.snapshot(session);
    } finally {
      signal?.removeEventListener('abort', aborted);
    }
  }

  async readProcessOutput(input: { session_id: string; offset?: number; wait_ms?: number }, signal?: AbortSignal): Promise<ProcessSnapshot> {
    this.requireExecution();
    checkCancelled(signal);
    objectInput(input, ['session_id', 'offset', 'wait_ms']);
    const session = this.findSession(input.session_id);
    if (input.offset !== undefined) integerInput(input.offset, 'offset', 0, session.outputEnd);
    const wait = input.wait_ms ?? 0;
    integerInput(wait, 'wait_ms', 0, MAX_WAIT_MS);
    const offset = input.offset ?? session.outputEnd - session.output.length;
    await this.waitFor(session, () => session.outputEnd > offset || completed(session), wait, signal);
    checkCancelled(signal);
    return this.snapshot(session, input.offset);
  }

  async interactWithProcess(input: { session_id: string; input: string; close_stdin?: boolean }, signal?: AbortSignal): Promise<ProcessSnapshot> {
    this.requireExecution();
    checkCancelled(signal);
    objectInput(input, ['session_id', 'input', 'close_stdin']);
    textInput(input.input, 'input', MAX_INPUT_BYTES, true);
    if (input.close_stdin !== undefined && typeof input.close_stdin !== 'boolean') {
      throw new RemoteError('INVALID_ARGUMENT', 'close_stdin must be a boolean.');
    }
    const session = this.findSession(input.session_id);
    if (session.metadata.status !== 'running' || session.child.stdin.destroyed || session.child.stdin.writableEnded) {
      throw new RemoteError('PROCESS_ERROR', 'The process no longer accepts input.');
    }
    if (input.input.length === 0 && !input.close_stdin) return this.snapshot(session);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        session.child.stdin.removeListener('error', failed);
      };
      let settled = false;
      const finish = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error); else resolve();
      };
      const failed = () => finish(new RemoteError('PROCESS_ERROR', 'The process stopped accepting input; delivery may have occurred.'));
      const aborted = () => finish(new RemoteError('CANCELLED', 'The input request was cancelled; delivery may have occurred.'));
      const timer = setTimeout(() => finish(new RemoteError('PROCESS_ERROR', 'Timed out sending process input; delivery may have occurred.')), MAX_WAIT_MS);
      signal?.addEventListener('abort', aborted, { once: true });
      session.child.stdin.once('error', failed);
      if (input.close_stdin) session.child.stdin.end(input.input, 'utf8', () => finish());
      else session.child.stdin.write(input.input, 'utf8', error => error ? failed() : finish());
    });
    checkCancelled(signal);
    return this.snapshot(session);
  }

  async terminateProcess(input: { session_id: string }, signal?: AbortSignal): Promise<ProcessSnapshot> {
    this.requireExecution();
    checkCancelled(signal);
    objectInput(input, ['session_id']);
    const session = this.findSession(input.session_id);
    this.stop(session, 'terminated');
    await this.waitFor(session, () => completed(session), MAX_WAIT_MS, signal);
    checkCancelled(signal);
    return this.snapshot(session);
  }

  listSessions(): { sessions: ProcessMetadata[] } {
    this.requireExecution();
    return { sessions: [...this.sessions.values()].map(session => ({ ...session.metadata })) };
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      const active = [...this.sessions.values()].filter(session => !completed(session));
      for (const session of active) this.stop(session, 'shutdown');
      await Promise.all(active.map(session => this.waitFor(session, () => completed(session), TEARDOWN_DEADLINE_MS + 100)));
    })();
    return this.closePromise;
  }
}
