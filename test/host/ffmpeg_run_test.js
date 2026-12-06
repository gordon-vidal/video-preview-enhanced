'use strict';
// node test/run.js unit --grep ffmpeg_run: src/ffmpeg.js run() with real misbehaving children always settles and
// leaves no process behind.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('../../src/ffmpeg');
const { load } = require('./mock_vscode');

const CHILD = path.join(__dirname, '..', 'lib', 'process_child.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-run-'));
const POSIX = process.platform !== 'win32';
let n = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

/** Resolves with the time the child (and, for grandchild modes, its grandchild) was ready. */
async function readyAt(file, ms = 10000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) {
    const text = read(file);
    if (text) return Number(text.split(' ')[1]);
  }
  throw new Error(`${path.basename(file)} never got ready`);
}

/** Its heartbeat file changes while the process lives; under load a live process may miss a beat or two. */
async function beating(pidFile) {
  const before = read(`${pidFile}.beat`);
  await sleep(1500);
  return read(`${pidFile}.beat`) !== before;
}

async function gone(pidFile, label) {
  for (const t0 = Date.now(); Date.now() - t0 < 10000;) if (!(await beating(pidFile))) return;
  assert.fail(`${label} is still running`);
}

/** Fails (instead of hanging the file) when run() does not settle in time. */
async function settles(ms, label, promise) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: run() did not settle within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

function child(mode, timeoutMs, signal) {
  const pidFile = path.join(dir, `${mode}-${++n}.pid`);
  return { pidFile, grandchild: `${pidFile}.grandchild`, result: run(process.execPath, [CHILD, mode, pidFile], timeoutMs, signal) };
}

/** A timeout only proves something when it fired after the child was ready: retry slow starts with more time. */
async function timedOut(mode) {
  for (const timeoutMs of [1000, 3000, 9000]) {
    const t0 = Date.now();
    const c = child(mode, timeoutMs);
    const r = await settles(timeoutMs + 10000, mode, c.result);
    assert.strictEqual(r.code, null, 'a killed program has no exit code');
    const at = Number(read(c.pidFile)?.split(' ')[1]);
    if (at < t0 + timeoutMs) return c;
  }
  throw new Error(`${mode} never got ready before its timeout`);
}

const cases = {
  async 'exit code and output'() {
    const r = await settles(10000, 'echo', child('echo', 10000).result);
    assert.deepStrictEqual([r.code, r.stdout, r.stderr], [3, 'out ✓', 'err']);
  },
  async 'a missing program fails to start'() {
    const r = await settles(10000, 'missing', run(path.join(dir, 'no-such-program'), [], 10000));
    assert.strictEqual(r.code, -1);
    assert.match(r.stderr, /ENOENT/);
  },
  async 'stdin is closed, so a child that reads it does not wait'() {
    const r = await settles(8000, 'stdin', child('stdin', 30000).result);
    assert.strictEqual(r.code, 0, 'the child saw the end of its input and exited by itself');
  },
  async 'a timed-out child that ignores SIGTERM is killed'() {
    const c = await timedOut('ignore-term');
    await gone(c.pidFile, 'the child');
  },
  async 'a timeout kills the whole process tree'() {
    const c = await timedOut('grandchild-hang');
    await Promise.all([gone(c.pidFile, 'the child'), gone(c.grandchild, 'the grandchild')]);
  },
  async 'a grandchild holding stdout after a normal exit: ended on POSIX, left alone on Windows'() {
    const c = child('grandchild-exit', 30000);
    const r = await settles(10000, 'grandchild-exit', c.result);
    assert.deepStrictEqual([r.code, r.stdout], [0, 'parent done']);
    await readyAt(c.grandchild);
    if (POSIX) await gone(c.grandchild, 'the grandchild (its process group is still reserved)');
    else assert.ok(await beating(c.grandchild), 'Windows: its PID may be reused once the parent is gone');
  },
  async 'an abort mid-run kills the whole process tree'() {
    const abort = new AbortController();
    const c = child('grandchild-hang', 60000, abort.signal);
    await readyAt(c.pidFile);
    abort.abort();
    const r = await settles(10000, 'abort', c.result);
    assert.strictEqual(r.code, -1);
    assert.match(r.stderr, /AbortError/);
    await Promise.all([gone(c.pidFile, 'the child'), gone(c.grandchild, 'the grandchild')]);
  },
  async 'deactivating the extension kills the whole process tree'() {
    const extension = load();
    const c = child('grandchild-hang', 60000);
    await readyAt(c.pidFile);
    extension.dispose();
    const r = await settles(10000, 'dispose', c.result);
    assert.strictEqual(r.code, -1);
    await Promise.all([gone(c.pidFile, 'the child'), gone(c.grandchild, 'the grandchild')]);
    assert.strictEqual((await settles(1000, 'disposed', child('echo', 10000).result)).code, -1, 'nothing new starts');
    const again = load();
    try {
      const r2 = await settles(10000, 'reactivated', child('echo', 10000).result);
      assert.strictEqual(r2.code, 3, 'an extension host can activate the extension again');
    } finally {
      again.dispose();
    }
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
      console.log(`FAIL ${name}: ${e.message}`);
    }
  }
  const beats = fs.readdirSync(dir).filter((f) => f.endsWith('.beat')).map((f) => path.join(dir, f.slice(0, -5)));
  await Promise.all(beats.map(async (pidFile) => {
    if (await beating(pidFile)) try { process.kill(Number(read(`${pidFile}.beat`).split(' ')[0]), 'SIGKILL'); } catch {}
  }));
  fs.rmSync(dir, { recursive: true, force: true });
  if (failed.length) {
    console.error(`ffmpeg run: ${failed.length} of ${Object.keys(cases).length} failed`);
    process.exit(1);
  }
  finish(`ffmpeg run: ${Object.keys(cases).length} checks passed`);
  process.exit(0);
})();
