'use strict';
// node test/run.js unit --grep ffmpeg_run: src/ffmpeg.js run() with real misbehaving children always settles and
// leaves no process behind.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('../../src/ffmpeg');

const CHILD = path.join(__dirname, '..', 'lib', 'process_child.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-run-'));
const pids = new Set();
let n = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function pidOf(file, ms = 10000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) {
    if (fs.existsSync(file)) {
      const pid = Number(fs.readFileSync(file, 'utf8'));
      pids.add(pid);
      return pid;
    }
  }
  throw new Error(`${path.basename(file)} never started`);
}

async function gone(pid, label) {
  for (const t0 = Date.now(); Date.now() - t0 < 3000; await sleep(20)) if (!alive(pid)) return;
  assert.fail(`${label} is still running`);
}

/** Fails (instead of hanging the file) when run() does not settle in time. */
async function settles(ms, label, promise) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: run() did not settle within ${ms} ms`)), ms);
  });
  const t0 = Date.now();
  try {
    const r = await Promise.race([promise, late]);
    return { ...r, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

function child(mode, timeoutMs, signal) {
  const pidFile = path.join(dir, `${mode}-${++n}.pid`);
  return { pidFile, result: run(process.execPath, [CHILD, mode, pidFile], timeoutMs, signal) };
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
    const c = child('ignore-term', 500);
    const r = await settles(8000, 'ignore-term', c.result);
    assert.strictEqual(r.code, null, 'a killed program has no exit code');
    await gone(await pidOf(c.pidFile), 'the child');
  },
  async 'a grandchild holding stdout open does not keep an exited child running'() {
    const c = child('grandchild-exit', 30000);
    const r = await settles(8000, 'grandchild-exit', c.result);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.stdout, 'parent done');
    await pidOf(`${c.pidFile}.grandchild`);
  },
  async 'a timeout kills the whole process tree'() {
    const c = child('grandchild-hang', 1500);
    const r = await settles(8000, 'grandchild-hang', c.result);
    assert.strictEqual(r.code, null);
    await gone(await pidOf(c.pidFile), 'the child');
    await gone(await pidOf(`${c.pidFile}.grandchild`), 'the grandchild');
  },
  async 'an abort mid-run kills the whole process tree'() {
    const abort = new AbortController();
    const c = child('grandchild-hang', 30000, abort.signal);
    await pidOf(`${c.pidFile}.grandchild`);
    abort.abort();
    const r = await settles(8000, 'abort', c.result);
    assert.strictEqual(r.code, -1);
    assert.match(r.stderr, /AbortError/);
    await gone(await pidOf(c.pidFile), 'the child');
    await gone(await pidOf(`${c.pidFile}.grandchild`), 'the grandchild');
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
  for (const file of fs.readdirSync(dir).filter((f) => /\.(pid|grandchild|tmp)$/.test(f))) {
    pids.add(Number(fs.readFileSync(path.join(dir, file), 'utf8')));
  }
  for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
  if (failed.length) {
    console.error(`ffmpeg run: ${failed.length} of ${Object.keys(cases).length} failed`);
    process.exit(1);
  }
  console.log(`ffmpeg run: ${Object.keys(cases).length} checks passed`);
  process.exit(0);
})();
