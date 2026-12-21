'use strict';
// PlaybackCore across a decoder replaced for the same clip (media/playback/player.ts restartTile, tile-playback.ts
// TileCourse): the movement not landed resumes on the new decoder once, from the picture confirmed last, under the
// controls asked last, whatever the new decoder does with it (answers inline, shows nothing new, is hidden, loses an
// acknowledgement, times out or cannot position), on a virtual clock.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { createPlayer } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');
const { asPort } = require('../lib/stub-port');
const { runTeardownContract } = require('../lib/teardown');
const { createDom } = require('../host/fake-dom');

const FRAMES = 300;
const ACK_MS = 500;

function rig(model = {}) {
  const vc = createVirtualClock();
  const r = { tab: Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: 30, maxFrame: FRAMES - 1 }), logs: [], rate: 1, loop: false };
  let seq = 0;
  const pl = createPlayer({
    clock: vc, targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f, offsetOf: () => null,
    rateNow: () => r.rate, effectiveLoop: () => r.loop, soundIdNow: () => 'A', scheduleTick() {},
    log: (m) => r.logs.push(m), timeouts: { ackMs: ACK_MS },
  });
  r.commit = (over, kind) => { r.tab = Object.freeze({ ...r.tab, ...over }); pl.setIntent(r.tab, ++seq, kind); };
  pl.on('intent', ({ frame }) => r.commit({ frame }, 'presentation'));
  const fac = createFakeDecoderFactory({ clock: vc, rng: () => 0, model: () => ({ openMs: 40, seekBaseMs: 200, ...model }) });
  r.decoder = () => fac({ id: 'A', name: 'a.mp4', fps: 30, frames: FRAMES, width: 640, height: 360 }, null, {
    onFrame: (f) => pl.onFrame('A', f), onEnded: (info) => pl.onEnded('A', info), wake() {},
  });
  r.run = (ms) => { for (let e = 0; e < ms; e += 10) { vc.advance(10); pl.tick(vc.now()); } };
  r.pl = pl;
  r.vc = vc;
  r.commit({});
  return r;
}

/** A decoder on picture `at` that applies every move at once: one picture per frame, each shown inline. */
function inlineDecoder(at = 0) {
  const d = asPort({
    ready: true, firstShown: true, frame: at, ops: [], playing: false, clip: { frames: FRAMES },
    currentFrame() { return this.frame; },
    shownPts() { return this.frame / 30; },
    isPlaying() { return this.playing; },
    seekTime(t) { this.ops.push(['seek', t]); this.frame = Math.round(t * 30); },
    seekFrame(f) { if (!this.stepping) this.ops.push(['seekFrame', f]); this.frame = f; },
    play() { this.ops.push(['play', this.frame]); this.playing = true; },
    pause() { this.playing = false; },
    portInfo: () => ({ kind: 'fake', startT: 0, duration: 10, fps: 30, frames: FRAMES, width: 640, height: 360, hasAudio: false, lossy: false, stepAdjacency: 'exact' }),
  });
  const step = d.stepFrame;
  d.stepFrame = (k) => {
    d.ops.push(['step', k]);
    d.stepping = true;
    try { return step(k); } finally { d.stepping = false; }
  };
  return d;
}

const isMove = (e) => e.op === 'seekFrame' || e.op === 'stepFrame' || (e.op === 'seekTime' && !e.stepping);
/**
 * Where the fake decoder `d` played from: the picture its last move before Play landed on (Play may go with a seek),
 * null when it never played. Every picture between that landing and Play is the same one.
 */
const playedFrom = (d) => {
  const play = d.edge.findIndex((e) => e.op === 'play');
  if (play < 0) return null;
  const move = d.edge.slice(0, play + 1).findLastIndex(isMove);
  const landed = d.edge.slice(move + 1).find((e) => e.ev === 'picture');
  const between = d.edge.slice(move + 1, play).filter((e) => e.ev === 'picture');
  assert.ok(between.every((e) => e.pts === landed.pts), 'nothing else shown before Play');
  return landed?.frame ?? null;
};
const movesOf = (d) => ({
  seeks: d.edge.filter((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping)).length,
  steps: d.edge.filter((e) => e.op === 'stepFrame').map((e) => e.steps),
});

