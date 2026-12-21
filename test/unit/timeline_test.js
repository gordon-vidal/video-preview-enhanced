'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { timeline } = require('../../media/dist/playback-core');

const timing = (fps, startT = 0, frames = null) => ({ fps, startT, frames });
const pres = { lead: 0.25, followerNudge: 0.25 };
const ntsc = 30000 / 1001;

for (const [label, t, spec, numbered, plain, shown, follower] of [
  ['CFR midpoint', 0.02, timing(25), 0, 0, 0, 1],
  ['CFR presentation lead', 0.03, timing(25), 0, 0, 1, 1],
  ['NTSC', 1001 / 30000, timing(ntsc), 1, 1, 1, 1],
  ['rounded MKV', 0.033, timing(ntsc), 1, 0, 1, 1],
  ['rounded MKV with start offset', 3600.033, timing(ntsc, 3600), 1, 0, 1, 1],
  ['nominal number after a PTS gap', 0.2, timing(25), 5, 5, 5, 5],
]) {
  assert.equal(timeline.frameAt(t, spec), numbered, label);
  assert.equal(timeline.frameAt(t, spec, { rounding: 'plain' }), plain, label);
  assert.equal(timeline.shownFrameAt(t, spec, pres), shown, label);
  assert.equal(timeline.shownFrameAt(t, spec, pres, { follower: true }), follower, label);
}
assert.equal(timeline.frameAt(8, timing(25, 0, 10)), 9);
assert.equal(timeline.frameAt(0.0008, timing(1000)), 0, 'the slack is capped at an eighth of a frame');
const custom = { lead: 0.1, followerNudge: 0.2 };
assert.equal(timeline.shownFrameAt(0.03, timing(25), custom), 0);
assert.equal(timeline.shownFrameAt(0.03, timing(25), custom, { follower: true }), 1);
for (const fps of [24, 25, ntsc, 60, 120]) {
  const spec = timing(fps, 3600);
  for (let i = 0; i < 600; i++) assert.equal(timeline.frameAt(timeline.timeOfFrame(i, spec), spec), i);
}

const dense = [{ t: 0 }, { t: 1 / 120 }, { t: 2 / 120 }];
assert.equal(timeline.dueIndex(dense, 0, pres, { fps: 24 }), 1);
assert.equal(timeline.dueIndex(dense, 0, pres, { fps: 24, exactStep: true }), 0);
assert.equal(timeline.dueIndex(dense, 0.02, pres, { fps: 24, everyFrame: true }), 0);
assert.equal(timeline.dueIndex(dense, 0, pres, { fps: 24, everyFrame: true }), 1);
assert.equal(timeline.dueIndex([dense[0], { ...dense[1], spilling: true }, dense[2]], 1, pres, { fps: 24 }), 0);
assert.equal(timeline.dueIndex(dense, 1, pres, { fps: 24, limit: 0 }), 0);
assert.equal(timeline.dueIndex(dense, -1, pres, { fps: 24 }), -1);
// Two pictures half a millisecond apart: an exact step draws its own picture, not the one after it.
const halfMs = [{ t: 0.4 }, { t: 0.4005 }, { t: 0.4005 + 1 / 30 }];
assert.equal(timeline.dueIndex(halfMs, 0.4, pres, { fps: 30, exactStep: true }), 0);
assert.equal(timeline.dueIndex(halfMs, 0.4005, pres, { fps: 30, exactStep: true }), 1);
// One horizon for the draw and for "a picture is still owed": a picture the draw leaves is never past the horizon.
assert.equal(timeline.presentationHorizon(0.4, pres, { fps: 30, exactStep: true }), 0.4);
assert.equal(timeline.presentationHorizon(0.4, pres, { fps: 30 }), 0.4 + pres.lead / 30);
for (const exactStep of [true, false]) {
  for (const now of [0.4, 0.4005, 0.42]) {
    const drawn = timeline.dueIndex(halfMs, now, pres, { fps: 30, exactStep });
    const owed = halfMs.filter((p) => p.t <= timeline.presentationHorizon(now, pres, { fps: 30, exactStep })).length;
    assert.equal(drawn + 1, owed, `at ${now} (exact step ${exactStep}) the draw takes every picture owed`);
  }
}
// Pictures a microsecond apart are two pictures to an exact step.
const oneUs = [{ t: 0.4 }, { t: 0.400001 }];
assert.equal(timeline.dueIndex(oneUs, 0.4, pres, { fps: 30, exactStep: true }), 0);
assert.equal(timeline.dueIndex(oneUs, 0.400001, pres, { fps: 30, exactStep: true }), 1);

