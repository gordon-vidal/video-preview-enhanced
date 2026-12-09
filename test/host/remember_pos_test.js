'use strict';
// node test/host/remember_pos_test.js: resume positions are stored on pause, seek and
// close, not on every once-a-second report (review 1 #18); writes are batched and flushed on deactivate.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { load } = require('./mock_vscode');
const { POSITION_WRITE_MS } = require('../../src/activation/position-store');

(async () => {
  const file = path.join(os.tmpdir(), `vpe_pos_${process.pid}.mkv`);
  fs.writeFileSync(file, Buffer.alloc(1000));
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
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const quiet = () => sleep(POSITION_WRITE_MS + 200);
    const written = async (n) => {
      for (const t0 = Date.now(); writes() < n;) {
        if (Date.now() - t0 > 10000) throw new Error(`position write ${n} never came (${writes()} so far)`);
        await sleep(10);
      }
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
    const w1 = writes();
    s.panel.dispose();
    await h.ext.deactivate(); // the batched write is flushed, not left on a timer
    assert.strictEqual(writes(), w1 + 1, 'written on close');
    assert.strictEqual(stored().t, 302);
    finish('remember pos: ok');
  } finally {
    fs.unlinkSync(file);
  }
})().catch((e) => { console.error(e); process.exit(1); });
