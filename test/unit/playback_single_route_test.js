'use strict';
// node test/run.js unit --grep playback_single_route: the playback core (media/playback/player.ts, group-join.ts,
// group-sync.ts) reaches a decoder's transport by one route, setWant. Each port here refuses a move (play, pause,
// seekFrame, seekTime, stepFrame, setRate, setLoop, setHidden, setFollowerMode) asked from outside its own setWant() or
// tick(), where its EnginePortAdapter turns the standing Want into moves; every case then reads the decoder's own state
// to see that the Want arrived: opening, settings, hide and show, a Compare join, a parked tile, the opening retry, the
// followers' pause at the clock's end and a failed tile.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createPlayer } = require('../../media/dist/playback-core');
const { createVirtualClock, mulberry32 } = require('../lib/virtual-clock');
const { createFakeDecoder } = require('../sim/fake-decoder');

const MOVES = ['play', 'pause', 'seekFrame', 'seekTime', 'stepFrame', 'setRate', 'setLoop', 'setHidden', 'setFollowerMode'];
const FPS = 30;
const FRAMES = 120;

/** From now on `port` throws on a move asked outside its own setWant() or tick(), names it in `bypasses`, and counts its Wants. */
function guard(port, bypasses) {
  let inside = 0;
  port.wants = 0;
  for (const k of ['setWant', 'tick']) {
    const fn = port[k];
    port[k] = function (...a) {
      if (k === 'setWant') port.wants++;
      inside++;
      try {
        return fn.apply(this, a);
      } finally {
        inside--;
      }
    };
  }
  for (const k of MOVES) {
    const fn = port[k];
    port[k] = function (...a) {
      if (!inside) {
        bypasses.push(`${port.clip.id}.${k}`);
        throw new Error(`${port.clip.id}.${k}() asked directly, not through setWant()`);
      }
      return fn.apply(this, a);
    };
  }
  return port;
}

/** The moves the running case's decoders refused. */
let bypasses = [];

/** A playback core over guarded fake decoders on a virtual clock. */
function rig(o = {}) {
  const clock = createVirtualClock(0);
  const logs = [];
  const errors = [];
  const settings = { rate: 1, loop: false };
  const frames = (id) => o.frames?.[id] ?? FRAMES;
  const offset = (id) => o.offsets?.[id] ?? 0;
  const targetOf = (t, id, frame = t.frame) => {
    const f = frame + offset(id);
    return f >= 0 && f <= frames(id) - 1 ? f : null;
  };
  const core = createPlayer({
    clock, targetOf, sharedFrameOf: (_t, id, frame) => frame - offset(id), offsetOf: (_t, id) => offset(id) || null,
    rateNow: () => settings.rate, effectiveLoop: () => settings.loop, soundIdNow: () => 'A', scheduleTick() {},
    log: (m) => logs.push(m), timeouts: o.timeouts,
  });
  core.on('error', (e) => errors.push(e));
  let commit = 0;
  let intent = null;
  const show = (frame, playing = false, tiles = ['A'], kind = playing ? 'play' : 'change') => {
    intent = Object.freeze({ frame, playing, tiles, clockId: tiles[0], fps: FPS, maxFrame: FRAMES - 1 });
    core.setIntent(intent, ++commit, kind);
  };
  core.on('intent', ({ frame }) => {
    intent = Object.freeze({ ...intent, frame });
    core.setIntent(intent, ++commit, 'presentation');
  });
  core.on('ended', () => {
    intent = Object.freeze({ ...intent, playing: false });
    core.setIntent(intent, ++commit, 'change');
  });
  let seed = 7;
  const decoder = (id, model = {}) => guard(createFakeDecoder(
    { openMs: 90, ...model, clip: { id, fps: FPS, frames: frames(id) } }, mulberry32(seed++), clock, {
      wake() {}, onReady() {}, onMeta() {}, onAudioBlocked() {}, getMuted: () => true,
      onFrame: (frame) => core.onFrame(id, frame),
      onEnded: (info) => core.onEnded(id, info),
    }), bypasses);
  const run = (ms) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 10) {
      clock.advance(10);
      core.tick(clock.now());
    }
  };
  /** Runs until cond() holds; fails after `ms` virtual milliseconds. */
  const until = (cond, what, ms = 5000) => {
    for (let elapsed = 0; !cond(); elapsed += 10) {
      assert.ok(elapsed < ms, `${what}: not after ${ms} ms (${JSON.stringify(core.state())})`);
      run(10);
    }
  };
  return { clock, core, bypasses, logs, errors, settings, show, decoder, run, until };
}