/** Opens the clip, settles, then Seek 100, Next, Next, Play: nothing of it has landed yet. */
function owed(r) {
  r.pl.addTile({ id: 'A' }, r.decoder());
  r.run(300);
  r.commit({ frame: 100 }, 'seek');
  r.pl.step(1);
  r.pl.step(1);
  r.commit({ playing: true }, 'play');
}

const cases = [];
const it = (name, fn) => cases.push([name, fn]);

// ---- a restart inside 'landed' (a listener that replaces the decoder on the landing) ----

it('a restart inside the landing of the steps, Play owed: the new decoder resumes on the steps\' picture, then plays', () => {
  const r = rig();
  owed(r);
  let fresh = null;
  const off = r.pl.on('landed', ({ frame }) => {
    if (frame !== 102) return;
    off();
    fresh = r.decoder();
    r.pl.restartTile('A', fresh);
  });
  r.run(1500);
  assert.ok(fresh, 'replaced inside the landing on 102');
  assert.equal(playedFrom(fresh), 102, `plays from the confirmed 102, not the tab's frame before the pump: ${playedFrom(fresh)}`);
  assert.deepEqual(movesOf(fresh), { seeks: 1, steps: [] }, 'the confirmed picture, nothing more');
});

it('a restart inside the landing of 100, steps and Play owed: the new decoder seeks 100 once and steps +2 once', () => {
  const r = rig();
  owed(r);
  let fresh = null;
  const off = r.pl.on('landed', ({ frame }) => {
    if (frame !== 100) return;
    off();
    fresh = r.decoder();
    r.pl.restartTile('A', fresh);
  });
  r.run(1500);
  assert.equal(playedFrom(fresh), 102);
  assert.deepEqual(movesOf(fresh), { seeks: 1, steps: [2] });
});

// ---- what the new decoder does with the movement ----

it('inline success: a decoder that applies each move as it is asked resumes 100, +2, then Play, each once', () => {
  const r = rig();
  owed(r);
  const d = inlineDecoder();
  r.pl.restartTile('A', d);
  r.run(600);
  assert.deepEqual(d.ops, [['seekFrame', 100], ['step', 2], ['play', 102]]);
  assert.deepEqual([r.tab.playing, d.playing], [true, true]);
});

it('no redraw: a decoder already on the base picture lands it without a new picture, then +2 and Play, once', () => {
  const r = rig();
  r.pl.addTile({ id: 'A' }, r.decoder());
  r.run(300);
  r.commit({ frame: 0 }, 'seek');
  r.pl.step(1);
  r.pl.step(1);
  r.commit({ playing: true }, 'play');
  const d = inlineDecoder(0);
  r.pl.restartTile('A', d);
  r.run(600);
  assert.deepEqual(d.ops, [['seek', 0], ['step', 2], ['play', 2]], 'the picture the old decoder showed, by its time');
});

it('hidden while the new decoder opens, then shown: nothing moves while hidden, then 100, +2, Play once', () => {
  const r = rig();
  owed(r);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  r.pl.setHidden(true);
  r.run(1000);
  assert.deepEqual(movesOf(fresh), { seeks: 0, steps: [] }, 'no move to a hidden decoder');
  r.pl.setHidden(false);
  r.run(1500);
  assert.equal(playedFrom(fresh), 102);
  assert.deepEqual(movesOf(fresh), { seeks: 1, steps: [2] });
});

