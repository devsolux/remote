import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig, type RuntimeConfig } from '../src/config.js';
import { RemoteError } from '../src/errors.js';
import { PathPolicy } from '../src/path-policy.js';
import { ProcessService, type ProcessSnapshot } from '../src/processes.js';

const hasCode = (code: string) => (error: unknown) => error instanceof RemoteError && error.code === code;

async function fixture(t: TestContext, overrides: Partial<RuntimeConfig> = {}) {
  const directory = await mkdtemp(path.join(process.cwd(), '.test-build', 'process-'));
  const config: RuntimeConfig = {
    ...await loadConfig({
      REMOTE_MCP_ROOTS: JSON.stringify([directory]),
      REMOTE_MCP_ALLOW_EXEC: 'true',
      REMOTE_MCP_MAX_PROCESS_RUNTIME_MS: '5000',
    }),
    ...overrides,
  };
  const policy = new PathPolicy(config);
  const service = new ProcessService(config, policy);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, config, policy, service };
}

async function finished(service: ProcessService, initial: ProcessSnapshot): Promise<ProcessSnapshot> {
  const deadline = Date.now() + 7_000;
  let current = initial;
  while (current.status !== 'exited' && current.status !== 'failed') {
    assert.ok(Date.now() < deadline, 'child must finish within the test deadline');
    current = await service.readProcessOutput({ session_id: initial.session_id, offset: current.next_offset, wait_ms: 1_000 });
  }
  return service.readProcessOutput({ session_id: initial.session_id });
}

test('process service enforces operator execution permission and configured roots', async t => {
  const { service, config, policy } = await fixture(t, { allowExec: false });
  await assert.rejects(service.startProcess({ command: process.execPath }), hasCode('ACCESS_DENIED'));
  await assert.rejects(service.readProcessOutput({ session_id: randomUUID() }), hasCode('ACCESS_DENIED'));
  await assert.rejects(service.interactWithProcess({ session_id: randomUUID(), input: '' }), hasCode('ACCESS_DENIED'));
  await assert.rejects(service.terminateProcess({ session_id: randomUUID() }), hasCode('ACCESS_DENIED'));
  assert.throws(() => service.listSessions(), hasCode('ACCESS_DENIED'));
  const unconfigured = new ProcessService({ ...config, allowExec: true, roots: [] }, policy);
  t.after(() => unconfigured.close());
  await assert.rejects(unconfigured.startProcess({ command: process.execPath }), hasCode('ACCESS_DENIED'));
});

test('real child output, exit status, literal arguments, and approved cwd', async t => {
  const { service, config } = await fixture(t);
  const args = ['hello; echo injected', '$(echo injected)', 'a b', 'ü'];
  const session = await service.startProcess({
    command: process.execPath,
    args: ['-e', 'process.stdout.write(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd()}));', '--', ...args],
  });
  const result = await finished(service, session);
  assert.equal(result.status, 'exited');
  assert.equal(result.exit_code, 0);
  assert.equal(result.termination_reason, null);
  assert.deepEqual(JSON.parse(result.output), { args, cwd: config.roots[0] });
  assert.ok(result.finished_at);
  const mixed = await finished(service, await service.startProcess({
    command: process.execPath, args: ['-e', "process.stdout.write('stdout\\n');process.stderr.write('stderr\\n');process.exitCode=7;"],
  }));
  assert.match(mixed.output, /stdout/);
  assert.match(mixed.output, /stderr/);
  assert.equal(mixed.exit_code, 7);
});

test('interactive stdin is bounded and closes cleanly', async t => {
  const { service } = await fixture(t);
  const session = await service.startProcess({
    command: process.execPath,
    args: ['-e', 'process.stdin.on("data",chunk=>process.stdout.write(chunk));process.stdin.on("end",()=>process.exit(0));'],
  });
  await assert.rejects(service.interactWithProcess({ session_id: session.session_id, input: 'x'.repeat(65_537) }), hasCode('INVALID_ARGUMENT'));
  await service.interactWithProcess({ session_id: session.session_id, input: 'héllo\n', close_stdin: true });
  const result = await finished(service, session);
  assert.equal(result.output, 'héllo\n');
  assert.equal(result.exit_code, 0);
  await assert.rejects(service.interactWithProcess({ session_id: session.session_id, input: 'late' }), hasCode('PROCESS_ERROR'));
});