const failed = [];
/** Runs one case; every case runs, so a red run lists each route that bypasses setWant. */
function check(name, fn) {
  bypasses = [];
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed.push(name);
    console.error(`FAIL ${name}: ${e.message.split('\n')[0]} (refused: ${[...new Set(bypasses)].join(', ') || 'none'})`);
  }
}

check('opening: the rate and Loop asked reach a decoder still opening, and a change while it opens', () => {
  const r = rig();
  r.settings.rate = 1.5;
  r.settings.loop = true;
  r.show(12);
  const a = r.decoder('A');
  r.core.addTile({ id: 'A' }, a);
  assert.equal(a.vmode, undefined, 'the decoder has not opened yet');
  assert.deepEqual([a.rate, a.loop], [1.5, true], 'its settings, before it opens');
  r.settings.rate = 2;
  r.run(20);
  assert.equal(a.vmode, undefined, 'still opening');
  assert.equal(a.rate, 2, 'a rate change while it opens');
  r.until(() => r.core.state().settled && r.core.state().shown.A === 12, 'lands on the tab\'s frame');
  r.settings.loop = false;
  r.core.applyIntent('prefs');
  assert.equal(a.loop, false, 'Loop off once it runs');
  assert.deepEqual(r.bypasses, []);
});

check('hide and show: a decoder hidden while it opens is hidden once open, and shown again lands its frame', () => {
  const r = rig();
  r.show(20);
  const a = r.decoder('A');
  r.core.addTile({ id: 'A' }, a);
  r.core.setHidden(true);
  assert.equal(a.vmode, undefined, 'hidden before it opened');
  r.until(() => a.vmode !== undefined, 'opens');
  r.run(20);
  assert.equal(a.hidden, true, 'the open decoder is hidden');
  r.core.setHidden(false);
  assert.equal(a.hidden, false, 'shown at once, without a tick');
  r.until(() => r.core.state().settled && r.core.state().shown.A === 20, 'lands on the tab\'s frame');
  assert.deepEqual(r.bypasses, []);
});

check('hide and show: running, playing and ended tiles hear it at once, and play on only where they played', () => {
  const r = rig({ frames: { B: 40 } });
  r.show(10, false, ['A', 'B']);
  const a = r.decoder('A');
  const b = r.decoder('B');
  r.core.addTile({ id: 'A' }, a);
  r.core.addTile({ id: 'B' }, b);
  r.until(() => r.core.state().settled, 'both land');
  r.core.setHidden(true);
  assert.deepEqual([a.hidden, b.hidden], [true, true], 'paused tiles hidden');
  r.core.setHidden(false);
  assert.deepEqual([a.hidden, b.hidden], [false, false], 'paused tiles shown');
  r.until(() => r.core.state().settled, 'both land again');
  r.show(10, true, ['A', 'B']);
  r.until(() => a.playing && b.playing, 'both play');
  // B is 40 frames long: it ends while the group plays on.
  r.until(() => !b.playing && a.playing && r.core.state().shown.A > 50, 'the short tile ended, the group plays on');
  r.core.setHidden(true);
  assert.deepEqual([a.hidden, b.hidden], [true, true], 'playing and ended tiles hidden');
  r.core.setHidden(false);
  assert.deepEqual([a.hidden, b.hidden], [false, false], 'playing and ended tiles shown');
  assert.deepEqual([a.playing, b.playing], [true, false], 'the ended tile does not start over');
  assert.deepEqual(r.bypasses, []);
});