it('a lost acknowledgement: the base seek is retried once under a new generation, the steps still go once', () => {
  const r = rig();
  owed(r);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  r.vc.advance(0);
  let lost = false;
  for (let e = 0; e < 3000 && !lost; e += 10) {
    r.run(10);
    if (fresh.edge.some((x) => x.op === 'seekTime' || x.op === 'seekFrame')) { fresh.loseSeek(); lost = true; }
  }
  assert.ok(lost, 'the resumed seek went out and was lost');
  r.run(ACK_MS * 2 + 1000);
  assert.ok(r.logs.some((m) => /retrying once/.test(m)), r.logs.join('\n'));
  assert.equal(playedFrom(fresh), 102);
  const m = movesOf(fresh);
  assert.deepEqual([m.seeks, m.steps], [2, [2]], 'the seek and its one retry, the steps once');
});

it('a timeout: the seek is lost twice, the tile fails within the bound, the steps and Play never reach it', () => {
  const r = rig();
  owed(r);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  let seen = 0;
  const errors = [];
  r.pl.on('error', ({ error }) => errors.push(String(error)));
  for (let e = 0; e < 4000; e += 10) {
    r.run(10);
    const seeks = movesOf(fresh).seeks;
    if (seeks > seen) { seen = seeks; fresh.loseSeek(); }
  }
  assert.equal(r.pl.state().phase, 'error', 'failed, not waiting forever');
  assert.equal(errors.length, 1);
  assert.deepEqual(movesOf(fresh), { seeks: 2, steps: [] }, 'steps never apply to a picture their seek did not reach');
  assert.equal(fresh.edge.some((e) => e.op === 'play'), false);
});

for (const [name, change] of [['speed', (r) => { r.rate = r.rate === 1 ? 2 : 1; }], ['loop', (r) => { r.loop = !r.loop; }]]) {
  it(`a timeout with the ${name} changed every 300 ms: still the seek and one retry, failed within the bound`, () => {
    const r = rig();
    owed(r);
    const fresh = r.decoder();
    r.pl.restartTile('A', fresh);
    let seen = 0;
    let failedAt = null;
    const start = r.vc.now();
    r.pl.on('error', () => { failedAt ??= r.vc.now() - start; });
    for (let e = 10; e <= 4000; e += 10) {
      r.run(10);
      if (e % 300 === 0) { change(r); r.commit({}, 'prefs'); }
      const seeks = movesOf(fresh).seeks;
      if (seeks > seen) { seen = seeks; fresh.loseSeek(); }
    }
    assert.equal(movesOf(fresh).seeks, 2, 'no third seek');
    assert.ok(failedAt !== null && failedAt <= 2 * ACK_MS + 400, `failed within the bound, not ${failedAt} ms`);
  });
}

// ---- a seek to a label without a picture keeps the way it lands, replaced and retimed ----

for (const [way, from, land, rests] of [['forward', 20, 1, 104], ['back', 200, -1, 103]]) {
  for (const retime of [false, true]) {
    it(`a gap at 101, seek 101 ${way}, Next, Next, replaced at once${retime ? ', retimed while it opens' : ''}: lands ${land > 0 ? '+1' : '-1'}, rests on ${rests}`, () => {
      const r = rig({ gaps: [[101, 101]] });
      r.pl.addTile({ id: 'A' }, r.decoder());
      r.commit({ frame: from }, 'seek');
      r.run(600);
      r.commit({ frame: 101 }, 'seek');
      r.pl.step(1);
      r.pl.step(1);
      const fresh = r.decoder();
      r.pl.restartTile('A', fresh);
      if (retime) r.commit({ frame: 101 }, 'retime');
      r.run(1500);
      const seek = fresh.edge.find((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping));
      assert.equal(seek?.land, land, `the new decoder's seek lands ${land}: ${JSON.stringify(seek)}`);
      assert.deepEqual([r.tab.frame, fresh.currentFrame()], [rests, rests]);
    });
  }
}

// ---- a seek asked while the replacement still opens: the way comes from the request before it ----

