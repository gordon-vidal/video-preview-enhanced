'use strict';
// media/playback/sync.ts through the bundle the page loads.
const { finish } = require('../lib/finish');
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

// ---- lockstep: a follower lagging within LATE_S holds the clock until LOCK_STALL_MS without progress ----
{
  const vc = createVirtualClock();
  const s = Y.createSync({ clock: { now: () => vc.now() } });
  const clockKey = {};
  const B = {};
  const cs = { startT: 0, shownT: 2, pauseT: 2, seekTarget: null, nextQueuedT: 2.04, eof: false, gen: 1, fps: 25, shownCount: 50, current: true };
  const lagging = { startT: 0, shownT: 1.6, pauseT: 1.6, seekTarget: null, nextQueuedT: 1.64, eof: false, gen: 3, fps: 25, shownCount: 9 };
  const run = (st, extra = {}) => s.lockstep({ clockKey, cs: { ...cs, ...extra }, clockRel: 2, clockOffset: 0,
    followers: [{ key: B, id: 'B', st, tileOffset: 0 }], now: vc.now() });
  assert.deepEqual(run(lagging), { holdAt: 2, lagging: 'B', offCadence: true }, '0.4 s behind holds the clock on its picture');
  vc.advance(Y.LOCK_STALL_MS);
  assert.equal(run(lagging).holdAt, 2, 'still within LOCK_STALL_MS');
  vc.advance(1);
  assert.deepEqual(run(lagging), { holdAt: null, lagging: null, offCadence: true }, 'no progress for LOCK_STALL_MS: it stops holding');
  assert.equal(run({ ...lagging, shownCount: 10, shownT: 1.64 }).holdAt, 2, 'progress holds again');
  vc.advance(Y.LOCK_STALL_MS + 1);
  assert.equal(run({ ...lagging, shownCount: 10, shownT: 1.64 }, { gen: 2 }).holdAt, 2, 'a clock seek measures again');
  assert.deepEqual(run({ ...lagging, shownCount: 11 }, { seekTarget: 3 }), { holdAt: null, lagging: 'B', offCadence: false },
    'not while the clock is about to jump');
  assert.equal(run({ ...lagging, shownCount: 12 }, { current: false }).holdAt, null, 'nor on a stale clock picture');
  assert.equal(run({ ...lagging, shownT: 1.95, shownCount: 13 }).holdAt, null, 'within two frames is in step');
  assert.equal(run({ ...lagging, shownT: 1.6, nextQueuedT: 2.1, shownCount: 14 }).holdAt, null, 'its next picture is not due yet');
  assert.equal(run({ ...lagging, eof: true, nextQueuedT: null, shownCount: 15 }).holdAt, null, 'a follower at its end');
  assert.equal(run({ ...lagging, seekTarget: 2, shownCount: 16 }).holdAt, 2, 'a follower still seeking lags');
  assert.equal(run(null).holdAt, null, 'outside its clip or paused: never holds');
  assert.deepEqual(s.lockstep(null), { holdAt: null, lagging: null, offCadence: false });
  assert.equal(Y.lagOf(lagging, 2 + 0.01), 2.01 - 1.6);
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
  assert.equal(s.pacedSec(0, 30), null);
  assert.deepEqual(s.pace({ active: true, frame: 3, fps: 30, rate: 1 }), { sec: 0.1, frame: 3 }, 'anchored at the tab frame');
  vc.advance(500);
  const r = s.pace({ active: true, frame: 3, fps: 30, rate: 1 });
  close(r.sec, 0.6, 'one second per second');
  assert.equal(r.frame, 18);
  s.paced(r.frame);
  vc.advance(1000);
  close(s.pacedSec(18, 30), 0.6, 'between ticks it does not run on');
  assert.equal(s.pacedSec(4, 30), null, 'the tab left the paced frame');
  close(s.pace({ active: true, frame: 18, fps: 30, rate: 2 }).sec, 1.6, 'a rate change keeps the time');
  vc.advance(500);
  close(s.pace({ active: true, frame: 18, fps: 30, rate: 2 }).sec, 2.6, 'then runs at the rate');
  assert.deepEqual(s.pace({ active: true, frame: 40, fps: 30, rate: 2 }).frame, 40, 'a seek re-anchors');
  assert.equal(s.pace({ active: true, frame: 40, fps: 0, rate: 1 }), null, 'no rate: no pacing');
  assert.equal(s.pacedSec(40, 30), null);
}

