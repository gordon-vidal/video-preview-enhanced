'use strict';
// media/playback/seek-landing.ts (where a seek's pictures land) and clock.ts through the bundle the page and engine load.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { seekLanding: SP, clock: C } = require('../../media/dist/playback-core');

{
  // Landing: stale pictures are dropped by gen; a paused seek waits for its slot, then shows it.
  const timing = { startT: 0, fps: 25, frames: 250 };
  const ctx = { target: SP.seekStart(1.02, { picture: true }).seekTarget, gen: 3, playing: false, timing, holding: false };
  assert.deepEqual(SP.landingDecision(ctx, { t: 1.0, gen: 2 }), { kind: 'drop' }, 'an older generation is stale');
  assert.deepEqual(SP.landingDecision(ctx, { t: 0.96, gen: 3 }), { kind: 'wait' });
  assert.deepEqual(SP.landingDecision({ ...ctx, holding: true }, { t: 1.0 }), { kind: 'show', picture: 'this' });
  // A gap: the next picture after the target is past its slot. Paused, the earlier held one shows ...
  assert.deepEqual(SP.landingDecision({ ...ctx, holding: true }, { t: 1.2 }), { kind: 'show', picture: 'held' });
  // ... but a step forward counts pictures by time from the one it steps from, and the clock moves to its landing.
  const after = { ...ctx, holding: true, after: { t: 1.0, left: 2 } };
  assert.deepEqual(SP.landingDecision(after, { t: 1.0 }), { kind: 'wait' }, 'the picture it steps from');
  assert.deepEqual(SP.landingDecision(after, { t: 1.01 }), { kind: 'wait', past: true }, 'one past, in the same slot');
  assert.deepEqual(SP.landingDecision({ ...after, after: { t: 1.0, left: 1 } }, { t: 1.2 }),
    { kind: 'show', picture: 'this', clockTo: 1.2 });
  // Nothing held (the target is the first picture after a gap): this one, and the clock follows it.
  assert.deepEqual(SP.landingDecision(ctx, { t: 1.2 }), { kind: 'show', picture: 'this', clockTo: 1.2 });
  // Playing: the period rule, no clock move.
  assert.deepEqual(SP.landingDecision({ ...ctx, playing: true }, { t: 1.03 }), { kind: 'show', picture: 'this' });
  assert.deepEqual(SP.landingDecision({ ...ctx, playing: true }, { t: 0.98 }), { kind: 'wait' });
}

{
  // VFR step back by pictures: every picture strictly before the frame stepped from waits, then the run lands.
  const timing = { startT: 0, fps: 60 };
  const ctx = { target: 1.9, gen: 1, playing: false, timing, holding: true, before: 2.0, backCount: 2 };
  assert.deepEqual(SP.landingDecision(ctx, { t: 1.95 }), { kind: 'wait', back: true });
  assert.deepEqual(SP.landingDecision(ctx, { t: 2.0 - 5e-5 }), { kind: 'show', picture: 'back' }, 'ms rounding counts as the frame');
  assert.deepEqual(SP.landingDecision(ctx, { t: 2.0 }), { kind: 'show', picture: 'back' });
}

{
  assert.deepEqual(SP.seekStart(2, { picture: true }),
    { seekTarget: 2, seekAfter: null, seekBefore: null, shownStale: true, pauseT: 2, runFromT: 2 });
  assert.equal(SP.seekStart(2, { picture: false }).seekTarget, null, 'no picture: nothing would clear a target');
}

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

finish('seek landing: stale gen, gaps, steps by pictures, VFR back runs, seek start, clock');
