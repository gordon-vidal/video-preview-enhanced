'use strict';

const { finish } = require('../lib/finish');
const assert = require('assert');
const { createPlayer, createFramePlayer } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');
const { withPage } = require('../sim/page');

const clock = createVirtualClock();
const clip = (id) => ({ id, name: `${id}.mp4`, fps: 30, frames: 120, width: 640, height: 360 });
const tab = (frame, playing = false, tiles = ['A']) => Object.freeze({
  frame, playing, tiles, clockId: tiles[0], fps: 30, maxFrame: 119,
});
const targetOf = (intent, id, frame = intent.frame) => {
  const target = id === 'B' ? frame - 5 : frame;
  return target >= 0 && target <= 119 ? target : null;
};
const player = createPlayer({
  clock, targetOf, sharedFrameOf: (_t, _id, frame) => frame, offsetOf: (_t, id) => id === 'B' ? -5 : null,
  rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A',
  scheduleTick: () => {}, log: (message) => assert.fail(message),
});
let commit = 0;
let intent = tab(0);
const commitIntent = (next, kind) => {
  intent = next;
  player.setIntent(intent, ++commit, kind);
};
const factory = createFakeDecoderFactory({ clock, rng: () => 0, model: () => ({ openMs: 90 }) });
const decoder = (id) => factory(clip(id), null, {
  onFrame: (frame) => player.onFrame(id, frame),
  onEnded: (info) => player.onEnded(id, info),
  wake() {},
});
const advance = (ms) => {
  for (let elapsed = 0; elapsed < ms; elapsed += 10) {
    clock.advance(10);
    player.tick(clock.now());
  }
};

const events = [];
for (const name of ['state', 'discontinuity', 'landed', 'intent', 'ended', 'error']) {
  player.on(name, (data) => events.push([name, data]));
}
player.on('intent', ({ frame }) => commitIntent(tab(frame, intent.playing, intent.tiles), 'presentation'));
commitIntent(tab(6));
player.addTile({ id: 'A' }, decoder('A'));
assert.strictEqual(player.tick(clock.now()).busy, true);
player.setHidden(true);
assert.strictEqual(player.tick(clock.now()).busy, false, 'a hidden page never asks for ticks');
player.setHidden(false);
assert.strictEqual(player.tick(clock.now()).busy, true);
advance(1500);
assert.strictEqual(player.tick(clock.now()).busy, false);
assert.strictEqual(player.state().settled, true);
assert.strictEqual(player.state().shown.A, 6);

commitIntent(tab(28));
player.setIntent(tab(73), commit);
player.setIntent(tab(75), commit - 1);
assert.strictEqual(player.state().target.A, 28);
advance(1600);
assert.strictEqual(player.state().shown.A, 28);
assert.ok(player.state().landedGen.A > 0);
assert.ok(events.some(([name, data]) => name === 'discontinuity' && data.target === 28));
assert.ok(events.some(([name, data]) => name === 'landed' && data.id === 'A'));

const replacement = decoder('A');
player.restartTile('A', replacement);
assert.strictEqual(player.state().phase, 'loading');
commitIntent(tab(39, true));
commitIntent(tab(41, false));
assert.strictEqual(player.state().target.A, 41);
assert.strictEqual(player.state().owesFrame, true);
advance(1600);
assert.strictEqual(player.state().shown.A, 41);
assert.strictEqual(replacement.isPlaying(), false);

player.addTile({ id: 'B' }, decoder('B'));
commitIntent(tab(3, false, ['A', 'B']));
assert.strictEqual(player.state().outOfRange.B, true);
commitIntent(tab(38, false, ['A', 'B']));
advance(1600);
assert.deepStrictEqual({ ...player.state().shown }, { A: 38, B: 33 });
assert.strictEqual(player.state().outOfRange.B, false);
commitIntent(tab(38, true, ['A', 'B']), 'play');
advance(200);
assert.strictEqual(player.state().busy, true);
assert.ok(events.some(([name, data]) => name === 'intent' && data.frame > 38));
player.onEnded('A', { stopped: true });
assert.strictEqual(player.state().endReason, 'stopped');
assert.ok(events.some(([name, data]) => name === 'ended' && data.id === 'A'));

player.removeTile('B');
commitIntent(tab(50));
advance(1600);
assert.deepStrictEqual(Object.keys(player.state().shown), ['A']);

