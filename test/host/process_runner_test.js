'use strict';
// node test/run.js unit --grep process_runner: src/process-runner.js outcomes with real children, and the spawn
// options, stop stages and tree-kill commands it hands to the operating system.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { EventEmitter } = require('events');
const path = require('path');
const { ProcessRunner, PosixTreeKiller, WindowsTreeKiller, treeKillerFor } = require('../../src/process-runner');

const CHILD = path.join(__dirname, '..', 'lib', 'process_child.js');
const node = (mode, timeoutMs = 10000, signal) =>
  ({ command: process.execPath, args: [CHILD, mode], timeoutMs, signal });
const request = (timeoutMs) => ({ command: 'x', args: [], timeoutMs });
const LIMITS = { drainMs: 40, graceMs: 60, settleMs: 100, maxOutputBytes: 1000 };

function fakeChild(pid) {
  const child = Object.assign(new EventEmitter(), { pid, stdout: new EventEmitter(), stderr: new EventEmitter() });
  child.stdout.destroy = () => {};
  child.stderr.destroy = () => {};
  child.unref = () => {};
  child.kills = [];
  child.kill = (signal) => { child.kills.push(signal); return true; };
  child.exits = () => setImmediate(() => child.emit('exit', 0, null));
  child.closes = () => setImmediate(() => child.emit('close', 0, null));
  return child;
}

/** A POSIX killer that records the signals it sends; `onSignal` plays the process tree's reaction. */
function posix(onSignal = () => {}) {
  const signals = [];
  return { signals, killer: new PosixTreeKiller((pid, signal) => { signals.push([pid, signal]); onSignal(signal); }) };
}

/**
 * A Windows killer over a fake taskkill: `/F` succeeds and `onForce` plays the tree's end; without it, it fails.
 * `onGraceful` runs inside the graceful taskkill's spawn, before any timer can: the tree ending during the grace period.
 */
function windows(onForce = () => {}, onGraceful = () => {}) {
  const taskkills = [];
  const killer = new WindowsTreeKiller((command, args, options) => {
    taskkills.push(args);
    const p = new EventEmitter();
    const force = args.includes('/F');
    if (!force) onGraceful();
    setImmediate(() => { if (force) onForce(); p.emit('exit', force ? 0 : 1); });
    return p;
  }, 'C:\\Windows');
  return { taskkills, killer };
}

const runFake = (child, killer, timeoutMs, limits = LIMITS) =>
  new ProcessRunner(() => child, killer, limits).run(request(timeoutMs));

