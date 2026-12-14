import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RemoteError } from '../src/errors.js';
import { WindowsAclClient, WINDOWS_ACL_SCRIPT, type WindowsAclClientOptions } from '../src/windows-acl.js';

// These run the client against a fake checker on every platform; the real PowerShell checker runs in the
// Windows-only private storage tests.
const fake = fileURLToPath(new URL('./helpers/fake-acl-checker.js', import.meta.url));
const clientModule = fileURLToPath(new URL('../src/windows-acl.js', import.meta.url));

/** A spawner whose n-th process uses modes[n] (the last mode repeats), recording every process it starts. */
function checkers(modes: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const started: ChildProcessWithoutNullStreams[] = [];
  const spawnChecker = () => {
    const child = spawn(process.execPath, [fake, modes[Math.min(started.length, modes.length - 1)]!], { env: { ...process.env, ...env } });
    started.push(child);
    return child;
  };
  return { started, spawn: spawnChecker };
}

const exited = (child: ChildProcessWithoutNullStreams) => new Promise<void>(resolve => {
  if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', () => resolve());
});

function client(spawner: WindowsAclClientOptions['spawn'], options: Partial<WindowsAclClientOptions> = {}) {
  return new WindowsAclClient({ spawn: spawner, workerTimeoutMs: 2_000, singleTimeoutMs: 2_000, idleMs: 60_000, ...options });
}

test('one long-lived checker answers every check in order, refusals included', async t => {
  const fakes = checkers(['answer']);
  const acl = client(fakes.spawn, { idleMs: 50 });
  t.after(() => Promise.all(fakes.started.map(child => { child.stdin.end(); return exited(child); })));
  for (let index = 0; index < 10; index++) assert.equal(await acl.check(`C:\\private\\${index}.json`, 'verify'), true);
  // Concurrent callers are serialized onto the same process, each getting its own verdict.
  const verdicts = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    acl.check(index % 3 === 0 ? `C:\\refused\\${index}` : `C:\\private\\${index}`, index % 2 ? 'protect' : 'verify')));
  assert.deepEqual(verdicts, Array.from({ length: 20 }, (_, index) => index % 3 !== 0));
  assert.equal(fakes.started.length, 1, 'thirty checks, one PowerShell start');
  assert.equal(acl.fallback, false, 'a refusal is a verdict, not a checker failure');
});

test('an idle checker is stopped and the next check starts a new one', async () => {
  const fakes = checkers(['answer']);
  const acl = client(fakes.spawn, { idleMs: 30 });
  assert.equal(await acl.check('C:\\private\\a', 'verify'), true);
  await exited(fakes.started[0]!);
  assert.equal(fakes.started[0]!.exitCode, 0, 'it ends its loop when its input closes, without being killed');
  assert.equal(await acl.check('C:\\private\\b', 'verify'), true);
  assert.equal(fakes.started.length, 2);
  await exited(fakes.started[1]!);
});

test('the checker never keeps Node running on its own', async () => {
  // A separate Node process checks once and then has nothing else to do: it must exit at once, idle checker or not.
  const code = `import { WindowsAclClient } from ${JSON.stringify(`file://${clientModule}`)};
import { spawn } from 'node:child_process';
const acl = new WindowsAclClient({ spawn: () => spawn(process.execPath, [${JSON.stringify(fake)}, 'answer']), idleMs: 600000 });
process.stdout.write(String(await acl.check('C:\\\\private\\\\a', 'verify')));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code]);
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  const outcome = await Promise.race([
    new Promise<number | null>(resolve => child.once('exit', resolve)),
    new Promise<'running'>(resolve => setTimeout(() => resolve('running'), 5_000).unref()),
  ]);
  if (outcome === 'running') child.kill();
  assert.equal(outcome, 0, 'the process exited by itself');
  assert.equal(stdout, 'true');
});

for (const mode of ['silent', 'exit', 'garbage', 'wrong-id']) {
  test(`a checker that is ${mode} is replaced by one process per check, which still decides every path`, async t => {
    const fakes = checkers([mode, 'answer']);
    const acl = client(fakes.spawn, { workerTimeoutMs: 200 });
    t.after(() => Promise.all(fakes.started.map(exited)));
    assert.equal(await acl.check('C:\\private\\a', 'verify'), true);
    assert.equal(acl.fallback, true);
    await exited(fakes.started[0]!);
    assert.equal(await acl.check('C:\\refused\\b', 'verify'), false, 'refusals still refuse');
    assert.equal(await acl.check('C:\\private\\c', 'protect'), true);
    // The failed checker is never asked again: one process for it, then one per check.
    assert.equal(fakes.started.length, 4);
  });
}

test('one-process checks fail closed: no answer is a timeout, anything but "ok" refuses', async t => {
  for (const mode of ['exit', 'garbage', 'wrong-id']) {
    const fakes = checkers([mode]);
    const acl = client(fakes.spawn, { workerTimeoutMs: 200 });
    assert.equal(await acl.check('C:\\private\\a', 'verify'), false, mode);
    assert.equal(await acl.check('C:\\private\\b', 'verify'), false, mode);
    await Promise.all(fakes.started.map(exited));
  }
  const silent = checkers(['silent']);
  t.after(() => Promise.all(silent.started.map(exited)));
  const acl = client(silent.spawn, { workerTimeoutMs: 100, singleTimeoutMs: 200 });
  await assert.rejects(acl.check('C:\\private\\a', 'verify'), (error: unknown) => error instanceof RemoteError
    && error.code === 'IO_ERROR' && /did not finish checking private storage permissions within 1 seconds/.test(error.message));
  // A checker that cannot be started at all decides nothing, so the path is refused.
  const missing = client(() => { throw new Error('spawn failed'); }, { workerTimeoutMs: 100 });
  assert.equal(await missing.check('C:\\private\\a', 'verify'), false);
});

test('paths reach the checker exactly, one request per line whatever they contain', async t => {
  const path = 'C:\\Users\\José 日本 🔒\\"quoted" {"id":1} \n 2 ok\\config.json';
  const fakes = checkers(['answer'], { FAKE_ACL_EXPECT: path });
  const acl = client(fakes.spawn);
  t.after(() => Promise.all(fakes.started.map(child => { child.stdin.end(); return exited(child); })));
  assert.equal(await acl.check(path, 'verify'), true);
  assert.equal(await acl.check(`${path}x`, 'verify'), false);
  assert.equal(fakes.started.length, 1, 'an embedded line break did not split the request');
});

test('the PowerShell checker loops over requests and prints only verdict lines', () => {
  // The real script runs in the Windows-only tests; this pins the protocol its Node client depends on.
  assert.match(WINDOWS_ACL_SCRIPT, /while \(\$null -ne \(\$line = \$reader\.ReadLine\(\)\)\)/u);
  assert.match(WINDOWS_ACL_SCRIPT, /\$null = Test-PrivateAcl \$request/u);
  assert.match(WINDOWS_ACL_SCRIPT, /\[Console\]::Out\.Write\("\$id \$verdict" \+ \[char\]10\)/u);
  assert.doesNotMatch(WINDOWS_ACL_SCRIPT, /\bexit\b/u, 'one bad request never ends the loop');
  assert.doesNotMatch(WINDOWS_ACL_SCRIPT, /`/u, 'the script is a String.raw template without backticks');
});