// ---- clock position: its picture once its seek is done, else its running time ----
assert.equal(Y.clockPosition({ startT: 1, shownT: 3, seekTarget: null }, () => 9), 2);
assert.equal(Y.clockPosition({ startT: 1, shownT: 3, seekTarget: 4 }, () => 4), 3);
assert.equal(Y.clockPosition({ startT: null, shownT: null, seekTarget: null }, () => 5), 5);

// ---- joining a playing group: lead from measured seek latency, hold, join, retry further ahead (all in TimelineSec) ----
{
  const j = new Y.JoinTiming(250);
  assert.equal(j.leadMs(), 600, 'a conservative lead before any seek is measured');
  close(j.leadSec(1), 0.6, 'lead in shared seconds at 1x');
  close(j.leadSec(2), 1.2, 'faster playback covers more timeline seconds in the same time');
  for (let i = 0; i < 20; i++) j.landed(50);
  assert.ok(j.leadMs() < 210, `the lead follows a fast decoder: ${j.leadMs()}`);
  const fast = j.leadMs();
  j.missed();
  assert.equal(j.leadMs(), fast * 2, 'a miss doubles the lead');
  j.joined();
  assert.equal(j.leadMs(), fast, 'a join resets it');

  assert.equal(Y.joinStep(3.5, 3.0, 0.6, true), 'wait', 'landed ahead: hold');
  assert.equal(Y.joinStep(3.5, 3.5, 0.6, true), 'join', 'the clock is on the picture');
  assert.equal(Y.joinStep(3.5, 3.6, 0.6, true), 'retry', 'landed behind the clock: a miss');
  assert.equal(Y.joinStep(3.5, 3.58, 0.6, false), 'join', 'held, the clock may pass it by a tick');
  assert.equal(Y.joinStep(3.5, 4.1, 0.6, false), 'retry', 'held, the clock jumped past it');
  assert.equal(Y.joinStep(3.5, 1.0, 0.6, false), 'retry', 'the clock went back');
  // Short A-B loop [0, 0.3s): wrapped target waits for next pass and joins.
  const shortLoop = { start: 0, end: 0.3 };
  assert.equal(Y.joinStep(0.13, 0.2, 0.6, true, { loop: shortLoop }), 'wait', 'short loop: wait for wrap');
  assert.equal(Y.joinStep(0.13, 0.14, 0.6, true, { loop: shortLoop }), 'join', 'short loop: joins on pass');
  assert.equal(Y.joinStep(0.8, 0.14, 0.6, false, { loop: shortLoop }), 'retry', 'target outside changed loop');
}

// ---- drift: seek only, beyond half a second late (in TimelineSec) ----
{
  const d = new Y.DriftPolicy();
  assert.equal(d.late({ shownSec: 3.0, dueSec: 3.5 }), false, 'half a second is not late');
  assert.equal(d.late({ shownSec: 3.0, dueSec: 3.51 }), true);
  assert.equal(d.late({ shownSec: 3.0, dueSec: 2.0 }), false, 'ahead is not late');
  assert.equal(d.late({ shownSec: null, dueSec: 2.0 }), false);
  assert.equal(d.late({ shownSec: 1.0, dueSec: null }), false, 'outside its clip');
}