test('output ring bounds memory and reports absolute UTF-8 cursors without broken characters', async t => {
  const { service } = await fixture(t, { maxOutputBytes: 1_025 });
  const result = await finished(service, await service.startProcess({
    command: process.execPath, args: ['-e', "process.stdout.write('🙂'.repeat(25000)+'TAIL');"],
  }));
  const fromStart = await service.readProcessOutput({ session_id: result.session_id, offset: 0 });
  assert.ok(Buffer.byteLength(fromStart.output) <= 1_025);
  assert.ok(fromStart.dropped_bytes > 0);
  assert.ok(!fromStart.output.includes('\ufffd'));
  assert.ok(fromStart.output.endsWith('TAIL'));
  assert.equal(fromStart.next_offset, 100_004);
  assert.equal(fromStart.output_offset + Buffer.byteLength(fromStart.output), fromStart.next_offset);
  const tail = await service.readProcessOutput({ session_id: result.session_id, offset: result.next_offset - 4 });
  assert.equal(tail.output, 'TAIL');
  const exhausted = await service.readProcessOutput({ session_id: result.session_id, offset: result.next_offset });
  assert.equal(exhausted.output, '');
  await assert.rejects(service.readProcessOutput({ session_id: result.session_id, offset: result.next_offset + 1 }), hasCode('INVALID_ARGUMENT'));
});

test('decoder preserves UTF-8 split across separate child writes', async t => {
  const { service } = await fixture(t);
  const result = await finished(service, await service.startProcess({
    command: process.execPath,
    args: ['-e', 'process.stdout.write(Buffer.from([0xf0,0x9f]));setTimeout(()=>process.stdout.write(Buffer.from([0x99,0x82])),20);'],
  }));
  assert.equal(result.output, '🙂');
  assert.equal(result.next_offset, 4);
});

test('hard runtime timeout observes child termination', async t => {
  const { service } = await fixture(t);
  const started = Date.now();
  const session = await service.startProcess({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeout_ms: 100 });
  const result = await finished(service, session);
  assert.equal(result.status, 'exited');
  assert.equal(result.termination_reason, 'timeout');
  assert.ok(Date.now() - started < 3_000);
});

test('only owned opaque session IDs can be read, sent input, or terminated', async t => {
  const { service } = await fixture(t);
  const missing = randomUUID();
  await assert.rejects(service.readProcessOutput({ session_id: missing }), hasCode('NOT_FOUND'));
  await assert.rejects(service.interactWithProcess({ session_id: missing, input: '' }), hasCode('NOT_FOUND'));
  await assert.rejects(service.terminateProcess({ session_id: missing }), hasCode('NOT_FOUND'));
  await assert.rejects(service.terminateProcess({ session_id: String(process.pid) }), hasCode('INVALID_ARGUMENT'));
  const session = await service.startProcess({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] });
  const result = await finished(service, await service.terminateProcess({ session_id: session.session_id }));
  assert.equal(result.status, 'exited');
  assert.equal(result.termination_reason, 'terminated');
  assert.equal((await service.terminateProcess({ session_id: session.session_id })).status, 'exited');
});

test('active concurrency and completed-session retention are bounded', async t => {
  const { service } = await fixture(t, { maxProcesses: 2 });
  const command = { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] };
  const one = await service.startProcess(command);
  const two = await service.startProcess(command);
  await assert.rejects(service.startProcess(command), hasCode('LIMIT_EXCEEDED'));
  await service.terminateProcess({ session_id: one.session_id });
  await service.terminateProcess({ session_id: two.session_id });
  await finished(service, await service.startProcess({ command: process.execPath, args: ['-e', ''] }));
  assert.equal(service.listSessions().sessions.length, 2);
  await assert.rejects(service.readProcessOutput({ session_id: one.session_id }), hasCode('NOT_FOUND'));
});

