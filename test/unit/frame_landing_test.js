'use strict';
// A requested export frame (media/playback/frame-landing.ts) goes through PlaybackCore as any seek: the tile's
// operation queue sends it, and the 'landed' that leaves nothing pending is its answer. A frame already landed answers
// at once with no seek. An abort, a removed or restarted tile, a decoder that never acknowledges and a disposed core
// each answer null and leave no listener behind; a Compare export moves only the clip it names.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createPlayer, landFrame } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');

const FRAMES = 300;

function rig(tiles = ['A'], timeouts) {
  const vc = createVirtualClock();
  const r = { tab: Object.freeze({ frame: 0, playing: false, tiles, clockId: tiles[0], fps: 30, maxFrame: FRAMES - 1 }) };
  let seq = 0;
  const pl = createPlayer({
    clock: vc, targetOf: (t, id, f = t.frame) => (id === 'B' ? (f - 5 >= 0 ? f - 5 : null) : f),
    sharedFrameOf: (_t, _id, f) => f, offsetOf: (_t, id) => (id === 'B' ? -5 : null),
    rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
    log: (m) => r.logs.push(m), timeouts,
  });
  r.logs = [];
  // Counts the core's live subscriptions: every waiter must take its own away.
  r.live = 0;
  const on = pl.on;
  pl.on = (name, cb) => {
    const off = on(name, cb);
    r.live++;
    let done = false;
    return () => { if (!done) { done = true; r.live--; } off(); };
  };
  r.commit = (over, kind) => { r.tab = Object.freeze({ ...r.tab, ...over }); pl.setIntent(r.tab, ++seq, kind); };
  r.commit({});
  const fac = createFakeDecoderFactory({ clock: vc, rng: () => 0, model: () => ({ openMs: 40, seekBaseMs: 30 }) });
  r.decoder = (id = 'A') => fac({ id, name: `${id}.mp4`, fps: 30, frames: FRAMES, width: 640, height: 360 }, null, {
    onFrame: (f) => pl.onFrame(id, f), onEnded: (info) => pl.onEnded(id, info), wake() {},
  });
  r.run = (ms) => { for (let e = 0; e < ms; e += 10) { vc.advance(10); pl.tick(vc.now()); } };
  r.pl = pl;
  r.landings = [];
  on('landed', (e) => r.landings.push(e));
  return r;
}

/** Settles a promise's answer into `box` so a virtual-clock loop can look at it. */
const watch = (p) => { const box = { done: false, value: undefined }; p.then((v) => { box.done = true; box.value = v; }); return box; };
const flush = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
  // Single clip: the request is sent by the core and answered by its landing.
  {
    const r = rig();
    const A = r.decoder();
    r.pl.addTile({ id: 'A' }, A);
    r.run(300);
    const before = r.landings.length;
    const got = watch(landFrame(r.pl, 'A', 40, new AbortController().signal));
    await flush();
    assert.equal(got.done, false, 'nothing answers before the decoder lands');
    r.run(400);
    await flush();
    assert.deepEqual([got.done, got.value, A.shownK], [true, 40, 40], 'answers the frame the landing put on stage');
    assert.ok(r.landings.slice(before).some((e) => e.id === 'A' && e.frame === 40), 'through a core landing of A');
    assert.equal(r.pl.state().landedGen.A, r.landings.at(-1).gen, 'the queue acknowledged it');
    assert.equal(r.live, 0, 'no listener left after the answer');

    // Already there: answers at once, no seek and no new landing.
    const seeks = A.edge.filter((e) => e.op === 'seekFrame').length;
    const landed = r.landings.length;
    assert.equal(await landFrame(r.pl, 'A', 40, new AbortController().signal), 40, 'the landed frame answers at once');
    assert.equal(A.edge.filter((e) => e.op === 'seekFrame').length, seeks, 'no seek for the frame on stage');
    assert.equal(r.landings.length, landed, 'and no landing');

    // Aborted before and while it waits.
    const pre = new AbortController();
    pre.abort();
    assert.equal(await landFrame(r.pl, 'A', 50, pre.signal), null, 'aborted before: null');
    const ac = new AbortController();
    const cut = watch(landFrame(r.pl, 'A', 60, ac.signal));
    ac.abort();
    await flush();
    assert.deepEqual([cut.done, cut.value, r.live], [true, null, 0], 'aborted while it waits: null, no listener left');

    // A removed tile, then a restarted one, answer null.
    r.run(400);
    const gone = watch(landFrame(r.pl, 'A', 80, new AbortController().signal));
    r.pl.restartTile('A', r.decoder());
    await flush();
    assert.deepEqual([gone.done, gone.value, r.live], [true, null, 0], 'a restarted decoder: null');
    r.run(400);
    const removed = watch(landFrame(r.pl, 'A', 90, new AbortController().signal));
    r.pl.removeTile('A');
    await flush();
    assert.deepEqual([removed.done, removed.value, r.live], [true, null, 0], 'a removed tile: null');
    assert.equal(await landFrame(r.pl, 'A', 90, new AbortController().signal), null, 'no tile: null at once');
    r.pl.dispose();
  }

  // A decoder that never acknowledges: the core's ack timeout fails the tile and the request answers null.
  {
    const r = rig(['A'], { ackMs: 200 });
    const A = r.decoder();
    r.pl.addTile({ id: 'A' }, A);
    r.run(300);
    A.setWant = () => {};
    const got = watch(landFrame(r.pl, 'A', 70, new AbortController().signal));
    r.run(1000);
    await flush();
    assert.deepEqual([got.done, got.value, r.live], [true, null, 0], 'no acknowledgement: null, no listener left');
    r.pl.dispose();
  }

  // Disposed mid-wait: null.
  {
    const r = rig();
    r.pl.addTile({ id: 'A' }, r.decoder());
    r.run(300);
    const got = watch(landFrame(r.pl, 'A', 20, new AbortController().signal));
    r.pl.dispose();
    await flush();
    assert.deepEqual([got.done, got.value], [true, null], 'a disposed core: null');
  }

  // Opening: the request waits for the decoder and is then sent.
  {
    const r = rig();
    const A = r.decoder();
    r.pl.addTile({ id: 'A' }, A);
    const got = watch(landFrame(r.pl, 'A', 33, new AbortController().signal));
    r.run(800);
    await flush();
    assert.deepEqual([got.value, A.shownK, r.live], [33, 33, 0], 'sent once the decoder opened');
    r.pl.dispose();
  }

  // Compare: the export moves only the clip it names, on its own frame numbers.
  {
    const r = rig(['A', 'B']);
    const A = r.decoder('A');
    const B = r.decoder('B');
    r.pl.addTile({ id: 'A' }, A);
    r.pl.addTile({ id: 'B' }, B);
    r.commit({ frame: 20 });
    r.run(600);
    assert.deepEqual([A.shownK, B.shownK], [20, 15], 'the group at rest');
    const aSeeks = A.edge.filter((e) => e.op === 'seekFrame').length;
    // The page snapshots on the answer, before the next tick: what B shows then is the export's picture.
    let onStage = null;
    const got = watch(landFrame(r.pl, 'B', 42, new AbortController().signal).then((f) => { onStage = B.shownK; return f; }));
    for (let ms = 0; ms < 400 && !got.done; ms += 10) { r.run(10); await flush(); }
    assert.deepEqual([got.value, onStage], [42, 42], 'B lands on its own frame 42');
    assert.equal(A.edge.filter((e) => e.op === 'seekFrame').length, aSeeks, 'the clock tile is not moved');
    r.pl.dispose();
  }

  finish('frame landing: requested export frames through PlaybackCore acknowledgement');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
