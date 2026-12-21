'use strict';
// A requested export frame (media/playback/frame-landing.ts) goes through PlaybackCore as any seek: the tile's
// operation queue sends it, and the landing of that very request answers it with the receipt of the picture it put on
// stage. A seek or step the user asks afterwards never answers it: one that replaces it before it lands interrupts it
// as superseded. A frame already landed answers at once with no seek. An abort, a removed or restarted tile, a decoder
// that never acknowledges and a disposed core each interrupt it and leave no listener behind; a Compare export moves
// only the clip it names.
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

const cut = (reason) => ({ kind: 'interrupted', reason });
/** The receipt's picture, without its revision: two receipts of one picture compare equal. */
const pic = (v) => (v && v.kind === 'landed' ? { frame: v.frame, pts: v.receipt && v.receipt.pts } : v);
const ptsOf = (k) => k / 30;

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
    assert.deepEqual([got.done, pic(got.value), A.shownK], [true, { frame: 40, pts: ptsOf(40) }, 40], 'answers the frame and picture the landing put on stage');
    assert.equal(got.value.receipt.sink, A.committedPicture().sink, 'the receipt names the tile\'s own sink');
    assert.ok(r.landings.slice(before).some((e) => e.id === 'A' && e.frame === 40), 'through a core landing of A');
    assert.equal(r.pl.state().landedGen.A, r.landings.at(-1).gen, 'the queue acknowledged it');
    assert.equal(r.live, 0, 'no listener left after the answer');

    // Already there: answers at once, no seek and no new landing.
    const seeks = A.edge.filter((e) => e.op === 'seekFrame').length;
    const landed = r.landings.length;
    assert.deepEqual(pic(await landFrame(r.pl, 'A', 40, new AbortController().signal)), { frame: 40, pts: ptsOf(40) }, 'the landed frame answers at once, with its receipt');
    assert.equal(A.edge.filter((e) => e.op === 'seekFrame').length, seeks, 'no seek for the frame on stage');
    assert.equal(r.landings.length, landed, 'and no landing');

    // Aborted before and while it waits.
    const pre = new AbortController();
    pre.abort();
    assert.deepEqual(await landFrame(r.pl, 'A', 50, pre.signal), cut('aborted'), 'aborted before');
    const ac = new AbortController();
    const stopped = watch(landFrame(r.pl, 'A', 60, ac.signal));
    ac.abort();
    await flush();
    assert.deepEqual([stopped.done, stopped.value, r.live], [true, cut('aborted'), 0], 'aborted while it waits, no listener left');

    // A removed tile, then a restarted one, answer null.
    r.run(400);
    const gone = watch(landFrame(r.pl, 'A', 80, new AbortController().signal));
    r.pl.restartTile('A', r.decoder());
    await flush();
    assert.deepEqual([gone.done, gone.value, r.live], [true, cut('dropped'), 0], 'a restarted decoder: dropped');
    r.run(400);
    const removed = watch(landFrame(r.pl, 'A', 90, new AbortController().signal));
    r.pl.removeTile('A');
    await flush();
    assert.deepEqual([removed.done, removed.value, r.live], [true, cut('dropped'), 0], 'a removed tile: dropped');
    assert.deepEqual(await landFrame(r.pl, 'A', 90, new AbortController().signal), cut('dropped'), 'no tile: dropped at once');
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
    assert.deepEqual([got.done, got.value, r.live], [true, cut('dropped'), 0], 'no acknowledgement: dropped, no listener left');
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
    assert.deepEqual([got.done, got.value], [true, cut('dropped')], 'a disposed core: dropped');
  }

  // Opening: the request waits for the decoder and is then sent.
  {
    const r = rig();
    const A = r.decoder();
    r.pl.addTile({ id: 'A' }, A);
    const got = watch(landFrame(r.pl, 'A', 33, new AbortController().signal));
    r.run(800);
    await flush();
    assert.deepEqual([pic(got.value), A.shownK, r.live], [{ frame: 33, pts: ptsOf(33) }, 33, 0], 'sent once the decoder opened');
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
    assert.deepEqual([pic(got.value), onStage], [{ frame: 42, pts: ptsOf(42) }, 42], 'B lands on its own frame 42');
    assert.equal(A.edge.filter((e) => e.op === 'seekFrame').length, aSeeks, 'the clock tile is not moved');
    r.pl.dispose();
  }

  // The user moves after the export asked: on its way already, the export lands its own picture; still held behind
  // another move, a later seek replaces it and it is superseded. Never the user's 100 or 41.
  const runUntil = async (r, box, ms = 1500) => { for (let e = 0; e < ms && !box.done; e += 10) { r.run(10); await flush(); } };
  for (const [name, user] of [
    ['a seek to 100', (r) => r.commit({ frame: 100 }, 'seek')],
    ['Next', (r) => r.pl.step(1)],
  ]) {
    const r = rig();
    const A = r.decoder();
    r.pl.addTile({ id: 'A' }, A);
    r.run(300);
    const got = watch(landFrame(r.pl, 'A', 40, new AbortController().signal));
    await flush();
    user(r);
    await runUntil(r, got);
    assert.deepEqual(pic(got.value), { frame: 40, pts: ptsOf(40) }, `export 40 on its way, then ${name}: its own landing answers`);
    assert.equal(r.live, 0, `${name}: no listener left`);
    r.run(1000);
    assert.notEqual(A.shownK, 40, `${name}: the user's move then goes on`);
    r.pl.dispose();
  }
  {
    const r = rig();
    const A = r.decoder();
    r.pl.addTile({ id: 'A' }, A);
    r.run(300);
    r.commit({ frame: 200 }, 'seek');
    const got = watch(landFrame(r.pl, 'A', 40, new AbortController().signal));
    await flush();
    assert.equal(got.done, false, 'held behind the seek to 200');
    r.commit({ frame: 100 }, 'seek');
    await runUntil(r, got);
    assert.deepEqual([got.value, r.live], [cut('superseded'), 0], 'a seek to 100 replaced the held export: superseded, never 100');
    r.run(1000);
    assert.equal(A.shownK, 100, 'the user\'s seek lands');
    assert.ok(!r.landings.some((e) => e.id === 'A' && e.frame === 40), 'frame 40 was never sent');
    r.pl.dispose();
  }
  {
    const r = rig();
    const A = r.decoder();
    r.pl.addTile({ id: 'A' }, A);
    r.run(300);
    r.commit({ frame: 200 }, 'seek');
    const got = watch(landFrame(r.pl, 'A', 40, new AbortController().signal));
    await flush();
    r.pl.step(1);
    await runUntil(r, got);
    assert.deepEqual(pic(got.value), { frame: 40, pts: ptsOf(40) }, 'Next after a held export steps from it: the export still answers its own 40');
    r.run(1000);
    assert.equal(A.shownK, 41, 'and the step lands on 41 after it');
    r.pl.dispose();
  }

  finish('frame landing: requested export frames through PlaybackCore acknowledgement');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
