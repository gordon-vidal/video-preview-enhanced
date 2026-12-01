'use strict';
// node test/run.js unit --grep process_runner: src/process-runner.js outcomes with real children, and the spawn
// options and tree-kill commands it hands to the operating system.
const assert = require('assert');
const { EventEmitter } = require('events');
const path = require('path');
const { ProcessRunner, PosixTreeKiller, WindowsTreeKiller, treeKillerFor } = require('../../src/process-runner');

const CHILD = path.join(__dirname, '..', 'lib', 'process_child.js');
const node = (mode, timeoutMs = 10000, signal) =>
  ({ command: process.execPath, args: [CHILD, mode], timeoutMs, signal });

function fakeChild(pid) {
  const child = Object.assign(new EventEmitter(), { pid, stdout: new EventEmitter(), stderr: new EventEmitter() });
  child.kills = [];
  child.kill = (signal) => {
    child.kills.push(signal);
    setImmediate(() => child.emit('close', null, 'SIGKILL'));
    return true;
  };
  return child;
}

(async () => {
  const runner = new ProcessRunner();

  const echo = await runner.run(node('echo'));
  assert.deepStrictEqual(echo, { kind: 'exited', code: 3, signal: null, stdout: 'out ✓', stderr: 'err' });

  const missing = await runner.run({ command: path.join(__dirname, 'no-such-program'), args: [], timeoutMs: 10000 });
  assert.strictEqual(missing.kind, 'spawnFailed');
  assert.match(missing.error.message, /ENOENT/);

  const late = await runner.run(node('ignore-term', 300));
  assert.strictEqual(late.kind, 'timedOut');

  const abort = new AbortController();
  abort.abort();
  const early = await runner.run(node('ignore-term', 10000, abort.signal));
  assert.strictEqual(early.kind, 'aborted', 'an aborted signal starts nothing');

  const capped = new ProcessRunner(undefined, undefined, { drainMs: 1000, settleMs: 2000, maxOutputBytes: 1000 });
  const flood = await capped.run(node('flood', 10000));
  assert.strictEqual(flood.kind, 'outputLimit');
  assert.strictEqual(flood.stdout, 'x'.repeat(1000), 'output stops at the limit');

  const disposing = new ProcessRunner();
  const pending = disposing.run(node('ignore-term', 30000));
  setTimeout(() => disposing.dispose(), 300);
  assert.strictEqual((await pending).kind, 'aborted', 'dispose stops what is running');
  assert.strictEqual((await disposing.run(node('echo'))).kind, 'aborted', 'a disposed runner starts nothing');

  const spawned = [];
  const killer = { ownProcessGroup: true, kill: (child) => child.kill('SIGKILL') };
  const recording = new ProcessRunner((_command, _args, options) => {
    spawned.push(options);
    return fakeChild(42);
  }, killer);
  assert.strictEqual((await recording.run({ command: 'x', args: [], timeoutMs: 50 })).kind, 'timedOut');
  assert.deepStrictEqual(spawned[0], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true },
    'stdin is closed, no console window, and its own process group when the killer needs one');

  const taskkills = [];
  const victim = fakeChild(1234);
  const windows = new WindowsTreeKiller((command, args, options) => {
    taskkills.push({ command, args, options });
    const p = new EventEmitter();
    setImmediate(() => p.emit('exit', 128));
    return p;
  }, 'C:\\Windows');
  assert.strictEqual(windows.ownProcessGroup, false,
    'Windows: detached would take the child out of the job that ends it with the extension host');
  windows.kill(victim);
  assert.deepStrictEqual(taskkills, [{
    command: 'C:\\Windows\\System32\\taskkill.exe',
    args: ['/T', '/F', '/PID', '1234'],
    options: { stdio: 'ignore', windowsHide: true },
  }]);
  assert.deepStrictEqual(victim.kills, [], 'taskkill runs while the parent still links the tree');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepStrictEqual(victim.kills, ['SIGKILL'], 'a failed taskkill falls back to killing the child');

  assert.ok(treeKillerFor('win32', () => fakeChild(1), {}) instanceof WindowsTreeKiller);
  assert.ok(treeKillerFor('linux', () => fakeChild(1)) instanceof PosixTreeKiller);
  console.log('process runner: ok');
})().catch((e) => { console.error(e); process.exit(1); });