for (const [way, mid, land, at, after2] of [['forward', 50, 1, 102, 104], ['back', 150, -1, 100, 103]]) {
  for (const then of ['paused', 'Play', 'Next, Next', 'retimed']) {
    it(`a gap at 101, seek ${mid}, replaced, seek 101 ${way} while it opens, ${then}: the new decoder's seek lands ${land > 0 ? '+1' : '-1'}`, () => {
      const r = rig({ gaps: [[101, 101]], openMs: 400, seekBaseMs: 300 });
      r.pl.addTile({ id: 'A' }, r.decoder());
      r.commit({ frame: way === 'forward' ? 20 : 200 }, 'seek');
      r.run(3000);
      r.commit({ frame: mid }, 'seek');
      r.run(20);
      const fresh = r.decoder();
      r.pl.restartTile('A', fresh);
      r.run(20);
      assert.equal(fresh.firstShown, false, 'still opening');
      r.commit({ frame: 101 }, 'seek');
      if (then === 'Play') r.commit({ playing: true }, 'play');
      if (then === 'Next, Next') { r.pl.step(1); r.pl.step(1); }
      if (then === 'retimed') r.commit({ frame: 101 }, 'retime');
      r.run(then === 'Play' ? 1200 : 3000);
      const seek = fresh.edge.find((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping));
      assert.equal(seek?.land, land, `the new decoder's seek lands ${land}: ${JSON.stringify(seek)}`);
      if (then === 'Play') assert.equal(playedFrom(fresh), at);
      else {
        const rests = then === 'Next, Next' ? after2 : at;
        assert.deepEqual([r.tab.frame, fresh.currentFrame()], [rests, rests]);
        assert.deepEqual(movesOf(fresh), { seeks: 1, steps: then === 'Next, Next' ? [2] : [] });
      }
    });
  }
}

/** The way the last seek a decoder heard lands. */
const lastSeek = (d) => d.edge.findLast((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping));

for (const replaced of [false, true]) {
  it(`a gap at 101, from 280 seek 50, seek 101 held behind it, Play${replaced ? ', replaced' : ''}: the held seek goes landing +1, plays from 102`, () => {
    const r = rig({ gaps: [[101, 101]], seekBaseMs: 400 });
    const first = r.decoder();
    r.pl.addTile({ id: 'A' }, first);
    r.commit({ frame: 280 }, 'seek');
    r.run(3000);
    r.commit({ frame: 50 }, 'seek');
    r.run(20);
    r.commit({ frame: 101 }, 'seek');
    r.commit({ playing: true }, 'play');
    r.run(20);
    let d = first;
    if (replaced) {
      d = r.decoder();
      r.pl.restartTile('A', d);
    }
    r.run(3000);
    assert.equal(lastSeek(d)?.land, 1, `the seek to 101 lands forward: ${JSON.stringify(lastSeek(d))}`);
    assert.equal(playedFrom(d), 102);
  });
}

for (const [name, change] of [['speed', (r) => { r.rate = 2; }], ['loop', (r) => { r.loop = true; }]]) {
  it(`a gap at 101, from 20 seek 101, Play, replaced, ${name} changed while it seeks, replaced: lands +1, plays from 102`, () => {
    const r = rig({ gaps: [[101, 101]], seekBaseMs: 400 });
    r.pl.addTile({ id: 'A' }, r.decoder());
    r.commit({ frame: 20 }, 'seek');
    r.run(3000);
    r.commit({ frame: 101 }, 'seek');
    r.commit({ playing: true }, 'play');
    const playing = r.decoder();
    r.pl.restartTile('A', playing);
    for (let e = 0; e < 2000 && !playing.edge.some((x) => x.op === 'play'); e += 10) r.run(10);
    assert.equal(playing.edge.some((x) => x.ev === 'picture' && x.frame > 20), false, 'its playing seek is on its way');
    change(r);
    r.commit({}, 'prefs');
    r.run(20);
    const last = r.decoder();
    r.pl.restartTile('A', last);
    r.run(3000);
    assert.equal(lastSeek(last)?.land, 1, `the seek to 101 is still owed, landing forward: ${JSON.stringify(lastSeek(last))}`);
    assert.equal(playedFrom(last), 102);
  });
}