test('invalid process parameters and startup failures cannot escape service validation', async t => {
  const { service, directory } = await fixture(t);
  await assert.rejects(service.startProcess({ command: '   ' }), hasCode('INVALID_ARGUMENT'));
  await assert.rejects(service.startProcess({ command: process.execPath, args: ['bad\0arg'] }), hasCode('INVALID_ARGUMENT'));
  await assert.rejects(service.startProcess({ command: process.execPath, args: Array.from({ length: 129 }, () => '') }), hasCode('INVALID_ARGUMENT'));
  await assert.rejects(service.startProcess({ command: process.execPath, timeout_ms: 5_001 }), hasCode('INVALID_ARGUMENT'));
  await assert.rejects(service.startProcess({ command: process.execPath, cwd: path.dirname(directory) }), hasCode('ACCESS_DENIED'));
  await assert.rejects(service.startProcess({ command: process.execPath, env: { SECRET: 'override' } } as never), hasCode('INVALID_ARGUMENT'));
  await assert.rejects(service.startProcess({ command: path.join(directory, 'does-not-exist') }), hasCode('PROCESS_ERROR'));
  assert.equal(service.listSessions().sessions.at(-1)?.status, 'failed');
});

test('request cancellation stops waiting without silently terminating an established session', async t => {
  const { service } = await fixture(t);
  const alreadyCancelled = new AbortController();
  alreadyCancelled.abort();
  await assert.rejects(service.startProcess({ command: process.execPath }, alreadyCancelled.signal), hasCode('CANCELLED'));
  assert.equal(service.listSessions().sessions.length, 0);
  const session = await service.startProcess({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] });
  const cancellation = new AbortController();
  const waiting = service.readProcessOutput({ session_id: session.session_id, offset: 0, wait_ms: 1_000 }, cancellation.signal);
  cancellation.abort();
  await assert.rejects(waiting, hasCode('CANCELLED'));
  assert.equal(service.listSessions().sessions[0]?.status, 'running');
  await service.terminateProcess({ session_id: session.session_id });
});

test('natural parent exit tears down descendants retaining inherited pipes', { skip: process.platform === 'win32' }, async t => {
  const { service } = await fixture(t);
  const started = Date.now();
  const result = await finished(service, await service.startProcess({
    command: process.execPath,
    args: ['-e', 'require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:["ignore","inherit","inherit"]});process.stdout.write("parent complete\\n");process.exit(0);'],
  }));
  assert.equal(result.status, 'exited');
  assert.equal(result.exit_code, 0);
  assert.equal(result.termination_reason, null);
  assert.match(result.output, /parent complete/);
  assert.ok(Date.now() - started < 3_000);
});

test('a detached descendant holding a pipe cannot indefinitely retain an exited session', { skip: process.platform === 'win32' }, async t => {
  const { service } = await fixture(t);
  const started = Date.now();
  let escapedPid: number | undefined;
  t.after(() => {
    if (escapedPid !== undefined) {
      try { process.kill(escapedPid, 'SIGKILL'); } catch { /* The test-owned child may have already exited. */ }
    }
  });
  const session = await service.startProcess({
    command: process.execPath,
    args: ['-e', 'const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},10000)"],{detached:true,stdio:["ignore","inherit","inherit"]});process.stdout.write(String(c.pid)+"\\n",()=>process.exit(0));'],
  });
  const firstOutput = await service.readProcessOutput({ session_id: session.session_id, wait_ms: 1_000 });
  const pid = Number(firstOutput.output.trim());
  if (Number.isSafeInteger(pid) && pid > 0) escapedPid = pid;
  const result = await finished(service, firstOutput);
  assert.equal(result.status, 'exited');
  assert.equal(result.exit_code, 0);
  assert.equal(result.termination_reason, null);
  assert.ok(Date.now() - started < 3_000);
  assert.ok(escapedPid);
});

test('shutdown is idempotent, bounded, and prevents new execution', async t => {
  const { service } = await fixture(t);
  await service.startProcess({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] });
  await service.startProcess({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] });
  const started = Date.now();
  await Promise.all([service.close(), service.close()]);
  assert.ok(Date.now() - started < 3_000);
  await assert.rejects(service.startProcess({ command: process.execPath }), hasCode('PROCESS_ERROR'));
});
