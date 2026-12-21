'use strict';
// Play's start in PlaybackCore (media/playback/player.ts playStart), the one place that decides whether Play plays on,
// waits for the movement on its way or starts over, over the fake decoder and the real frame player
// (media/playback/frame-player.ts), on a virtual clock. The decoders play where they are told; an end that a newer
// move or a pause has made stale is heard by nobody.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createPlayer, createFramePlayer, transport } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');

const FRAMES = 300;
const LAST = FRAMES - 1;
const flush = () => new Promise((r) => setImmediate(r));

/** PlaybackCore with the tab as the page commits it: every reported frame comes back as a presentation commit. */
function core(vc) {
  const r = { tab: Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: 30, maxFrame: LAST }), ends: [] };
  let seq = 0;
  const pl = createPlayer({
    clock: vc, targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f, offsetOf: () => null,
    rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {}, log() {},
  });
  r.commit = (over, kind) => { r.tab = Object.freeze({ ...r.tab, ...over }); pl.setIntent(r.tab, ++seq, kind); };
  pl.on('intent', ({ frame }) => r.commit({ frame }, 'presentation'));
  // The session's end: it pauses and keeps the frame (media/session/SessionController.ts onEnded, action stop).
  pl.on('ended', ({ info }) => { r.ends.push(info); r.commit({ playing: false }, 'play'); });
  r.pl = pl;
  r.commit({});
  return r;
}

/** The fake decoder (test/sim/fake-decoder.js): each seek 200 ms, a step from memory `cacheMs`. */
function fakeRig(model = {}) {
  const vc = createVirtualClock();
  const r = core(vc);
  const fac = createFakeDecoderFactory({ clock: vc, rng: () => 0, model: () => ({ openMs: 40, seekBaseMs: 200, ...model }) });
  r.decoder = () => fac({ id: 'A', name: 'a.mp4', fps: 30, frames: FRAMES, width: 640, height: 360 }, null, {
    onFrame: (f) => r.pl.onFrame('A', f), onEnded: (info) => r.pl.onEnded('A', info), wake() {},
  });
  r.run = async (ms) => { for (let e = 0; e < ms; e += 10) { vc.advance(10); r.pl.tick(vc.now()); } };
  r.port = r.decoder();
  r.pl.addTile({ id: 'A' }, r.port);
  r.moves = () => r.port.edge.filter((e) => e.op === 'seekFrame' || e.op === 'stepFrame' || (e.op === 'seekTime' && !e.stepping))
    .map((e) => (e.op === 'stepFrame' ? `step ${e.steps}` : `seek ${e.op === 'seekFrame' ? e.frame : Math.round(e.t * 30)}`));
  r.plays = () => r.port.edge.filter((e) => e.op === 'play').length;
  r.playedFrom = () => playedFrom(r.port);
  r.shown = () => r.port.portFacts().shown;
  r.playing = () => r.port.isPlaying();
  return r;
}

/** The real frame player, its pictures answered 20 ms after each request; its moves are read off seekFrame. */
function framesRig() {
  const vc = createVirtualClock();
  const r = core(vc);
  const realBlob = globalThis.Blob;
  const realBitmap = globalThis.createImageBitmap;
  globalThis.Blob = class { constructor(parts) { this.index = parts[0] && parts[0].index; } };
  globalThis.createImageBitmap = async (blob) => ({ index: Number(blob.index), width: 320, height: 180, close() {} });
  let port = null;
  const vscode = {
    postMessage(m) {
      if (m.type === 'frames') vc.setTimeout(() => { for (const i of m.indices) port.onFrame(i, { index: i }, m.req); }, 20);
    },
  };
  const FP = createFramePlayer({
    canvas: { width: 0, height: 0, hidden: true, getContext: () => ({ drawImage() {} }) }, vscode, clock: vc,
    log() {}, showMessage() {}, getRate: () => 1, getMuted: () => true, getVolume: () => 1,
    onEnded: (_p, info) => r.pl.onEnded('A', info),
  });
  port = new FP({ frames: FRAMES, fps: 30, width: 320, height: 180 }, null);
  const moves = [];
  const played = [];
  let stepping = false;
  for (const k of ['seekFrame', 'stepFrame', 'play']) {
    const inner = port[k].bind(port);
    port[k] = (...a) => {
      if (k === 'play') played.push(port.portFacts().shown);
      else if (!stepping) moves.push(k === 'seekFrame' ? `seek ${a[0]}` : `step ${a[0]}`);
      stepping = k === 'stepFrame';
      try { return inner(...a); } finally { stepping = false; }
    };
  }
  r.pl.addTile({ id: 'A' }, port);
  r.port = port;
  r.run = async (ms) => { for (let e = 0; e < ms; e += 16) { vc.advance(16); await flush(); r.pl.tick(vc.now()); await flush(); } };
  r.moves = () => moves.slice();
  r.plays = () => played.length;
  r.playedFrom = () => played.slice();
  r.shown = () => port.portFacts().shown;
  r.playing = () => port.isPlaying();
  r.restore = () => { port.close(); globalThis.Blob = realBlob; globalThis.createImageBitmap = realBitmap; };
  return r;
}