it('a decoder without pictures to position (stepAdjacency unavailable): the moves end within the bound, none repeated', () => {
  const r = rig();
  owed(r);
  const fresh = r.decoder();
  const info = fresh.portInfo;
  fresh.portInfo = () => { const i = info(); return i && { ...i, stepAdjacency: 'unavailable' }; };
  r.pl.restartTile('A', fresh);
  r.run(3000);
  const m = movesOf(fresh);
  assert.deepEqual([m.seeks, m.steps], [1, [2]], 'one seek, the steps once');
  assert.equal(r.pl.state().phase === 'error', false);
  assert.ok(fresh.isPlaying(), 'and it plays');
});

it('a seek not landed, the replacement still counting at a provisional 35 fps: it is put on the request\'s time, not frame 100 of 35 fps', () => {
  const r = rig();
  r.pl.addTile({ id: 'A' }, r.decoder());
  r.run(300);
  r.commit({ frame: 100 }, 'seek');
  const fresh = r.decoder();
  const info = fresh.portInfo;
  fresh.frameSeekTime = (i) => (Math.max(0, i) + 0.5) / 35;
  fresh.portInfo = () => { const i = info(); return i && { ...i, fps: 35 }; };
  r.pl.restartTile('A', fresh);
  r.run(1500);
  assert.deepEqual([fresh.shownK, r.tab.frame], [100, 100]);
});

it('a replacement that steps on a resampled grid (native ffmpeg) says so, and hears the steps owed once', () => {
  const r = rig();
  owed(r);
  const fresh = r.decoder();
  const info = fresh.portInfo;
  fresh.portInfo = () => { const i = info(); return i && { ...i, stepAdjacency: 'resampled' }; };
  r.pl.restartTile('A', fresh);
  r.run(1500);
  assert.equal(fresh.portInfo().stepAdjacency, 'resampled', 'the capability is the decoder\'s to tell');
  assert.deepEqual(movesOf(fresh), { seeks: 1, steps: [2] });
  assert.equal(playedFrom(fresh), 102, 'on this clip the grid is the picture list: the same picture');
});

// ---- Play, then Pause on the first of two pictures under one number (dense VFR), then the decoder replaced ----

/** A picture half a frame after each of 60..120: two to a number, the second on its midpoint, where a seek by it lands. */
const DENSE = { dense: [[60, 120]], denseAt: 0.5 };
const firstOfPair = (t) => Number.isInteger(Math.round(t * 30 * 1e6) / 1e6) && t * 30 >= 60 && t * 30 <= 120;

/** Plays from 40 and pauses as soon as the decoder shows the first picture of a pair; returns that picture's time. */
function pauseOnFirstOfPair(r, first) {
  r.commit({ frame: 40 }, 'seek');
  r.run(600);
  r.commit({ playing: true }, 'play');
  for (let e = 0; e < 4000 && !(first.isPlaying() && firstOfPair(first.syncState().shownT)); e += 10) r.run(10);
  const at = first.syncState().shownT;
  assert.ok(firstOfPair(at), `playing reached the first picture of a pair: ${at}`);
  r.commit({ playing: false }, 'play');
  r.run(600);
  assert.equal(first.syncState().shownT, at, 'paused on it');
  return at;
}

it('Play, Pause on the first of two pictures under one number, replaced: the new decoder rests on that picture, not its sibling', () => {
  const r = rig(DENSE);
  const first = r.decoder();
  r.pl.addTile({ id: 'A' }, first);
  const at = pauseOnFirstOfPair(r, first);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  r.run(1500);
  assert.equal(fresh.syncState().shownT, at, `the same picture (${at}), not ${fresh.syncState().shownT}`);
  assert.ok(Math.abs(r.pl.committedOf('A').pts - at) < 1e-9, 'and the core confirmed it');
  assert.equal(fresh.isPlaying(), false, 'still paused');
});

