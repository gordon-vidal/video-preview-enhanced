'use strict';
// media/playback/sync.ts through the bundle the page loads.
const assert = require('node:assert/strict');
const { sync: Y, timeline: TL } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');

const pres = TL.presentation;
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} vs ${b}`);

// ---- follower time: the clock's time, its offset off, the tile's on, a quarter frame early ----
{
  const clockOffset = TL.offsetSeconds({ unit: 'frames', v: 3 }, 30);
  const followers = [{ offset: { unit: 'ms', v: 300 }, rate: 25 }, { offset: { unit: 'frames', v: -12 }, rate: 24 }];
  const targets = followers.map(({ offset, rate }) => Y.followerTime(2, clockOffset, TL.offsetSeconds(offset, rate), rate));
  close(targets[0], 2.21, 'ms offset');
  close(targets[1], 1.4 + 0.25 / 24, 'frame offset at its own rate');
  assert.deepEqual([90, 60].map((f) => [Y.followerTime(f / 30, 0, 0.25, 25), Y.followerTime(f / 30, 0, -0.5, 25)]),
    [[3.26, 2.51], [2.26, 1.51]]);
  close(Y.followerTime(1, 0, 0, 30, 0), 1, 'no nudge');
}

// ---- 2-16 tiles, mixed rates and frame / ms offsets: one sample gives every tile the frame the adapter maps ----
{
  const rates = [25, 24, 60, 30, 23.976, 29.97, 50, 59.94];
  const offsets = [0, 3, -7, 1.5, { unit: 'ms', v: 24 }, { unit: 'ms', v: -24 }, { unit: 'ms', v: 62.5 }, { unit: 'frames', v: -40 }];
  const vc = createVirtualClock();
  for (let n = 2; n <= 16; n++) {
    const clockFps = rates[n % rates.length];
    const clockOff = offsets[(n * 3) % offsets.length];
    const tiles = Array.from({ length: n }, (_, i) => ({
      id: `T${i}`, fps: rates[(i + n) % rates.length], frames: 200 + 37 * i, off: offsets[(i * 5 + n) % offsets.length],
    }));
    const s = Y.createSync({ clock: { now: () => vc.now() } });
    const clockOffset = TL.offsetSeconds(clockOff, clockFps);
    for (let g = 0; g < 300; g += 7) {
      // The clock decoder shows its own frame g + its offset: its time from its start.
      const clockRel = g / clockFps + clockOffset;
      s.begin({ clockRel, clockOffset, virtual: false });
      for (const t of tiles.slice(1)) {
        const time = s.followerTimeOf({ startT: 0, tileOffset: TL.offsetSeconds(t.off, t.fps), fps: t.fps }, () => null);
        const shown = Math.floor(Number((time * t.fps + pres.lead).toFixed(6)));
        const want = TL.clockToTile(g, { fps: clockFps }, { fps: t.fps, frames: t.frames }, t.off, pres);
        assert.equal(shown === 0 ? 0 : shown, want.frame, `${n} tiles, ${t.id} at ${t.fps} offset ${JSON.stringify(t.off)}, g ${g}`);
        assert.equal(want.outOfRange, want.frame < 0 || want.frame >= t.frames, 'out of range outside its clip');
      }
      s.end();
    }
  }
}

// ---- one sample per tick: every follower reads it, whatever the clock does meanwhile ----
{
  const s = Y.createSync({ clock: { now: () => 0 } });
  let live = { clockRel: 1, clockOffset: 0, virtual: false };
  const tile = (fps) => ({ startT: 10, tileOffset: 0, fps });
  s.begin(live);
  live = { clockRel: 1.5, clockOffset: 0, virtual: false };
  const inTick = [24, 25, 30, 60].map((fps) => s.followerTimeOf(tile(fps), () => live) - 0.25 / fps);
  for (const t of inTick) close(t, 11, 'every follower in the tick reads the sample');
  assert.equal(s.sample().clockRel, 1);
  s.end();
  assert.equal(s.sample(), null);
  close(s.followerTimeOf(tile(30), () => live), 11.5 + 0.25 / 30, 'outside a tick: the live clock');
  assert.equal(s.followerTimeOf(tile(30), () => null), null, 'no clock: no time');
  s.begin(null);
  assert.equal(s.followerTimeOf(tile(30), () => live), null, 'an unavailable sample stays unavailable for the tick');
  s.end();
}

// ---- lockstep: a lagging follower holds the clock until LOCK_STALL_MS without progress ----
{
  const vc = createVirtualClock();
  const s = Y.createSync({ clock: { now: () => vc.now() } });
  const clockKey = {};
  const B = {};
  const cs = { startT: 0, shownT: 2, pauseT: 2, seekTarget: null, nextQueuedT: 2.04, eof: false, gen: 1, fps: 25, shownCount: 50, current: true };
  const lagging = { startT: 0, shownT: 1.5, pauseT: 1.5, seekTarget: null, nextQueuedT: 1.54, eof: false, gen: 3, fps: 25, shownCount: 9 };
  const run = (st, extra = {}) => s.lockstep({ clockKey, cs: { ...cs, ...extra }, clockRel: 2, clockOffset: 0,
    followers: [{ key: B, id: 'B', st, tileOffset: 0 }], now: vc.now() });
  assert.deepEqual(run(lagging), { holdAt: 2, lagging: 'B' }, 'half a second behind holds the clock on its picture');
  vc.advance(Y.LOCK_STALL_MS);
  assert.equal(run(lagging).holdAt, 2, 'still within LOCK_STALL_MS');
  vc.advance(1);
  assert.deepEqual(run(lagging), { holdAt: null, lagging: null }, 'no progress for LOCK_STALL_MS: it stops holding');
  assert.equal(run({ ...lagging, shownCount: 10, shownT: 1.54 }).holdAt, 2, 'progress holds again');
  vc.advance(Y.LOCK_STALL_MS + 1);
  assert.equal(run({ ...lagging, shownCount: 10, shownT: 1.54 }, { gen: 2 }).holdAt, 2, 'a clock seek measures again');
  assert.deepEqual(run({ ...lagging, shownCount: 11 }, { seekTarget: 3 }), { holdAt: null, lagging: 'B' },
    'not while the clock is about to jump');
  assert.equal(run({ ...lagging, shownCount: 12 }, { current: false }).holdAt, null, 'nor on a stale clock picture');
  assert.equal(run({ ...lagging, shownT: 1.95, shownCount: 13 }).holdAt, null, 'within two frames is in step');
  assert.equal(run({ ...lagging, shownT: 1.5, nextQueuedT: 2.1, shownCount: 14 }).holdAt, null, 'its next picture is not due yet');
  assert.equal(run({ ...lagging, eof: true, nextQueuedT: null, shownCount: 15 }).holdAt, null, 'a follower at its end');
  assert.equal(run({ ...lagging, seekTarget: 2, shownCount: 16 }).holdAt, 2, 'a follower still seeking lags');
  assert.equal(run(null).holdAt, null, 'outside its clip or paused: never holds');
  assert.deepEqual(s.lockstep(null), { holdAt: null, lagging: null });
  assert.equal(Y.lagOf(lagging, 2 + 0.01), 2.01 - 1.5);
}

// ---- roles: clock switch while playing, removing the clock tile ----
{
  const s = Y.createSync({ clock: { now: () => 0 } });
  const tiles = ['A', 'B', 'C'];
  assert.deepEqual(tiles.map((id) => Y.leaderOf(tiles, 'B', id)), ['B', null, 'B']);
  assert.deepEqual(['A'].map((id) => Y.leaderOf(['A'], 'A', id)), [null], 'a single video runs on its own');
  const dec = { A: {}, B: {}, C: {} };
  assert.deepEqual(tiles.map((id) => s.follow(dec[id], Y.leaderOf(tiles, 'A', id))), [false, true, true]);
  assert.deepEqual(tiles.map((id) => s.follow(dec[id], Y.leaderOf(tiles, 'A', id))), [false, false, false], 'idempotent');
  // Switch the clock to C: only A and C change role.
  assert.deepEqual(tiles.map((id) => s.follow(dec[id], Y.leaderOf(tiles, 'C', id))), [true, true, true]);
  assert.deepEqual(tiles.map((id) => s.follow(dec[id], Y.leaderOf(tiles, 'C', id))), [false, false, false]);
  assert.deepEqual(s.setup(tiles, 'A'), { tilesChanged: true });
  assert.equal(s.setup(tiles, 'A'), null, 'nothing changed');
  assert.deepEqual(s.setup(tiles, 'C'), { tilesChanged: false }, 'a clock switch keeps the loop flags');
  assert.ok(s.setUpFor(tiles));
  // Remove the clock tile C: the first tile becomes the clock.
  const left = ['A', 'B'];
  assert.equal(Y.clockIdOf(left, 'C'), 'A');
  assert.deepEqual(left.map((id) => Y.leaderOf(left, 'C', id)), [null, 'A']);
  assert.ok(s.correct('C', 10, 9));
  assert.ok(!s.setUpFor(left));
  assert.deepEqual(s.setup(left, Y.clockIdOf(left, 'C')), { tilesChanged: true });
  assert.ok(s.correct('C', 10, 9), 'a removed tile\'s correction is forgotten');
  s.invalidate();
  assert.ok(!s.setUpFor(left));
}

// ---- corrections: one seek per target, forgotten when the tile plays ----
{
  const s = Y.createSync({ clock: { now: () => 0 } });
  assert.ok(!s.correct('B', 10, 10), 'on its target');
  assert.ok(!s.correct('B', 10, NaN), 'cannot say its frame');
  assert.ok(s.correct('B', 10, 9));
  assert.ok(!s.correct('B', 10, 9), 'once per target');
  assert.ok(s.correct('B', 11, 9), 'a new target');
  s.release('B');
  assert.ok(s.correct('B', 11, 9), 'again after it played');
  s.reset();
  assert.ok(s.correct('B', 11, 9));
}

// ---- sound: the adapter's source, else the tab's sound tile, else the clock ----
{
  const tiles = ['A', 'B', 'C'];
  assert.equal(Y.soundIdOf(tiles, { source: 'C', soundId: 'B', clockId: 'A' }), 'C');
  assert.equal(Y.soundIdOf(tiles, { source: 'X', soundId: 'B', clockId: 'A' }), 'B', 'a source not on screen is ignored');
  assert.equal(Y.soundIdOf(tiles, { soundId: 'X', clockId: 'C' }), 'C');
  assert.equal(Y.soundIdOf(tiles, {}), 'A');
  assert.equal(Y.soundIdOf([], {}), null);
}

// ---- the pacer: the shared time runs on the page's clock while the clock tile is outside its clip ----
{
  const vc = createVirtualClock();
  const s = Y.createSync({ clock: { now: () => vc.now() } });
  assert.equal(s.pace({ active: false, frame: 0, fps: 30, rate: 1 }), null);
  assert.equal(s.pacedSec(0), null);
  assert.deepEqual(s.pace({ active: true, frame: 3, fps: 30, rate: 1 }), { sec: 0.1, frame: 3 }, 'anchored at the tab frame');
  vc.advance(500);
  const r = s.pace({ active: true, frame: 3, fps: 30, rate: 1 });
  close(r.sec, 0.6, 'one second per second');
  assert.equal(r.frame, 18);
  s.paced(r.frame);
  vc.advance(1000);
  close(s.pacedSec(18), 0.6, 'between ticks it does not run on');
  assert.equal(s.pacedSec(4), null, 'the tab left the paced frame');
  close(s.pace({ active: true, frame: 18, fps: 30, rate: 2 }).sec, 1.6, 'a rate change keeps the time');
  vc.advance(500);
  close(s.pace({ active: true, frame: 18, fps: 30, rate: 2 }).sec, 2.6, 'then runs at the rate');
  assert.deepEqual(s.pace({ active: true, frame: 40, fps: 30, rate: 2 }).frame, 40, 'a seek re-anchors');
  assert.equal(s.pace({ active: true, frame: 40, fps: 0, rate: 1 }), null, 'no rate: no pacing');
  assert.equal(s.pacedSec(40), null);
}

// ---- follower seek action ----
{
  const early = 0.25 / 25;
  const tile = { gen: 7, seekTarget: 1.01, pauseT: 1.01, shownT: 0.96, queue: [], eof: false };
  assert.equal(Y.followerSeekAction(tile, 1.025, early, 7), 'wait', 'keep the current step seek in flight');
  assert.equal(Y.followerSeekAction(tile, 1.025, early, 6), 'seek', 'an unrelated seek can be replaced');
  tile.seekTarget = null;
  tile.queue = [{ t: 1 }, { t: 1.04 }];
  assert.equal(Y.followerSeekAction(tile, 1.025, early, 7), 'wait', 'let the due frame present first');
  tile.shownT = tile.queue.shift().t;
  assert.equal(Y.followerSeekAction(tile, 1.025, early, 7), 'keep', 'the decoded picture covers the corrected goal');
  assert.equal(Y.followerSeekAction(tile, 0.98, early, 7), 'seek', 'a correction outside that picture still seeks');
  const stale = { gen: 8, seekTarget: null, pauseT: 5.008, shownT: 0.3, nextQueuedT: 5.033, eof: false, current: false };
  assert.equal(Y.followerSeekAction(stale, 4.975, early), 'seek', 'a step back never keeps a stale picture');
  assert.equal(Y.followerSeekAction({ ...stale, current: true }, 4.975, early), 'keep');
  assert.equal(Y.followerSeekAction({ ...stale, current: true, nextQueuedT: null, eof: true, shownT: 4.9 }, 4.975, early), 'keep',
    'at its end the last picture stays');
}

// ---- clock position: its picture once its seek is done, else its running time ----
assert.equal(Y.clockPosition({ startT: 1, shownT: 3, seekTarget: null }, () => 9), 2);
assert.equal(Y.clockPosition({ startT: 1, shownT: 3, seekTarget: 4 }, () => 4), 3);
assert.equal(Y.clockPosition({ startT: null, shownT: null, seekTarget: null }, () => 5), 5);

console.log('sync: follower time, lockstep, roles, sound, pacer');
