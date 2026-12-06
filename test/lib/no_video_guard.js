'use strict';
const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DECODERS = /[\\/]media[\\/](engine|decoder-[\w-]+|frame-player|pool|thumbs|thumbs-worker|xray-worker)\.js$|[\\/]media[\\/]libav-vpe[\\/]/;

/**
 * For millisecond UI tests over the fake engine and host: instead of a wall-clock budget (a busy CI runner missed
 * one), check what the budget stood for. Install before the code under test runs; then assertNoVideo() fails when a
 * real timer callback ran (the fakes answer at once and the test waits with setImmediate ticks) or a decoder module
 * was loaded. The backstop only catches a hang the runner's own timeout would otherwise report later.
 */
function guardNoVideo() {
  const t0 = Date.now();
  let fired = 0;
  for (const name of ['setTimeout', 'setInterval']) {
    const real = global[name];
    global[name] = function countedTimer(fn, ...rest) {
      return real.call(this, typeof fn === 'function' ? (...a) => { fired++; return fn(...a); } : fn, ...rest);
    };
  }
  return {
    /** @param {string} what @param {{ backstopMs?: number }} [o] @returns {number} the elapsed ms */
    assertNoVideo(what, { backstopMs = 60000 } = {}) {
      const ms = Date.now() - t0;
      assert.strictEqual(fired, 0, `${what}: no timer ran (the fakes answer at once; waits are setImmediate ticks)`);
      const loaded = Object.keys(require.cache).filter((k) => DECODERS.test(k)).map((k) => path.relative(ROOT, k));
      assert.deepStrictEqual(loaded, [], `${what}: no decoder module loaded`);
      assert.ok(ms < backstopMs, `${what}: backstop, ${ms} ms (limit ${backstopMs} ms)`);
      return ms;
    },
  };
}

module.exports = { guardNoVideo };
