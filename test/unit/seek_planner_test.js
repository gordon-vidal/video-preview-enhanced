'use strict';
// media/playback/seek-planner.ts and clock.ts through the bundle the page and the engine load.
const assert = require('node:assert/strict');
const { seekPlanner: SP, clock: C } = require('../../media/dist/playback-core');

function fakeClock() {
  let now = 0;
  const timers = new Map();
  let id = 0;
  return {
    now: () => now,
    setTimer: (fn, ms) => { timers.set(++id, { at: now + ms, fn }); return id; },
    clearTimer: (t) => timers.delete(t),
    requestFrame: (fn) => { timers.set(++id, { at: now + 16, fn: () => fn(now) }); return id; },
    cancelFrame: (t) => timers.delete(t),
    advance(ms) { now += ms; },
  };
}
const paused = (pending) => ({ pending, playing: false });

{
  // One slot: a paused decoder still decoding takes only the newest target, sent once the first lands.
  const clock = fakeClock();
  const landed = [];
  const p = SP.createSeekPlanner({ clock, onLanded: (e) => landed.push(e) });
  assert.deepEqual(p.seek(10, paused(false), { land: 1 }), { target: 10, land: 1, reason: 'user', gen: 1 });
  assert.equal(p.seek(11, paused(true), { land: 1 }), null, 'held while the first decodes');
  assert.equal(p.seek(14, paused(true), { land: -1 }), null);
  assert.deepEqual(p.held(), { target: 14, land: -1 }, 'latest target wins');
  assert.deepEqual(p.state(), { target: 14, inFlight: true, held: 14, landedGen: 0, gen: 1 });
  assert.equal(p.poll(paused(true)), null, 'still decoding: nothing sent');
  const s = p.poll(paused(false));
  assert.deepEqual(s, { target: 14, land: -1, reason: 'user', gen: 2 }, 'held target sent once the seek lands');
  assert.deepEqual(landed, [{ gen: 1, target: 10, noop: false }]);
  assert.equal(p.held(), null);
  p.poll(paused(false));
  assert.deepEqual(landed.map((e) => e.gen), [1, 2]);
  assert.equal(p.poll(paused(false)), null, 'nothing more to send');
}

{
  // Decoded is not presented: `landed` waits for the picture on screen; a held target sent in between supersedes it.
  const landed = [];
  const p = SP.createSeekPlanner({ clock: fakeClock(), onLanded: (e) => landed.push(e) });
  const decoded = { pending: false, playing: false, presented: false };
  const drawn = { pending: false, playing: false, presented: true };
  p.seek(10, paused(false));
  assert.equal(p.poll(decoded), null);
  assert.deepEqual(landed, [], 'decoded but not drawn: not landed');
  assert.equal(p.outstanding(decoded), 10, 'the target stays the one the user waits for');
  assert.equal(p.outstanding(drawn), null);
  assert.ok(p.state().inFlight);
  p.poll(drawn);
  assert.deepEqual(landed, [{ gen: 1, target: 10, noop: false }], 'lands once presented');
  // Supersession: a held target sent after decode, before draw; the first seek never lands.
  p.seek(20, paused(false));
  p.seek(30, paused(true));
  assert.equal(p.outstanding(decoded), 30, 'a held target is outstanding');
  assert.equal(p.poll(decoded).target, 30, 'decoded is enough to send the held target');
  p.poll(drawn);
  assert.deepEqual(landed.map((e) => e.target), [10, 30], 'the superseded seek (20) never lands');
  assert.equal(p.outstanding(drawn), null);
}

{
  // A playing decoder (or one that cannot say) takes every seek at once; `now` skips the hold.
  const p = SP.createSeekPlanner({ clock: fakeClock() });
  assert.ok(p.seek(5, { pending: true, playing: true }));
  assert.ok(p.seek(6, { pending: true, playing: null }));
  assert.ok(p.seek(7, paused(true), { now: true }));
  assert.equal(p.held(), null);
}

{
  // Rapid notches while a seek is in flight count from the newest target, not the shown frame (mpv-style).
  const p = SP.createSeekPlanner({ clock: fakeClock() });
  assert.equal(p.step(-1, 60, paused(false)).target, 59);
  for (let i = 0; i < 9; i++) p.step(-1, 60, paused(true));
  assert.deepEqual(p.held(), { target: 50, land: -1 }, 'ten notches back: ten frames');
  p.step(2, 60, paused(true));
  assert.equal(p.held().target, 52, 'reversing uses the net step count');
  assert.equal(p.poll(paused(false)).target, 52);
  assert.equal(p.step(-1, 52, paused(false), { max: 299 }).target, 51, 'a new burst starts at the shown frame');
  // Bounds: no seek past either end.
  const q = SP.createSeekPlanner({ clock: fakeClock() });
  assert.equal(q.step(-1, 0, paused(false)), null);
  assert.equal(q.step(1, 299, paused(false), { max: 299 }), null);
  assert.equal(q.step(8, 298, paused(false), { max: 299 }).target, 299);
}

{
  // Returning to the in-flight target needs no follow-up.
  const p = SP.createSeekPlanner({ clock: fakeClock() });
  p.step(1, 60, paused(false));
  p.step(3, 60, paused(true));
  p.step(-3, 60, paused(true));
  assert.deepEqual(p.held(), { target: 61, land: -1 });
  const s = p.poll(paused(false));
  assert.equal(s.target, 61, 'the held equal target is still sent once (the decoder decides it is shown)');
}