let errors = 0;
let failedTicks = 0;
const unsubscribe = player.on('error', () => errors++);
player.restartTile('A', {
  firstShown: false,
  settled: () => false,
  tick() { failedTicks++; throw Error('decoder tick failed'); },
});
assert.strictEqual(player.tick(clock.now()).busy, false, 'a paused tab rests after the replacement fails');
assert.deepStrictEqual({ ...player.state().shown }, { A: null }, 'the failed tile stays present');
assert.strictEqual(player.state().phase, 'error');
assert.strictEqual(player.state().settled, false);
assert.strictEqual(player.state().owesFrame, false);
assert.strictEqual(errors, 1);
unsubscribe();
assert.strictEqual(player.tick(clock.now()).busy, false);
assert.strictEqual(failedTicks, 1, 'ticks never return to the failed port');

player.restartTile('A', decoder('A'));
assert.strictEqual(player.state().phase, 'loading');
advance(1600);
assert.strictEqual(player.state().shown.A, 50);
assert.strictEqual(player.state().settled, true);
assert.strictEqual(player.tick(clock.now()).busy, false);

for (const pauseThrows of [false, true]) {
  commitIntent(tab(50));
  const port = decoder('A');
  player.restartTile('A', port);
  advance(1600);
  commitIntent(tab(50, true), 'play');
  assert.strictEqual(port.isPlaying(), true);

  let ticks = 0;
  let pauses = 0;
  const pause = port.pause;
  port.pause = () => {
    pauses++;
    if (pauseThrows) throw Error('decoder pause failed');
    pause();
  };
  port.tick = () => { ticks++; throw Error('playing decoder tick failed'); };

  assert.strictEqual(player.tick(clock.now()).busy, false);
  assert.strictEqual(pauses, 1, 'a failing decoder is asked to stop audio');
  if (!pauseThrows) assert.strictEqual(port.isPlaying(), false);
  assert.strictEqual(player.state().phase, 'error');
  assert.strictEqual(player.tick(clock.now()).busy, false);
  assert.strictEqual(ticks, 1, 'retirement still holds if pause throws');
}

// The loading ring keeps the loop going: a decoder that still says 'seeking' while it calls itself settled must be
// ticked again, or the ring spins until something else wakes the page.
{
  const vc = createVirtualClock();
  const ring = createPlayer({
    clock: vc, targetOf: (_t, _id, frame) => frame, sharedFrameOf: (_t, _id, frame) => frame, offsetOf: () => null,
    rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick: () => {}, log: () => {},
  });
  let phase = 'seeking';
  const port = {
    ready: true, firstShown: true, shown: 10, shownCount: 1, seekTarget: null, eof: false, gen: 1,
    currentFrame: () => 10, isPlaying: () => false, settled: () => true, playbackPhase: () => phase,
    seek() {}, pause() {}, play() {}, setRate() {}, tick() {},
  };
  ring.setIntent(Object.freeze({ frame: 10, playing: false, tiles: ['A'], clockId: 'A', fps: 30, maxFrame: 119 }), 1);
  ring.addTile({ id: 'A' }, port);
  for (let i = 0; i < 50; i++) { vc.advance(10); ring.tick(vc.now()); }
  assert.deepStrictEqual(ring.state().loading, ['A'], 'the ring shows while the decoder seeks');
  assert.strictEqual(ring.tick(vc.now()).busy, true, 'a shown ring keeps the tick loop going');
  phase = 'paused';
  assert.deepStrictEqual(ring.state().loading, [], 'the next tick clears the ring');
  assert.strictEqual(ring.tick(vc.now()).busy, false, 'and the loop rests');
  ring.dispose();
}

