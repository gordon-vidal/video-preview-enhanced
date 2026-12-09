'use strict';
// node test/run.js unit --grep remember_pos: resume positions are stored on pause, seek and close, not on every
// once-a-second report (review 1 #18); writes are batched and flushed on deactivate. Timers and Date.now run on a
// virtual clock (the host clock reads the globals on every call), so the write delay is advanced, not slept.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { load } = require('./mock_vscode');
const { POSITION_WRITE_MS } = require('../../src/activation/position-store');
const { createVirtualClock } = require('../lib/virtual-clock');

(async () => {
  const file = path.join(os.tmpdir(), `vpe_pos_${process.pid}.mkv`);
  fs.writeFileSync(file, Buffer.alloc(1000));
  const real = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout, now: Date.now, stat: fs.promises.stat };
  const clock = createVirtualClock(Date.now());
  // Saves stat the file first: the write timer is set only once those stats are done.
  let statting = 0;
  fs.promises.stat = (...a) => { statting++; return real.stat.apply(fs.promises, a).finally(() => { statting--; }); };
  // The position store's write timers, so a wait ends when the write is due, however slowly the save got there.
  const writeTimers = new Set();
  const setTimer = (fn, ms) => {
    if (ms !== POSITION_WRITE_MS || !/position-store/.test(new Error().stack)) return clock.setTimeout(fn, ms);
    const id = clock.setTimeout(() => { writeTimers.delete(id); fn(); }, ms);
    writeTimers.add(id);
    return id;
  };
  const clearTimer = (id) => { writeTimers.delete(id); clock.clearTimeout(id); };
  Object.assign(global, { setTimeout: setTimer, clearTimeout: clearTimer });
  Date.now = clock.now;
  try {
    const h = load();
    const s = h.open(file);
    const KEY = 'videoPreviewEnhanced.positions';
    // Only position writes: activation stores other state (tools, GPUs) at its own pace.
    let positionWrites = 0;
    const update = h.context.globalState.update;
    h.context.globalState.update = (k, v) => { if (k === KEY) positionWrites++; return update(k, v); };
    const writes = () => positionWrites;
    const stored = () => (h.context.globalState.get(KEY) || {})[file];
    const pos = (t) => s.send({ type: 'pos', t, d: 600 });
    const tick = () => new Promise((r) => setImmediate(r));
    const until = async (what, pred) => {
      for (const t0 = performance.now(); !pred();) {
        if (performance.now() - t0 > 10000) throw new Error(`timeout: ${what}`);
        await tick();
      }
    };
    const statsDone = async () => {
      await until('a file stat', () => !statting);
      for (let i = 0; i < 5; i++) await tick();
    };
    const quiet = async () => { await statsDone(); clock.advance(POSITION_WRITE_MS + 200); };
    const written = async (n) => {
      await until(`the timer of position write ${n}`, () => writeTimers.size || writes() >= n);
      clock.advance(POSITION_WRITE_MS);
      assert.strictEqual(writes(), n, `position write ${n} after ${POSITION_WRITE_MS} ms`);
    };
    await pos(0);
    await written(1);
    const w0 = writes();
    for (let t = 1; t <= 20; t++) await pos(t); // playing: 20 reports
    await quiet();
    assert.strictEqual(writes(), w0, 'no writes while playing (< 30 s)');
    await pos(20); // paused
    await written(w0 + 1);
    assert.strictEqual(stored().t, 20, 'written on pause');
    for (let k = 0; k < 10; k++) await pos(20);
    await quiet();
    assert.strictEqual(writes(), w0 + 1, 'not rewritten while paused');
    await pos(300); // seek while paused
    await written(w0 + 2);
    assert.strictEqual(stored().t, 300, 'written on seek');
    await pos(301); await pos(302);
    await statsDone();
    const w1 = writes();
    s.panel.dispose();
    await h.ext.deactivate(); // the batched write is flushed, not left on a timer
    assert.strictEqual(writes(), w1 + 1, 'written on close');
    assert.strictEqual(stored().t, 302);
  } finally {
    Object.assign(global, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
    Date.now = real.now;
    fs.promises.stat = real.stat;
    fs.unlinkSync(file);
  }
  finish('remember pos: ok');
})().catch((e) => { console.error(e); process.exit(1); });