it('Play, Pause on the first of a pair, Next, replaced before Next lands: the step counts from the paused picture', () => {
  const r = rig({ ...DENSE, cacheMs: 300 });
  const first = r.decoder();
  r.pl.addTile({ id: 'A' }, first);
  const at = pauseOnFirstOfPair(r, first);
  r.pl.step(1);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  r.run(1500);
  assert.equal(fresh.syncState().shownT, at + 0.5 / 30, `one picture after ${at}: ${fresh.syncState().shownT}`);
});

it('Play, Pause on the first of a pair, replaced, a seek while it opens: the seek supersedes the paused picture', () => {
  const r = rig({ ...DENSE, openMs: 400 });
  const first = r.decoder();
  r.pl.addTile({ id: 'A' }, first);
  pauseOnFirstOfPair(r, first);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  r.run(20);
  r.commit({ frame: 30 }, 'seek');
  r.run(1500);
  assert.deepEqual([r.tab.frame, fresh.currentFrame()], [30, 30]);
});

it('Play, Pause on the first of a pair, replaced twice: each replacement rests on that picture', () => {
  const r = rig(DENSE);
  const first = r.decoder();
  r.pl.addTile({ id: 'A' }, first);
  const at = pauseOnFirstOfPair(r, first);
  r.pl.restartTile('A', r.decoder());
  r.run(30);
  const last = r.decoder();
  r.pl.restartTile('A', last);
  r.run(1500);
  assert.equal(last.syncState().shownT, at);
});

it('a quick picture on stage is never the paused picture a replacement resumes', () => {
  const r = rig({ ...DENSE, quality: { quickMs: 10, sharpMs: 100000 } });
  const first = r.decoder();
  r.pl.addTile({ id: 'A' }, first);
  r.commit({ frame: 30 }, 'seek');
  r.run(600);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  r.run(600);
  assert.equal(fresh.currentFrame(), 30, 'the tab\'s request, not a provisional picture');
});

// ---- Play while a replacement opens: the paused picture lands before Play goes ----

/** Every want `d` hears: its seek ('time' for a picture's own time, 'frame' for a number), Play, and the landings before it. */
function wantsOf(d) {
  const wants = [];
  let landings = 0;
  d.onPort('ack', (e) => { if (e.operation === 'position') landings++; });
  const setWant = d.setWant;
  d.setWant = (want, clock) => {
    wants.push({ seek: want.pos ? (want.pos.anchor ? 'time' : 'frame') : null, playing: want.playing, landings });
    return setWant(want, clock);
  };
  return wants;
}

/** At rest on 100, the decoder replaced, Play while the new one opens. */
function playWhileOpening(r) {
  r.pl.addTile({ id: 'A' }, r.decoder());
  r.commit({ frame: 100 }, 'seek');
  r.run(1000);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  const wants = wantsOf(fresh);
  r.commit({ playing: true }, 'play');
  return { fresh, wants };
}
const moving = (wants) => wants.filter((w) => w.seek || w.playing);

it('at rest, replaced, Play while it opens: the seek to the paused picture goes paused, Play once it landed', () => {
  const r = rig();
  const { fresh, wants } = playWhileOpening(r);
  r.run(1500);
  assert.deepEqual(moving(wants), [
    { seek: 'time', playing: false, landings: 0 },
    { seek: null, playing: true, landings: 1 },
  ]);
  assert.equal(playedFrom(fresh), 100);
  assert.deepEqual([r.tab.playing, fresh.isPlaying()], [true, true]);
});

it('at rest, replaced, Play while it opens, Pause before the paused picture lands: it lands and never plays', () => {
  const r = rig();
  const { fresh, wants } = playWhileOpening(r);
  for (let e = 0; e < 2000 && !wants.some((w) => w.seek); e += 10) r.run(10);
  assert.equal(fresh.portFacts().pendingSeek, true, 'its seek is on its way');
  r.commit({ playing: false }, 'play');
  r.run(1500);
  assert.equal(playedFrom(fresh), null, 'never played');
  assert.deepEqual([movesOf(fresh).seeks, fresh.currentFrame()], [1, 100]);
});