// A quick preview of the target is reported apart from the owed frame: `loading` (the settle signal) keeps the tile until
// the exact frame lands, `previewed` names the tiles whose stage already shows their target.
{
  const vc = createVirtualClock();
  const pv = createPlayer({
    clock: vc, targetOf: (_t, _id, frame) => frame, sharedFrameOf: (_t, _id, frame) => frame, offsetOf: () => null,
    rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick: () => {}, log: () => {},
  });
  const facts = (over) => ({
    gen: 1, ready: true, reportsPictures: true, presented: true, shown: 10, shownCount: 1, frame: 10, frames: 120,
    playing: false, phase: 'seeking', pendingSeek: true, stale: true, owesFrame: true, busy: true, waitingPicture: false,
    previewReady: false, loop: false, ...over,
  });
  const port = (f) => ({
    f, ready: true, firstShown: true, shown: 10, shownCount: 1, seekTarget: null, eof: false, gen: 1,
    portFacts() { return this.f; }, currentFrame: () => 10, isPlaying: () => false, settled: () => false,
    seek() {}, pause() {}, play() {}, setRate() {}, tick() {},
  });
  const A = port(facts({ previewReady: true }));
  const B = port(facts({}));
  pv.setIntent(Object.freeze({ frame: 10, playing: false, tiles: ['A', 'B'], clockId: 'A', fps: 30, maxFrame: 119 }), 1);
  pv.addTile({ id: 'A' }, A);
  pv.addTile({ id: 'B' }, B);
  for (let i = 0; i < 20; i++) { vc.advance(10); pv.tick(vc.now()); }
  let st = pv.state();
  assert.deepStrictEqual([st.loading, st.previewed], [['A', 'B'], ['A']], 'A previewed, B still on a stale picture');
  assert.ok(st.owesFrame && st.busy && !st.settled, 'a preview does not settle the seek');
  B.f = facts({ previewReady: true });
  st = pv.state();
  assert.deepStrictEqual([st.loading, st.previewed], [['A', 'B'], ['A', 'B']], 'both previewed: still owed');
  assert.ok(st.owesFrame && !st.settled);
  A.f = facts({ phase: 'playing', playing: true, waitingPicture: true, pendingSeek: false, stale: false });
  B.f = facts({ phase: 'loading', presented: false, shown: null, shownCount: 0 });
  st = pv.state();
  assert.deepStrictEqual([st.loading, st.previewed], [['A', 'B'], []], 'a stall and a cold load are never previewed');
  A.f = facts({ phase: 'paused', pendingSeek: false, stale: false, owesFrame: false, busy: false, previewReady: true });
  B.f = facts({ phase: 'paused', pendingSeek: false, stale: false, owesFrame: false, busy: false });
  st = pv.state();
  assert.deepStrictEqual([st.loading, st.previewed], [[], []], 'previewed only ever names owed tiles');
  pv.dispose();
}

// The actual page and controller publish the same facade state from their decoder boundary.
withPage('player-facade-boundary', { clips: [clip('A'), clip('B')], tiles: ['A', 'B'] }, (page) => {
  page.open();
  page.act('seek', 32);
  page.runUntil(() => page.player('A').currentFrame() === 32 && page.player('B').currentFrame() === 32, 2000, 'both seeks land');
  assert.deepStrictEqual({ ...page.app.playback.state().shown }, { A: 32, B: 32 });
});

withPage('player-replacement-prefs', { clips: [clip('A')] }, (page) => {
  page.open();
  page.act('rateSet', 1.5);
  page.act('loop');
  page.send({ type: 'libav', clipId: 'A', meta: { native: false } });
  const port = page.player();
  assert.strictEqual(port.firstShown, false);
  assert.deepStrictEqual([port.rate, port.loop], [1.5, true], 'the replacement inherits effective settings');
  page.act('rateSet', 2);
  page.act('loop');
  assert.deepStrictEqual([port.rate, port.loop], [2, false], 'the opening port receives the new settings');
  page.act('loop');
  assert.strictEqual(port.loop, true);
  page.act('setA');
  assert.strictEqual(port.loop, false, 'an A marker disables the decoder loop');
  page.settle();
  assert.deepStrictEqual([port.rate, port.loop], [2, false], 'landing preserves the effective settings');
});