/** The picture a fake decoder showed at each of its play() calls. */
const playedFrom = (d) => d.edge.flatMap((e, i) => (e.op === 'play'
  ? [d.edge.slice(0, i).findLast((x) => x.ev === 'picture')?.frame ?? null] : []));

const RIGS = { 'fake decoder': fakeRig, 'frame player': framesRig };
const cases = [];
const it = (name, fn) => cases.push([name, fn]);

/** Opens, rests on `frame` with nothing pending, and returns the moves made so far. */
async function restOn(r, frame) {
  await r.run(400);
  r.commit({ frame }, 'seek');
  await r.run(600);
  assert.equal(r.shown(), frame, `rests on ${frame}`);
  return r.moves().length;
}

for (const [rigName, make] of Object.entries(RIGS)) {
  it(`${rigName}: at the last picture, Back then Play before it lands plays on from 298, nothing goes to 0`, async () => {
    const r = make({ cacheMs: 150 });
    try {
      const before = await restOn(r, LAST);
      r.pl.step(-1);
      r.commit({ playing: true }, 'play');
      assert.equal(r.playing(), false, 'Play waits for Back');
      const frames = [];
      for (let i = 0; i < 20; i++) { await r.run(10); frames.push(r.tab.frame); }
      const moves = r.moves().slice(before);
      assert.deepEqual(moves.filter((m) => m === 'seek 0'), [], `no move to 0: ${moves}`);
      assert.ok(!frames.includes(0), `the tab never showed 0: ${[...new Set(frames)]}`);
      assert.deepEqual(r.playedFrom(), [298], 'plays once, from where Back landed');
      assert.ok(frames.includes(298), `the tab followed Back: ${[...new Set(frames)]}`);
    } finally { r.restore?.(); }
  });

  it(`${rigName}: at the last picture, Back then Play after it landed plays on from 298`, async () => {
    const r = make();
    try {
      const before = await restOn(r, LAST);
      r.pl.step(-1);
      await r.run(400);
      assert.equal(r.shown(), 298);
      r.commit({ playing: true }, 'play');
      await r.run(30);
      assert.deepEqual(r.moves().slice(before), ['step -1']);
      assert.deepEqual(r.playedFrom(), [298], 'plays once, from 298');
    } finally { r.restore?.(); }
  });

  it(`${rigName}: a natural end, then Play with nothing between, starts over at 0 once`, async () => {
    const r = make();
    try {
      await restOn(r, 280);
      r.commit({ playing: true }, 'play');
      await r.run(1200);
      assert.deepEqual(r.ends.map((e) => e.natural), [true], 'one natural end');
      assert.equal(r.tab.frame, LAST);
      const before = r.moves().length;
      r.commit({ playing: true }, 'play');
      await r.run(300);
      assert.deepEqual(r.moves().slice(before), ['seek 0'], 'one move, to 0');
      assert.ok(r.playing() && r.tab.frame > 0 && r.tab.frame < 30, `plays from the start: ${r.tab.frame}`);
    } finally { r.restore?.(); }
  });

  it(`${rigName}: an explicit seek to the end, then Play, starts over at 0 once`, async () => {
    const r = make();
    try {
      const before = await restOn(r, LAST);
      r.commit({ playing: true }, 'play');
      await r.run(300);
      assert.deepEqual(r.moves().slice(before), ['seek 0']);
      assert.ok(r.playing() && r.tab.frame < 30, `plays from the start: ${r.tab.frame}`);
    } finally { r.restore?.(); }
  });

  it(`${rigName}: an end delivered after the seek away is stale: nobody hears it and Play plays on from the seek`, async () => {
    const r = make();
    try {
      await restOn(r, 280);
      r.commit({ playing: true }, 'play');
      await r.run(100);
      r.commit({ frame: 100 }, 'seek');
      r.pl.onEnded('A', { natural: true, reason: 'natural' });
      assert.deepEqual(r.ends, [], 'a seek on its way: not heard');
      await r.run(400);
      r.commit({ playing: false }, 'play');
      await r.run(100);
      const at = r.tab.frame;
      r.pl.onEnded('A', { natural: true, reason: 'natural' });
      assert.deepEqual(r.ends, [], 'paused: not heard');
      const before = r.moves().length;
      r.commit({ playing: true }, 'play');
      await r.run(100);
      assert.deepEqual(r.moves().slice(before), [], 'Play started over after a stale end');
      assert.ok(r.playing() && r.tab.frame >= at, `plays on from ${at}: ${r.tab.frame}`);
    } finally { r.restore?.(); }
  });
}