it('replaced while it plays: no picture is owed, the seek to the tab\'s frame goes with Play at once', () => {
  const r = rig();
  r.pl.addTile({ id: 'A' }, r.decoder());
  r.commit({ frame: 100 }, 'seek');
  r.run(1000);
  r.commit({ playing: true }, 'play');
  r.run(300);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  const wants = wantsOf(fresh);
  r.run(1500);
  assert.deepEqual(moving(wants), [{ seek: 'frame', playing: true, landings: 0 }]);
  assert.equal(fresh.isPlaying(), true);
});

// ---- an oracle: random paused commands with replacements anywhere rest where the commands alone say ----

it('random Seek, Next, Back with replacements anywhere rest on the picture the commands alone name (seed 59)', () => {
  const op = fc.oneof(
    fc.constantFrom('next', 'back', 'replace', 'wait'),
    fc.integer({ min: 0, max: FRAMES - 1 }).map((f) => ({ seek: f })),
  );
  fc.assert(fc.property(fc.integer({ min: 0, max: FRAMES - 1 }), fc.array(op, { minLength: 1, maxLength: 12 }), (start, ops) => {
    const r = rig();
    r.commit({ frame: start }, 'seek');
    r.pl.addTile({ id: 'A' }, r.decoder());
    r.run(600);
    let want = start;
    let d = null;
    for (const o of ops) {
      if (o === 'next') { r.pl.step(1); want = Math.min(FRAMES - 1, want + 1); }
      else if (o === 'back') { r.pl.step(-1); want = Math.max(0, want - 1); }
      else if (o === 'replace') { d = r.decoder(); r.pl.restartTile('A', d); }
      else if (o === 'wait') r.run(120);
      else { r.commit({ frame: o.seek }, 'seek'); want = o.seek; }
    }
    r.run(3000);
    const shown = (d ?? null) ? d.currentFrame() : r.tab.frame;
    assert.deepEqual([r.tab.frame, shown], [want, want], `from ${start}: ${JSON.stringify(ops)}`);
    r.pl.dispose();
  }), { seed: 59, numRuns: 120 });
});

// ---- disposal mid-operation ----

/** The core disposed while a replacement opens with Seek 100, Next, Next, Play owed; late answers from both decoders. */
const teardown = () => runTeardownContract(() => ({
  dom: createDom('<div></div>'),
  mount: () => {
    const r = rig();
    r.intents = [];
    r.pl.on('intent', ({ frame }) => r.intents.push(frame));
    return r;
  },
  open: (r) => { r.old = r.decoder(); r.pl.addTile({ id: 'A' }, r.old); r.run(300); },
  interact: (r) => {
    r.commit({ frame: 100 }, 'seek');
    r.pl.step(1);
    r.pl.step(1);
    r.commit({ playing: true }, 'play');
    r.fresh = r.decoder();
    r.pl.restartTile('A', r.fresh);
    r.vc.advance(20);
    return () => {
      r.pl.onFrame('A', 250);
      r.pl.onEnded('A', { natural: true });
      r.vc.advance(1000);
      r.pl.tick(r.vc.now());
      r.pl.onFrame('A', 40);
    };
  },
  dispose: (r) => r.pl.dispose(),
  effects: (r) => ({
    intents: r.intents,
    tab: r.tab,
    heard: [r.old, r.fresh].map((d) => d?.edge.filter((e) => isMove(e) || e.op === 'play' || e.op === 'pause').length ?? 0),
  }),
  works: (r) => {
    owed(r);
    const d = r.decoder();
    r.pl.restartTile('A', d);
    r.run(1500);
    assert.equal(playedFrom(d), 102, 'a core made after a dispose resumes a replacement');
  },
}));

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try { fn(); } catch (e) { failed++; console.log(`FAIL ${name}: ${e && e.stack || e}`); }
  }
  try { await teardown(); } catch (e) { failed++; console.log(`FAIL teardown: ${e && e.stack || e}`); }
  if (failed) { console.log(`${failed} failed`); process.exit(1); }
  finish(`player resume: ${cases.length} decoder-replacement behaviours and the teardown contract`);
})();