// A counted time is the same number from any keyframe on the frame grid; off the grid it is a plain count on.
for (const fps of [30, 25, ntsc]) {
  for (const key of [12, 90, 250]) {
    for (let n = key; n < key + 120; n++) assert.equal(timeline.countedTime(key / fps, n - key, fps), timeline.countedTime(0, n, fps), `${fps} fps, picture ${n} from keyframe ${key}`);
  }
}
assert.equal(timeline.countedTime(0.4005, 2, 30), 0.4005 + 2 / 30);
assert.equal(timeline.countedTime(1, 3, 0), 1 + 3 / 30, 'no rate yet: the fallback rate');

const pts = [0.134, 0, 0.033, 0.067, 0.067, 0.167];
assert.deepEqual(timeline.measureRate(pts), { fps: 5 / 0.167, frames: 6 });
assert.deepEqual(pts, [0.134, 0, 0.033, 0.067, 0.067, 0.167]);
assert.deepEqual(timeline.measureRate([0, 0.04, 0.08, 0.2]), { fps: 25, frames: 6 });
assert.equal(timeline.measureRate([1, 1]), undefined);
const holey = [-0.1, -0.05];
holey.length = 3;
assert.equal(timeline.measureRate(holey), undefined, 'a missing endpoint measures nothing');

const pictures = [{ t: 0.04 }, { t: 0.16 }];
assert.equal(timeline.landing(0.1, pictures, timing(25), { playing: false }), pictures[0]);
assert.equal(timeline.landing(0.1, pictures, timing(25), { playing: false, forward: true }), pictures[1]);
assert.equal(timeline.landing(0.1, pictures.slice(0, 1), timing(25), { playing: true }), null);

const clock24 = timing(24);
const tile60 = timing(60);
const clockTime = 1 / clock24.fps;
const followerTime = clockTime + pres.followerNudge / tile60.fps;
const queue60 = Array.from({ length: 5 }, (_, i) => ({ t: i / tile60.fps }));
assert.equal(timeline.clockToTile(1, clock24, tile60, 0, pres).frame, 3);
assert.equal(timeline.shownFrameAt(clockTime, tile60, pres, { follower: true }), 3);
// Adding the two leads in seconds puts the due time one representable value below frame 3's PTS.
assert.equal(followerTime + pres.lead / tile60.fps, 0.049999999999999996);
assert.equal(queue60[3].t, 0.05);
assert.equal(timeline.dueIndex(queue60, followerTime, pres, { fps: tile60.fps }), 2);

const clock1 = timing(1);
assert.equal(timeline.tileToClock(0, timing(1e-18), clock1, 0, pres), 0, 'unsafe search bounds use the estimate');
const slowTile = timing(1e-12);
const lastClockFrame = timeline.tileToClock(0, slowTile, clock1, 0, pres);
assert.equal(timeline.clockToTile(lastClockFrame, clock1, slowTile, 0, pres).frame, 0);
assert.equal(timeline.clockToTile(lastClockFrame + 1, clock1, slowTile, 0, pres).frame, 1);

for (const [tileFps, clockFps] of [[25, 25], [24, 60], [60, 24], [30, 25], [25, 30], [24000 / 1001, ntsc], [ntsc, 24000 / 1001], [50, 59.94]]) {
  const clock = timing(clockFps);
  const tile = timing(tileFps, 0, 800);
  for (const offset of [0, 3, -7, 1.5, { unit: 'ms', v: 24 }, { unit: 'ms', v: -24 }, { unit: 'ms', v: 62.5 }, { unit: 'ms', v: 1000 }]) {
    const seconds = typeof offset === 'number' ? offset / tileFps : offset.v / 1000;
    for (let g = 0; g < 600; g++) {
      const t = g / clockFps + seconds;
      const expected = Math.floor(Number((t * tileFps + 0.25 + 0.25).toFixed(6))) || 0;
      const mapped = timeline.clockToTile(g, clock, tile, offset, pres);
      assert.deepEqual(mapped, { frame: expected, outOfRange: expected < 0 || expected >= 800 });
      assert.equal(timeline.shownFrameAt(t, tile, pres, { follower: true }), expected);
      const inverse = timeline.tileToClock(mapped.frame, tile, clock, offset, pres);
      assert.ok(inverse >= g);
      assert.equal(timeline.clockToTile(inverse, clock, tile, offset, pres).frame, mapped.frame);
      assert.ok(timeline.clockToTile(inverse + 1, clock, tile, offset, pres).frame > mapped.frame);
    }
  }
}