it('fake decoder: seek 100, Next, Next, Play, Pause before the last landing rests paused on 102 and never plays', async () => {
  const r = fakeRig();
  await restOn(r, 0);
  const plays = r.plays();
  r.commit({ frame: 100 }, 'seek');
  r.pl.step(1);
  r.pl.step(1);
  r.commit({ playing: true }, 'play');
  await r.run(100);
  r.commit({ playing: false }, 'play');
  await r.run(800);
  assert.deepEqual([r.tab.frame, r.shown(), r.playing()], [102, 102, false]);
  assert.equal(r.plays(), plays, 'never played');
});

it('fake decoder: a stop short of the end, then Play, plays on from where it stopped', async () => {
  const r = fakeRig({ dataEndsAt: 200 });
  await restOn(r, 180);
  r.commit({ playing: true }, 'play');
  await r.run(1200);
  assert.deepEqual(r.ends.map((e) => transport.reportedReason(e)), ['stopped']);
  const stoppedAt = r.tab.frame;
  assert.ok(stoppedAt >= 195 && stoppedAt < 200, `stopped at ${stoppedAt}`);
  const before = r.moves().length;
  r.commit({ playing: true }, 'play');
  await r.run(50);
  assert.deepEqual(r.moves().slice(before), [`seek ${stoppedAt}`], 'one move, to where it stopped');
});

it('fake decoder: three decode errors at one spot, then Play, tries again where it failed, never from 0', async () => {
  const r = fakeRig({ errorsAt: [{ frame: 150, tries: 3 }] });
  await restOn(r, 120);
  r.commit({ playing: true }, 'play');
  await r.run(1500);
  assert.deepEqual(r.ends.map((e) => transport.reportedReason(e)), ['error']);
  const failedAt = r.tab.frame;
  assert.ok(failedAt >= 140 && failedAt < 150, `failed at ${failedAt}`);
  const before = r.moves().length;
  r.commit({ playing: true }, 'play');
  await r.run(50);
  assert.deepEqual(r.moves().slice(before), [`seek ${failedAt}`], 'one move, to where it failed');
});

it('fake decoder: a paused seek that fails, then Play, tries the seek\'s target again, not the picture before it', async () => {
  const r = fakeRig();
  await restOn(r, 30);
  r.commit({ frame: 90 }, 'seek');
  await r.run(50);
  assert.equal(r.shown(), 30, 'the seek to 90 is still on its way');
  r.pl.onEnded('A', { reason: 'error', natural: false, stopped: true });
  const before = r.moves().length;
  const frames = [];
  r.pl.on('intent', ({ frame }) => frames.push(frame));
  r.commit({ playing: true }, 'play');
  await r.run(50);
  assert.deepEqual(r.moves().slice(before), ['seek 90'], 'one move, to the failed target');
  assert.deepEqual(frames.filter((f) => f < 90), [], `the tab went back before the target: ${frames}`);
  assert.ok(r.tab.frame >= 90, `plays from 90: ${r.tab.frame}`);
});

it('fake decoder: a paused seek that fails, then a seek elsewhere, then Play, plays from the new seek', async () => {
  const r = fakeRig();
  await restOn(r, 30);
  r.commit({ frame: 90 }, 'seek');
  await r.run(50);
  r.pl.onEnded('A', { reason: 'error', natural: false, stopped: true });
  const before = r.moves().length;
  r.commit({ frame: 120 }, 'seek');
  const frames = [];
  r.pl.on('intent', ({ frame }) => frames.push(frame));
  r.commit({ playing: true }, 'play');
  await r.run(400);
  assert.deepEqual(r.moves().slice(before), ['seek 120'], 'only the new seek');
  assert.deepEqual(frames.filter((f) => f < 120), [], `the tab went back before 120: ${frames}`);
  assert.ok(r.playing() && r.tab.frame > 120, `plays on from 120: ${r.tab.frame}`);
});

// ---- two pictures under the last frame number (dense VFR): the first of them is not the end ----