{
  // A seek that never lands: the held target takes over after HOLD_MAX_MS.
  const clock = fakeClock();
  const p = SP.createSeekPlanner({ clock });
  p.seek(10, paused(false));
  p.seek(20, paused(true));
  clock.advance(SP.HOLD_MAX_MS - 1);
  p.seek(21, paused(true));
  assert.equal(p.poll(paused(true)), null, 'the hold keeps the first held time');
  clock.advance(2);
  assert.equal(p.poll(paused(true)).target, 21, 'taken over after HOLD_MAX_MS');
  const q = SP.createSeekPlanner({ clock, holdMaxMs: 100 });
  q.seek(1, paused(false));
  q.seek(2, paused(true));
  clock.advance(101);
  assert.equal(q.poll(paused(true)).target, 2, 'holdMaxMs is configurable');
}

{
  // Play during a pending seek starts from the newest target, as a plain seek (land 0).
  const p = SP.createSeekPlanner({ clock: fakeClock() });
  p.seek(10, paused(false), { land: 1 });
  assert.equal(p.play(), null, 'nothing held: the in-flight seek plays on');
  p.seek(12, paused(true), { land: 1 });
  assert.deepEqual(p.play(), { target: 12, land: 0, reason: 'user', gen: 2 });
  assert.equal(p.held(), null);
  assert.equal(p.poll({ pending: true, playing: true }), null);
  // A playing decoder sends any held target on the next poll.
  const q = SP.createSeekPlanner({ clock: fakeClock() });
  q.seek(1, paused(false));
  q.seek(2, paused(true));
  assert.equal(q.poll({ pending: true, playing: true }).target, 2);
}

{
  // A no-op seek (the target already shown and settled) still lands.
  const landed = [];
  const p = SP.createSeekPlanner({ clock: fakeClock(), onLanded: (e) => landed.push(e) });
  assert.equal(p.seek(30, { pending: false, playing: false, shown: 30 }, { skipShown: true, reason: 'goto' }), null);
  assert.deepEqual(landed, [{ gen: 1, target: 30, noop: true }]);
  assert.equal(p.state().landedGen, 1);
  assert.ok(p.seek(30, { pending: false, playing: false, shown: 29 }, { skipShown: true }), 'another frame shown: seeks');
  // A seek the decoder serves from memory (never pending) lands on the next poll.
  p.poll(paused(false));
  assert.deepEqual(landed[1], { gen: 2, target: 30, noop: false });
  p.clear();
  assert.deepEqual(p.state(), { target: null, inFlight: false, held: null, landedGen: 2, gen: 2 });
}

{
  // Landing: stale pictures are dropped by gen; a paused seek waits for its slot, then shows it.
  const timing = { startT: 0, fps: 25, frames: 250 };
  const ctx = { target: SP.seekStart(1.02, { picture: true }).seekTarget, gen: 3, playing: false, timing, holding: false };
  assert.deepEqual(SP.landingDecision(ctx, { t: 1.0, gen: 2 }), { kind: 'drop' }, 'an older generation is stale');
  assert.equal(SP.onPicture(ctx, { t: 0.96, gen: 3 }), 'wait');
  assert.deepEqual(SP.landingDecision({ ...ctx, holding: true }, { t: 1.0 }), { kind: 'show', picture: 'this' });
  // A gap: the next picture after the target is past its slot. Paused, the earlier held one shows ...
  assert.deepEqual(SP.landingDecision({ ...ctx, holding: true }, { t: 1.2 }), { kind: 'show', picture: 'held' });
  // ... but a paused step forward goes on to the next actual picture and the clock moves there.
  assert.deepEqual(SP.landingDecision({ ...ctx, holding: true, land: 1 }, { t: 1.2 }),
    { kind: 'show', picture: 'this', clockTo: 1.2 });
  // Nothing held (the target is the first picture after a gap): this one, and the clock follows it.
  assert.deepEqual(SP.landingDecision(ctx, { t: 1.2 }), { kind: 'show', picture: 'this', clockTo: 1.2 });
  // Playing: the period rule, no clock move.
  assert.deepEqual(SP.landingDecision({ ...ctx, playing: true }, { t: 1.03 }), { kind: 'show', picture: 'this' });
  assert.equal(SP.onPicture({ ...ctx, playing: true }, { t: 0.98 }), 'wait');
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
    { seekTarget: 2, seekLand: 0, seekBefore: null, shownStale: true, pauseT: 2, runFromT: 2 });
  assert.equal(SP.seekStart(2, { picture: false }).seekTarget, null, 'no picture: nothing would clear a target');
}

{
  // Open intents: resume position and frame link.
  const clip = { fps: 30, frames: 300, duration: 10 };
  assert.equal(SP.resumeFrame(4.5, clip), 135);
  assert.equal(SP.resumeFrame(0.5, clip), null, 'near the start: no resume');
  assert.equal(SP.resumeFrame(9.2, clip), null, 'near the end: no resume');
  assert.equal(SP.resumeFrame(null, clip), null);
  assert.equal(SP.resumeFrame(4, { fps: 30, frames: 300 }), 120, 'duration from the frame count');
  assert.equal(SP.gotoFrame({ frame: 46 }, clip), 45, 'link frames count from 1');
  assert.equal(SP.gotoFrame({ frame: 9999 }, clip), 299);
  assert.equal(SP.gotoFrame({ t: 1.5 }, clip), 45);
  assert.equal(SP.gotoFrame({}, clip), null);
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
  // The planner takes any Clock: its hold time is the injected clock's.
  const fake = fakeClock();
  const p = SP.createSeekPlanner({ clock: fake });
  p.seek(1, paused(false));
  p.seek(2, paused(true));
  fake.advance(SP.HOLD_MAX_MS + 1);
  assert.equal(p.poll(paused(true)).target, 2);
  // Defaults to the global clock.
  assert.ok(Math.abs(C.createSystemClock().now() - performance.now()) < 50);
}

console.log('seek planner: one slot, notches, held takeover, play during a seek, no-op landing, stale gen, gaps, VFR, intents, clock');