// ---- shared-timeline prediction (ADR 0007 Rules 1 & 2) ----
{
  const p1 = timeline.predictTimeline(1.0, 0.6, { durationSec: 10 });
  assert.deepEqual(p1, { sec: 1.6, wraps: 0, clamped: false, tileFrame: null });
  const pClamp = timeline.predictTimeline(9.8, 0.6, { durationSec: 10 });
  assert.deepEqual(pClamp, { sec: 10, wraps: 0, clamped: true, tileFrame: null });
  // Short A-B loop [0, 0.3s) with 0.6s lead wraps twice and lands inside [0, 0.3s).
  const pLoop = timeline.predictTimeline(4 / 30, 0.6, {
    durationSec: 10,
    loop: { start: 0, end: 9 / 30 },
    tile: { timing: timing(30, 0, 300) },
  });
  assert.equal(pLoop.wraps, 2);
  assert.equal(pLoop.clamped, false);
  assert.ok(pLoop.sec >= 0 && pLoop.sec < 9 / 30);
  assert.ok(pLoop.tileFrame !== null && pLoop.tileFrame >= 0 && pLoop.tileFrame < 9);
  // Shorter follower out of range returns tileFrame: null.
  const pOut = timeline.predictTimeline(1.8, 0.6, {
    durationSec: 10,
    tile: { timing: timing(30, 0, 60) },
  });
  assert.equal(pOut.tileFrame, null);
  // Mixed fps with offset: 24 fps clock -> 120 fps tile with +10 frame offset.
  const sec = timeline.clockFrameToSec(48, 24);
  assert.equal(sec, 2);
  const mapped = timeline.secToTileFrame(sec, timing(120, 0, 12000), { unit: 'frames', v: 10 });
  assert.deepEqual(mapped, { frame: 250, outOfRange: false });
  assert.ok(Math.abs(timeline.tileFrameToSec(mapped.frame, 120, { unit: 'frames', v: 10 }) - 2) < 1e-9);
}

{
  // Landing: stale pictures are dropped by gen; a paused seek waits for its slot, then shows it.
  const timing = { startT: 0, fps: 25, frames: 250 };
  const ctx = { target: timeline.seekStart(1.02, { picture: true }).seekTarget, gen: 3, playing: false, timing, holding: false };
  assert.deepEqual(timeline.landingDecision(ctx, { t: 1.0, gen: 2 }), { kind: 'drop' }, 'an older generation is stale');
  assert.equal(timeline.landingDecision(ctx, { t: 0.96, gen: 3 }).kind, 'wait');
  assert.deepEqual(timeline.landingDecision({ ...ctx, holding: true }, { t: 1.0 }), { kind: 'show', picture: 'this' });
  // A gap: the next picture after the target is past its slot. Paused, the earlier held one shows ...
  assert.deepEqual(timeline.landingDecision({ ...ctx, holding: true }, { t: 1.2 }), { kind: 'show', picture: 'held' });
  // ... but a paused step forward goes on to the next actual picture and the clock moves there.
  assert.deepEqual(timeline.landingDecision({ ...ctx, holding: true, land: 1 }, { t: 1.2 }),
    { kind: 'show', picture: 'this', clockTo: 1.2 });
  // Nothing held (the target is the first picture after a gap): this one, and the clock follows it.
  assert.deepEqual(timeline.landingDecision(ctx, { t: 1.2 }), { kind: 'show', picture: 'this', clockTo: 1.2 });
  // Playing: the period rule, no clock move.
  assert.deepEqual(timeline.landingDecision({ ...ctx, playing: true }, { t: 1.03 }), { kind: 'show', picture: 'this' });
  assert.equal(timeline.landingDecision({ ...ctx, playing: true }, { t: 0.98 }).kind, 'wait');
}

{
  assert.deepEqual(timeline.seekStart(2, { picture: true }),
    { seekTarget: 2, seekLand: 0, seekGoal: null, shownStale: true, pauseT: 2, runFromT: 2 });
  assert.equal(timeline.seekStart(2, { picture: false }).seekTarget, null, 'no picture: nothing would clear a target');
}

finish('Timeline numbering, presentation, landing decisions, seek start, cadence and Compare mapping agree');