// ---- follower catch-up: one rule; a gap is sought, never played through (Compare at 1 h+, late joins, skips) ----
{
  assert.equal(Y.catchUpStep(1000, 30), 'seek', 'late join: 1000 s behind');
  assert.equal(Y.catchUpStep(10, 30), 'seek', 'mid-playback: 10 s behind');
  assert.equal(Y.catchUpStep(Infinity, 30), 'seek', 'no picture to compare');
  assert.equal(Y.catchUpStep(0.3, 30), 'nudge');
  assert.equal(Y.catchUpStep(0.05, 30), 'in-sync');
  assert.equal(Y.catchUpStep(-2, 30), 'in-sync', 'ahead');

  // The group never waits for a follower that has to seek: holding the clock would only freeze it meanwhile.
  const vc = createVirtualClock();
  const s = Y.createSync({ clock: { now: () => vc.now() } });
  const cs = { startT: 0, shownT: 1000, pauseT: 0, seekTarget: null, nextQueuedT: 1000.034, eof: false, gen: 1, fps: 30, shownCount: 9, current: true };
  const follower = (shownT, over = {}) => ({ startT: 0, shownT, pauseT: 0, seekTarget: null, nextQueuedT: shownT + 1 / 30,
    eof: false, gen: 1, fps: 30, shownCount: 5, ...over });
  const step = (st) => s.lockstep({ clockKey: cs, cs, clockRel: 1000, clockOffset: 0, followers: [{ key: st, id: 'B', st, tileOffset: 0 }], now: vc.now() });
  for (const [label, st] of [['late join at frame 0', follower(0)], ['10 s drift', follower(990)]]) {
    const r = step(st);
    assert.equal(r.holdAt, null, `${label}: the clock is not held`);
    assert.equal(r.lagging, null, `${label}: not lagging (it is sought)`);
    assert.equal(r.offCadence, true, `${label}: off the group's cadence`);
  }
  assert.equal(step(follower(999.7)).holdAt, 1000, 'a 0.3 s nudge still holds the group');
  assert.equal(step(follower(999.7, { seekTarget: 1000 })).holdAt, 1000, 'a seek in flight is waited for');
  assert.equal(step(follower(1000)).offCadence, false, 'in step');

  // A join never lands outside the band, however long the lead grew on slow seeks.
  assert.equal(Y.joinStep(3, 4.4, 8, false), 'retry', '1.4 s late with an 8 s lead');
  assert.equal(Y.joinStep(3, 3.4, 8, false), 'join');

  // The engine's presentation limit: nothing from a gap, at most NUDGE_RATE_MAX within the band.
  const at = (o) => ({ active: true, rate: 1, fps: 30, ...o });
  const pacer = new Y.FollowerPacer();
  assert.equal(pacer.limit(at({ active: false, clockT: 1000, shownT: 0, ms: 0 })), Infinity, 'inactive (a seek landing): free');
  assert.equal(pacer.limit(at({ clockT: 1000, shownT: 0, ms: 16 })), -Infinity, 'late join: nothing from the gap is shown');
  pacer.reset();
  assert.equal(pacer.limit(at({ clockT: 1000, shownT: 990, ms: 16 })), -Infinity, '10 s drift: nothing from the gap');
  pacer.reset();
  // 0.3 s behind with every picture decoded: it shows the newest picture the limit allows, each tick.
  let shown = 999.7;
  let caughtAt = null;
  for (let ms = 0; ms <= 1200; ms += 16) {
    const clockT = 1000 + ms / 1000;
    const lim = pacer.limit(at({ clockT, shownT: shown, ms }));
    const next = Math.floor(Math.min(lim, clockT + 0.25 / 30) * 30 + 1e-6) / 30;
    assert.ok(next - shown <= 1.5 * 0.016 + 0.25 / 30 + 1 / 30 + 1e-9, `a bounded step at ${ms} ms: ${shown} -> ${next}`);
    if (next > shown) shown = next;
    if (caughtAt === null && clockT - shown <= 1 / 30) caughtAt = ms;
  }
  assert.ok(caughtAt >= 480 && caughtAt <= 680, `0.3 s made up at 1.5x in about 0.6 s (${caughtAt} ms)`);
  assert.ok(2.2 - (shown - 999) <= 1 / 30 + 1e-9, 'caught up, it stays on what is due');
}