/** The last label holds two pictures, the second 3/4 of a frame after the first. */
const DENSE_END = { dense: [[290, LAST]] };
const FIRST_OF_LAST = LAST / 30;
const SECOND_OF_LAST = (LAST + 0.75) / 30;
const pts = (r) => r.port.syncState().shownT;

it('fake decoder: paused on the first of two pictures under the last number, Play plays on to the second, not from 0', async () => {
  const r = fakeRig(DENSE_END);
  const before = await restOn(r, LAST);
  assert.equal(pts(r), FIRST_OF_LAST, 'rests on the first picture of the last number');
  // Once it decoded ahead: before then no later picture is known, and Play starts over as at any last number.
  await r.run(400);
  assert.equal(r.port.portFacts().laterPicture, true, 'the second picture is decoded');
  r.commit({ playing: true }, 'play');
  await r.run(600);
  assert.deepEqual(r.moves().slice(before), [], 'Play moved nowhere');
  assert.deepEqual(r.playedFrom(), [LAST], 'plays once, from the first picture of the last number');
  assert.equal(pts(r), SECOND_OF_LAST, 'played on to the second picture');
  assert.deepEqual(r.ends.map((e) => transport.reportedReason(e)), ['natural'], 'and ended there');
});

it('fake decoder: stepped onto the second of two pictures under the last number, Play starts over at 0 once', async () => {
  const r = fakeRig(DENSE_END);
  await restOn(r, LAST);
  r.pl.step(1);
  await r.run(400);
  assert.equal(pts(r), SECOND_OF_LAST, 'the step lands on the last picture');
  const before = r.moves().length;
  r.commit({ playing: true }, 'play');
  await r.run(300);
  assert.deepEqual(r.moves().slice(before), ['seek 0'], 'one move, to 0');
  assert.ok(r.playing() && r.tab.frame < 30, `plays from the start: ${r.tab.frame}`);
});

it('fake decoder: a natural end on the second of two pictures under the last number, Play starts over at 0 once', async () => {
  const r = fakeRig(DENSE_END);
  await restOn(r, 280);
  r.commit({ playing: true }, 'play');
  await r.run(1200);
  assert.deepEqual(r.ends.map((e) => e.natural), [true], 'one natural end');
  assert.equal(pts(r), SECOND_OF_LAST, 'ended on the last picture');
  const before = r.moves().length;
  r.commit({ playing: true }, 'play');
  await r.run(300);
  assert.deepEqual(r.moves().slice(before), ['seek 0'], 'one move, to 0');
});

for (const [on, steps, from] of [['first', 0, FIRST_OF_LAST], ['second', 1, 0]]) {
  it(`fake decoder: on the ${on} of two pictures under the last number, replaced, Play while it opens: plays ${from ? 'on' : 'from 0'}`, async () => {
    const r = fakeRig(DENSE_END);
    await restOn(r, LAST);
    if (steps) r.pl.step(steps);
    await r.run(400);
    assert.equal(pts(r), steps ? SECOND_OF_LAST : FIRST_OF_LAST);
    const fresh = r.decoder();
    r.pl.restartTile('A', fresh);
    r.port = fresh;
    r.commit({ playing: true }, 'play');
    await r.run(600);
    const seeks = fresh.edge.filter((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping));
    assert.deepEqual(seeks.map((e) => e.t), [from], `the new decoder is put on ${from} s once`);
    assert.equal(r.plays(), 1, 'and plays');
    if (from) assert.equal(pts(r), SECOND_OF_LAST, 'on to the second picture');
  });
}

it('fake decoder: at the last picture, Back, Play, then the decoder replaced while it waits: the new one plays on from 298', async () => {
  const r = fakeRig({ cacheMs: 150 });
  await restOn(r, LAST);
  r.pl.step(-1);
  r.commit({ playing: true }, 'play');
  await r.run(20);
  const fresh = r.decoder();
  r.pl.restartTile('A', fresh);
  r.port = fresh;
  await r.run(800);
  const moves = fresh.edge.filter((e) => e.op === 'seekFrame' || e.op === 'stepFrame' || (e.op === 'seekTime' && !e.stepping));
  assert.ok(!moves.some((e) => (e.op === 'seekFrame' && e.frame === 0) || (e.op === 'seekTime' && e.t === 0)),
    `no move to 0: ${JSON.stringify(moves)}`);
  assert.deepEqual(playedFrom(fresh), [298], 'the new decoder plays once, from 298');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}\n${e.stack}`);
    }
  }
  if (failed) { console.log(`${failed} of ${cases.length} failed`); process.exit(1); }
  finish(`player play start: ${cases.length} passed`);
})();
