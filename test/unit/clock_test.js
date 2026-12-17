'use strict';
// media/playback/clock.ts through the bundle the page and the engine load.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { clock: C } = require('../../media/dist/playback-core');

{
  // Clock injection: the system clock reads its host on every call; without animation frames it falls back to timers.
  const calls = [];
  let t = 5;
  const host = {
    performance: { now: () => t },
    setTimeout: (fn, ms) => { calls.push(['set', ms]); return 7; },
    clearTimeout: (id) => calls.push(['clear', id]),
  };
  const clock = C.createSystemClock(host);
  assert.equal(clock.now(), 5);
  t = 9;
  assert.equal(clock.now(), 9, 'read on every call');
  assert.equal(clock.setTimer(() => {}, 40), 7);
  clock.clearTimer(7);
  clock.clearTimer(null);
  assert.equal(clock.requestFrame(() => {}), 7);
  clock.cancelFrame(7);
  assert.deepEqual(calls, [['set', 40], ['clear', 7], ['set', 1000 / 60], ['clear', 7]]);
  host.requestAnimationFrame = (fn) => { fn(123); return 3; };
  host.cancelAnimationFrame = (id) => calls.push(['cancelFrame', id]);
  let seen = null;
  assert.equal(clock.requestFrame((now) => { seen = now; }), 3);
  clock.cancelFrame(3);
  assert.equal(seen, 123);
  assert.deepEqual(calls.at(-1), ['cancelFrame', 3]);
  // Defaults to the global clock.
  assert.ok(Math.abs(C.createSystemClock().now() - performance.now()) < 50);
}

finish('system clock: read on every call, timers without animation frames, the global default');