check('Compare: a tile added to a playing group prerolls, holds and joins as a follower', () => {
  const r = rig();
  r.show(10);
  const a = r.decoder('A');
  r.core.addTile({ id: 'A' }, a);
  r.until(() => r.core.state().settled, 'the clock tile lands');
  r.show(10, true);
  r.until(() => a.playing, 'the clock tile plays');
  const b = r.decoder('B');
  r.core.addTile({ id: 'B' }, b);
  r.show(10, true, ['A', 'B'], 'change');
  r.core.setHidden(true);
  r.core.setHidden(false);
  r.until(() => b.playing && !r.core.state().loading.includes('B'), 'the new tile joins');
  assert.equal(typeof b.followerClock, 'function', 'the joined tile follows the group clock');
  assert.equal(a.followerClock, null, 'the clock tile follows nobody');
  assert.equal(a.playing, true, 'the group kept playing');
  // Steady playback asks nothing more: no Want, and so no move, until something changes.
  const sent = a.wants + b.wants;
  const from = [a.edge.length, b.edge.length];
  r.run(500);
  assert.equal(a.wants + b.wants - sent, 0, 'no Want while the group plays on');
  const asked = [...a.edge.slice(from[0]), ...b.edge.slice(from[1])].filter((e) => e.op && e.op !== 'holdAt');
  assert.deepEqual(asked.map((e) => e.op), [], 'no move');
  r.show(10, true, ['B', 'A'], 'change');
  r.run(50);
  assert.deepEqual([typeof a.followerClock, b.followerClock], ['function', null], 'the roles follow a new clock tile');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.bypasses, []);
});

check('Compare: a tile outside its range while the group plays is parked paused, and hears a hide', () => {
  const r = rig({ offsets: { B: -60 } });
  r.show(5);
  const a = r.decoder('A');
  r.core.addTile({ id: 'A' }, a);
  r.until(() => r.core.state().settled, 'the clock tile lands');
  r.show(5, true);
  r.until(() => a.playing, 'the clock tile plays');
  const b = r.decoder('B');
  r.core.addTile({ id: 'B' }, b);
  r.show(5, true, ['A', 'B'], 'change');
  r.until(() => b.vmode !== undefined && b.firstShown, 'the new tile opens');
  r.run(100);
  assert.equal(r.core.state().outOfRange.B, true, 'B has no picture at the group\'s time yet');
  assert.equal(b.playing, false, 'parked paused');
  r.core.setHidden(true);
  assert.equal(b.hidden, true, 'a parked tile is hidden with the page');
  r.core.setHidden(false);
  assert.equal(b.hidden, false, 'and shown with it');
  r.until(() => b.playing, 'it joins once the group reaches its range', 8000);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.bypasses, []);
});

check('opening retry: a decoder open without a picture is asked for its first one', () => {
  const r = rig({ timeouts: { openingMs: 200 } });
  r.show(30);
  // Its first picture is lost: the decoder is ready and shows nothing.
  const a = r.decoder('A', { openMs: 20 });
  r.core.addTile({ id: 'A' }, a);
  r.until(() => a.vmode !== undefined, 'opens');
  a.loseSeek();
  r.until(() => r.logs.some((m) => /opening timed out, retrying once/.test(m)), 'the opening times out');
  assert.ok(a.edge.some((e) => e.op === 'seekFrame' && e.frame === 0), 'asked for its first picture');
  r.until(() => r.core.state().settled && r.core.state().shown.A === 30, 'then lands on the tab\'s frame');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.bypasses, []);
});

check('the clock tile ends: the tiles that follow it are paused', () => {
  const r = rig();
  r.show(100, false, ['A', 'B']);
  const a = r.decoder('A');
  const b = r.decoder('B');
  r.core.addTile({ id: 'A' }, a);
  r.core.addTile({ id: 'B' }, b);
  r.until(() => r.core.state().settled, 'both land');
  r.show(100, true, ['A', 'B']);
  r.until(() => a.playing && b.playing, 'both play');
  let ended = 0;
  r.core.on('ended', () => ended++);
  r.until(() => ended > 0, 'the clock tile ends');
  assert.deepEqual([a.playing, b.playing], [false, false], 'paused with the clock, before another tick');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.bypasses, []);
});

check('a failed tile: its playing decoder is paused and driven no more', () => {
  const r = rig();
  r.show(10);
  const a = r.decoder('A');
  r.core.addTile({ id: 'A' }, a);
  r.until(() => r.core.state().settled, 'lands');
  r.show(10, true);
  r.until(() => a.playing, 'plays');
  const tick = a.tick;
  let ticks = 0;
  a.tick = () => {
    ticks++;
    throw new Error('the decoder failed');
  };
  r.run(10);
  a.tick = tick;
  assert.equal(r.errors.length, 1, 'one error');
  assert.equal(a.playing, false, 'the failed decoder is paused');
  r.run(50);
  assert.equal(ticks, 1, 'and never ticked again');
  assert.deepEqual(r.bypasses, []);
});

assert.deepEqual(failed, [], `${failed.length} case(s) failed`);
finish(`playback single route: ${MOVES.length} moves refused outside setWant()`);