const cases = {
  async 'real children: exit, missing program, timeout, abort, output limit, dispose'() {
    const runner = new ProcessRunner();
    const echo = await runner.run(node('echo'));
    assert.deepStrictEqual(echo, { kind: 'exited', code: 3, signal: null, stdout: 'out ✓', stderr: 'err' });

    const missing = await runner.run({ command: path.join(__dirname, 'no-such-program'), args: [], timeoutMs: 10000 });
    assert.strictEqual(missing.kind, 'spawnFailed');
    assert.match(missing.error.message, /ENOENT/);

    assert.strictEqual((await runner.run(node('ignore-term', 300))).kind, 'timedOut');

    const abort = new AbortController();
    abort.abort();
    const early = await runner.run(node('ignore-term', 10000, abort.signal));
    assert.strictEqual(early.kind, 'aborted', 'an aborted signal starts nothing');

    const capped = new ProcessRunner(undefined, undefined, { ...LIMITS, drainMs: 1000, graceMs: 1000, settleMs: 2000 });
    const flood = await capped.run(node('flood', 10000));
    assert.strictEqual(flood.kind, 'outputLimit');
    assert.strictEqual(flood.stdout, 'x'.repeat(1000), 'output stops at the limit');

    const disposing = new ProcessRunner();
    const pending = disposing.run(node('ignore-term', 30000));
    setTimeout(() => disposing.dispose(), 300);
    assert.strictEqual((await pending).kind, 'aborted', 'dispose stops what is running');
    assert.strictEqual((await disposing.run(node('echo'))).kind, 'aborted', 'a disposed runner starts nothing');
  },

  async 'spawn options: stdin closed, no window, own process group when the killer signals one'() {
    const spawned = [];
    const { killer } = posix();
    const runner = new ProcessRunner((_command, _args, options) => {
      spawned.push(options);
      const child = fakeChild(42);
      child.closes();
      return child;
    }, killer, LIMITS);
    await runner.run(request(10000));
    assert.deepStrictEqual(spawned[0], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: true });
    assert.strictEqual(windows().killer.ownProcessGroup, false,
      'Windows: detached would take the child out of the job that ends it with the extension host');
  },

  async 'POSIX: a timeout asks the group to stop, then kills it after the grace period'() {
    const child = fakeChild(42);
    const { signals, killer } = posix();
    const r = await runFake(child, killer, 10);
    assert.deepStrictEqual(signals, [[-42, 'SIGTERM'], [-42, 'SIGKILL']]);
    assert.strictEqual(r.kind, 'timedOut', 'the settle timer ends the run when close never comes');
  },

  async 'POSIX: a group that stops on SIGTERM is not killed'() {
    const child = fakeChild(42);
    const { signals, killer } = posix(() => { child.exits(); child.closes(); });
    const r = await runFake(child, killer, 10);
    assert.deepStrictEqual(signals, [[-42, 'SIGTERM']]);
    assert.strictEqual(r.kind, 'timedOut');
  },

  async 'Windows: a timeout runs taskkill /T first, then taskkill /T /F'() {
    const child = fakeChild(1234);
    const { taskkills, killer } = windows(() => { child.exits(); child.closes(); });
    const r = await runFake(child, killer, 10);
    assert.deepStrictEqual(taskkills, [['/T', '/PID', '1234'], ['/T', '/F', '/PID', '1234']]);
    assert.deepStrictEqual(child.kills, [], 'a graceful taskkill that fails is not followed by a hard child.kill');
    assert.strictEqual(r.kind, 'timedOut');
  },

  async 'Windows: a child that exits during the grace period is not force-killed by its old PID'() {
    const child = fakeChild(1234);
    // Exits from the graceful taskkill's own spawn: no timer can have run first, however loaded the machine is.
    const { taskkills, killer } = windows(() => {}, () => queueMicrotask(() => child.emit('exit', 1, null)));
    const r = await runFake(child, killer, 10);
    assert.deepStrictEqual(taskkills, [['/T', '/PID', '1234']]);
    assert.strictEqual(r.kind, 'timedOut');
  },

  async 'Windows: a timeout after exit, while a helper holds the pipe, kills nothing'() {
    const child = fakeChild(1234);
    const { taskkills, killer } = windows();
    const run = runFake(child, killer, 20, { ...LIMITS, drainMs: 5000 });
    child.emit('exit', 0, null);
    const r = await run;
    assert.deepStrictEqual(taskkills, [], 'after exit the PID may already belong to another process');
    assert.deepStrictEqual(child.kills, []);
    assert.deepStrictEqual([r.kind, r.code], ['exited', 0]);
  },

  async 'POSIX: a timeout after exit, while a helper holds the pipe, ends the still-reserved group'() {
    const child = fakeChild(42);
    const { signals, killer } = posix();
    const run = runFake(child, killer, 20, { ...LIMITS, drainMs: 5000 });
    child.emit('exit', 0, null);
    const r = await run;
    assert.deepStrictEqual(signals, [[-42, 'SIGTERM'], [-42, 'SIGKILL']]);
    assert.deepStrictEqual([r.kind, r.code], ['exited', 0]);
  },

  async 'after a normal exit, a quiet helper holding the pipe: POSIX ends the group, Windows abandons it'() {
    const posixChild = fakeChild(42);
    posixChild.exits();
    setImmediate(() => posixChild.stdout.emit('data', 'done'));
    const p = posix((signal) => { if (signal === 'SIGTERM') posixChild.closes(); });
    const posixRun = await runFake(posixChild, p.killer, 10000);
    assert.deepStrictEqual(p.signals, [[-42, 'SIGTERM']]);
    assert.deepStrictEqual([posixRun.kind, posixRun.code, posixRun.stdout], ['exited', 0, 'done']);

    const windowsChild = fakeChild(1234);
    windowsChild.exits();
    const w = windows();
    const windowsRun = await runFake(windowsChild, w.killer, 10000);
    assert.deepStrictEqual(w.taskkills, []);
    assert.deepStrictEqual(windowsChild.kills, []);
    assert.deepStrictEqual([windowsRun.kind, windowsRun.code], ['exited', 0]);
  },

  async 'output that keeps arriving after exit is not cut off by the drain'() {
    const child = fakeChild(1234);
    child.exits();
    for (const [ms, text] of [[20, 'a'], [55, 'b'], [90, 'c']]) setTimeout(() => child.stdout.emit('data', text), ms);
    const r = await runFake(child, windows().killer, 10000);
    assert.deepStrictEqual([r.kind, r.stdout], ['exited', 'abc']);
  },

  async 'dispose kills at once, without a grace period'() {
    const child = fakeChild(42);
    const { signals, killer } = posix(() => { child.exits(); child.closes(); });
    const runner = new ProcessRunner(() => child, killer, LIMITS);
    const run = runner.run(request(10000));
    runner.dispose();
    assert.deepStrictEqual(signals, [[-42, 'SIGKILL']], 'the extension host may exit before a timer runs');
    assert.strictEqual((await run).kind, 'aborted');
  },

  async 'POSIX killer: signals the group, falls back to the child when the group is gone or not ours'() {
    const child = fakeChild(42);
    const { signals, killer } = posix();
    killer.terminate(child);
    killer.kill(child);
    assert.deepStrictEqual(signals, [[-42, 'SIGTERM'], [-42, 'SIGKILL']]);
    assert.deepStrictEqual(child.kills, []);
    for (const code of ['ESRCH', 'EPERM']) {
      const lone = fakeChild(43);
      const failing = new PosixTreeKiller(() => { throw Object.assign(new Error(`kill ${code}`), { code }); });
      failing.terminate(lone);
      failing.kill(lone);
      assert.deepStrictEqual(lone.kills, ['SIGTERM', 'SIGKILL'], code);
    }
  },

  async 'Windows killer: a failed taskkill /F falls back to killing the child'() {
    const victim = fakeChild(1234);
    const calls = [];
    let taskkill;
    const killer = new WindowsTreeKiller((command, args, options) => {
      calls.push({ command, args, options });
      taskkill = new EventEmitter();
      setImmediate(() => taskkill.emit('exit', 128));
      return taskkill;
    }, 'C:\\Windows');
    killer.kill(victim);
    assert.deepStrictEqual(calls, [{
      command: 'C:\\Windows\\System32\\taskkill.exe',
      args: ['/T', '/F', '/PID', '1234'],
      options: { stdio: 'ignore', windowsHide: true },
    }]);
    assert.deepStrictEqual(victim.kills, [], 'taskkill runs while the parent still links the tree');
    // Wait for the fake taskkill's exit itself: a 0 ms timer can overtake its setImmediate on a busy machine.
    await new Promise((resolve) => taskkill.once('exit', resolve));
    assert.deepStrictEqual(victim.kills, ['SIGKILL']);
    assert.ok(treeKillerFor('win32', () => fakeChild(1), {}) instanceof WindowsTreeKiller);
    assert.ok(treeKillerFor('linux', () => fakeChild(1)) instanceof PosixTreeKiller);
  },
};

(async () => {
  const failed = [];
  for (const [name, fn] of Object.entries(cases)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed.push(name);
      console.log(`FAIL ${name}: ${e.stack}`);
    }
  }
  if (failed.length) {
    console.error(`process runner: ${failed.length} of ${Object.keys(cases).length} failed`);
    process.exit(1);
  }
  finish(`process runner: ${Object.keys(cases).length} checks passed`);
})();