// ---- Compare cadence: the sound tile is heard only while the group plays at real time ----
{
  const FPS = 30;
  /** Ticks every 16 ms; `speed(ms)` is how fast the clock runs, `off(ms)` whether a tile is off cadence. */
  const drive = (g, ms, speed, off, from = 0, sec0 = 0) => {
    const open = [];
    let sec = sec0;
    for (let t = from; t <= from + ms; t += 16) {
      if (t > from) sec += (16 / 1000) * speed(t);
      const shown = Math.floor(sec * FPS + 1e-9) / FPS;
      open.push([t, g.step({ ms: t, sec: shown, rate: 1, fps: FPS, offCadence: off(t) })]);
    }
    return { open, sec };
  };
  const firstOpen = (open) => open.find(([, o]) => o)?.[0] ?? null;

  // Nine tiles: not ready at the start, 200 ms below real time with tiles lagging, then real time.
  const nine = new Y.GroupCadence();
  assert.equal(nine.start(false), false, 'a start that cannot run at real time is silent from its first sample');
  const ramp = drive(nine, 1000, (t) => (t < 200 ? 0.5 : 1), (t) => t < 200 && t % 32 === 0);
  const at = firstOpen(ramp.open);
  assert.ok(ramp.open.filter(([t]) => t < 200).every(([, o]) => !o), 'closed for the whole ramp');
  assert.ok(at !== null && at >= 200 + (Y.CADENCE_SUSTAIN_FRAMES / FPS) * 1000 - 40 && at <= 650,
    `opens once real time is sustained (${at} ms)`);
  // Mid-playback: a held tile closes it at once, sustained real time opens it again.
  const held = drive(nine, 1200, (t) => (t >= 1400 && t < 1700 ? 0 : 1), (t) => t >= 1400 && t < 1700, 1000, ramp.sec);
  const closedAt = held.open.find(([, o]) => !o)?.[0];
  assert.equal(closedAt, 1400, 'the first held tick closes it');
  const reopened = held.open.find(([t, o]) => t > 1700 && o)?.[0];
  assert.ok(reopened >= 1700 + (Y.CADENCE_SUSTAIN_FRAMES / FPS) * 1000 - 40, `no sound before real time is sustained (${reopened})`);

  // One or two tiles that start at once: open from the first sample, never closed: no added delay.
  const quick = new Y.GroupCadence();
  assert.equal(quick.start(true), true);
  assert.ok(drive(quick, 2000, () => 1, () => false).open.every(([, o]) => o), 'a quick start is never gated');
  // A clock still waiting for its first picture is no evidence: nothing plays yet.
  const waiting = new Y.GroupCadence();
  waiting.start(true);
  assert.ok(drive(waiting, 300, (t) => (t < 150 ? 0 : 1), () => false).open.every(([, o]) => o), 'a clock standing still at the start');
  // A seek is a jump, not slowness.
  const jump = new Y.GroupCadence();
  jump.start(true);
  jump.step({ ms: 0, sec: 10, rate: 1, fps: FPS, offCadence: false });
  assert.equal(jump.step({ ms: 200, sec: 500, rate: 1, fps: FPS, offCadence: false }), true);
  assert.equal(jump.step({ ms: 400, sec: 2, rate: 1, fps: FPS, offCadence: false }), true);
  // A loop wrap whose clock waits on its first picture (a sound read again: measured ~29 ms, plus that picture's own
  // frame) before it runs at real time: the wait is part of the jump, not slowness.
  for (const waitMs of [70, 110]) {
    const wrap = new Y.GroupCadence();
    wrap.start(true);
    const before = drive(wrap, 1000, () => 1, () => false);
    wrap.step({ ms: 1016, sec: 0, rate: 1, fps: FPS, offCadence: false });
    const after = drive(wrap, 600, (t) => (t < 1016 + waitMs ? 0 : 1), () => false, 1016);
    assert.ok(before.open.every(([, o]) => o) && after.open.every(([, o]) => o), `a wrap that waits ${waitMs} ms on its first picture stays heard: closed at ${after.open.find(([, o]) => !o)?.[0]} ms`);
  }
  // A native follower started over at the wrap (~20 ms) is off cadence for a tick or two while it seeks: part of the jump.
  for (const [waitMs, seekMs] of [[0, 16], [0, 32], [70, 32], [0, 100]]) {
    const wrap = new Y.GroupCadence();
    wrap.start(true);
    drive(wrap, 1000, () => 1, () => false);
    wrap.step({ ms: 1016, sec: 0, rate: 1, fps: FPS, offCadence: true });
    const after = drive(wrap, 600, (t) => (t < 1016 + waitMs ? 0 : 1), (t) => t <= 1016 + seekMs, 1016);
    assert.ok(after.open.every(([, o]) => o), `a follower seeking ${seekMs} ms after a wrap (clock waits ${waitMs} ms) stays heard: closed at ${after.open.find(([, o]) => !o)?.[0]} ms`);
  }
  // Still off cadence once the clock has run a window past the wrap, or stuck seeking while it stands: slow again.
  for (const [what, speed, bound] of [['runs', () => 1, 1016 + (Y.CADENCE_WINDOW_FRAMES / FPS) * 1000 + 32],
    ['stands', () => 0, 1016 + 2 * (Y.CADENCE_WINDOW_FRAMES / FPS) * 1000 + 32]]) {
    const late = new Y.GroupCadence();
    late.start(true);
    drive(late, 1000, () => 1, () => false);
    late.step({ ms: 1016, sec: 0, rate: 1, fps: FPS, offCadence: true });
    const closed = drive(late, 600, speed, () => true, 1016).open.find(([, o]) => !o)?.[0];
    assert.ok(closed !== undefined && closed <= bound, `a follower still seeking while the clock ${what} after the wrap mutes by ${bound} ms: ${closed}`);
  }
  // Off cadence without a jump closes at once, even shortly after a wrap's lead-in ended.
  const mid = new Y.GroupCadence();
  mid.start(true);
  drive(mid, 1000, () => 1, () => false);
  mid.step({ ms: 1016, sec: 0, rate: 1, fps: FPS, offCadence: false });
  const midOff = drive(mid, 800, () => 1, (t) => t === 1512, 1016, 0);
  assert.equal(midOff.open.find(([, o]) => !o)?.[0], 1512, 'a tile off cadence mid-playback closes the gate on that tick');

  // Once the clock has moved after the jump, a stall in a window is slowness again.
  const stall = new Y.GroupCadence();
  stall.start(true);
  drive(stall, 1000, () => 1, () => false);
  stall.step({ ms: 1016, sec: 0, rate: 1, fps: FPS, offCadence: false });
  const stalled = drive(stall, 600, (t) => (t >= 1100 && t < 1170 ? 0 : 1), () => false, 1016);
  assert.ok(stalled.open.some(([, o]) => !o), 'a clock that ran after the wrap and then stood still 70 ms is not at real time');

  // Ready: on its picture with the next one decoded.
  const st = { startT: 0, shownT: 5, pauseT: 5, seekTarget: null, nextQueuedT: 5.033, eof: false, gen: 1, fps: 30 };
  assert.equal(Y.readyToRun(st), true);
  assert.equal(Y.readyToRun({ ...st, nextQueuedT: null }), false, 'nothing decoded ahead');
  assert.equal(Y.readyToRun({ ...st, seekTarget: 6 }), false, 'still seeking');
  assert.equal(Y.readyToRun({ ...st, nextQueuedT: null, eof: true }), true, 'at its end');
}

finish('sync: follower time, lockstep, roles, sound, pacer, join, drift, catch-up rule, cadence gate');