// ---- FramePlayer on shared-clock Compare: both directions, offsets, and stalled image request (ADR 0007 Rule 3) ----
(async () => {
  const RealBlob = globalThis.Blob;
  const RealCreateBitmap = globalThis.createImageBitmap;
  globalThis.Blob = class { constructor(parts) { this.index = parts[0] && parts[0].index; } };
  globalThis.createImageBitmap = async (blob) => ({ index: Number(blob.index), width: 320, height: 180, close() {} });
  const flush = () => new Promise((r) => setImmediate(r));

  function makeFramePort(vc, frames, fps, opts = {}) {
    let stalled = false;
    const held = [];
    let port = null;
    const canvas = { width: 0, height: 0, hidden: true, getContext: () => ({ drawImage() {} }) };
    const vscode = {
      postMessage(m) {
        if (m.type !== 'frames') return;
        const deliver = () => { for (const i of m.indices) port.onFrame(i, { index: i }, m.req); };
        if (stalled) held.push(deliver);
        else vc.setTimeout(deliver, opts.delayMs ?? 20);
      },
    };
    const FP = createFramePlayer({
      canvas, vscode, clock: vc, log() {}, showMessage() {},
      getRate: () => 1, getMuted: () => true, getVolume: () => 1,
    });
    port = new FP({ frames, fps, width: 320, height: 180 }, null);
    return {
      port,
      setStalled(v) {
        stalled = v;
        if (!v) while (held.length) held.shift()();
      },
    };
  }

  async function runScenario(label, leaderIsFrames, withStall) {
    const vc = createVirtualClock();
    const fps = 30;
    const offsetB = 5;
    const makeTab = (frame, playing, tiles) => Object.freeze({ frame, playing, tiles, clockId: tiles[0], fps, maxFrame: 299 });
    const tOf = (t, id, f = t.frame) => {
      const target = id === 'B' ? f + offsetB : f;
      return target >= 0 && target < 300 ? target : null;
    };
    let cur = makeTab(0, false, ['A']);
    let seq = 0;
    const pl = createPlayer({
      clock: vc, targetOf: tOf, sharedFrameOf: (_t, _id, f) => f, offsetOf: (_t, id) => id === 'B' ? offsetB : null,
      rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A',
      scheduleTick: () => {}, log: () => {},
    });
    pl.on('intent', ({ frame }) => { cur = makeTab(frame, cur.playing, cur.tiles); pl.setIntent(cur, ++seq, 'presentation'); });
    const fac = createFakeDecoderFactory({ clock: vc, rng: () => 0, model: () => ({ openMs: 40, seekBaseMs: 30 }) });
    const makeFake = (id) => fac({ id, name: `${id}.mp4`, fps, frames: 300, width: 320, height: 180 }, null, {
      onFrame: (f) => pl.onFrame(id, f), onEnded: (info) => pl.onEnded(id, info), wake() {},
    });
    const fpA = leaderIsFrames ? makeFramePort(vc, 300, fps) : null;
    const portA = fpA ? fpA.port : makeFake('A');
    const stepMs = async (ms) => {
      for (let e = 0; e < ms; e += 16) { vc.advance(16); await flush(); pl.tick(vc.now()); await flush(); }
    };

    pl.setIntent(cur, ++seq);
    pl.addTile({ id: 'A' }, portA);
    await stepMs(400);
    cur = makeTab(cur.frame, true, ['A']);
    pl.setIntent(cur, ++seq, 'play');
    await stepMs(1200);
    assert.ok(cur.frame >= 25, `${label}: leader A plays (${cur.frame})`);

    // Add follower B while playing.
    const fpB = leaderIsFrames ? null : makeFramePort(vc, 300, fps);
    const portB = fpB ? fpB.port : makeFake('B');
    cur = makeTab(cur.frame, true, ['A', 'B']);
    pl.setIntent(cur, ++seq);
    pl.addTile({ id: 'B' }, portB);
    await stepMs(1500);
    assert.strictEqual(portB.isPlaying(), true, `${label}: follower B joined and is playing`);
    const shownA = portA.portFacts().shown;
    const shownB = portB.portFacts().shown;
    assert.ok(shownA !== null && shownB !== null && Math.abs(shownB - (shownA + offsetB)) <= 2,
      `${label}: follower B follows leader A with offset +${offsetB} (A=${shownA}, B=${shownB})`);

    if (withStall && fpB) {
      // Stall image requests for 1.2s so FramePlayer falls behind, then unstall and verify it rejoins.
      fpB.setStalled(true);
      await stepMs(1200);
      fpB.setStalled(false);
      await stepMs(1500);
      const aAfter = portA.portFacts().shown;
      const bAfter = portB.portFacts().shown;
      assert.strictEqual(portB.isPlaying(), true, `${label}: follower B rejoined after stalled image request`);
      assert.ok(aAfter !== null && bAfter !== null && Math.abs(bAfter - (aAfter + offsetB)) <= 2,
        `${label}: follower B aligned after stall recovery (A=${aAfter}, B=${bAfter})`);
    }
    portA.close();
    portB.close();
  }

  try {
    await runScenario('FramePlayer leader + Fake follower', true, false);
    await runScenario('Fake leader + FramePlayer follower', false, true);
    finish('player: commit ordering, restart, Compare, rest, events, FramePlayer sync, and page wiring passed');
  } finally {
    globalThis.Blob = RealBlob;
    globalThis.createImageBitmap = RealCreateBitmap;
  }
})().catch((e) => { console.error(e); process.exit(1); });
