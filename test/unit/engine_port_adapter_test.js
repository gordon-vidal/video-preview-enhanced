'use strict';
// EnginePortAdapter (media/playback/engine-port-adapter.ts): a position Want is acknowledged only by the picture on
// stage, as the port's committed presentation receipts name it: never a quick preview, never a receipt of an older
// decoder generation or a superseded request, and a picture already on stage only when it is the exact target. Also
// the step adjacency each decoder kind reports (decoder-port.ts stepAdjacencyOf). The answering receipt rides on the ack
// and stays in Have.landed; a picture-anchored Want seeks by clip-relative time and lands on that picture.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { EnginePortAdapter, OperationQueue, decoderPort } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoder } = require('../sim/fake-decoder');
const { createDom } = require('../host/fake-dom');
const { runTeardownContract } = require('../lib/teardown');

const controls = { playing: false, rate: 1, loop: false, follow: null, hidden: false };
const want = (gen, frame) => ({ ...controls, gen, pos: { frame, gen } });

const START_T = 10;
const ptsOf = (frame) => START_T + frame / 30;

/** A decoder the test moves by hand: its facts, its seeks, and every picture it presents as a numbered receipt. */
function handDecoder() {
  const listeners = new Set();
  let revision = 0;
  const d = {
    facts: { gen: 1, ready: true, presented: false, shown: null, shownCount: 0, op: 0, frame: 0, frames: 120, playing: false,
      phase: 'paused', pendingSeek: false, stale: false, owesFrame: false, busy: false, waitingPicture: false,
      previewReady: false, loop: false },
    info: { stepAdjacency: 'exact', startT: START_T },
    seeks: [],
    timeSeeks: [],
    steps: [],
    last: null,
    /** The picture a step or a served seek draws on flush(). */
    owed: null,
    onSeek: (_frame) => {},
    /** A step served from memory: the same decoder generation, drawn on flush(); none past the first or last picture. */
    onStep(to) { d.facts.stale = true; d.owed = to; },
    portFacts: () => ({ ...d.facts }),
    portInfo: () => d.info,
    seekFrame(frame) { d.facts.op++; d.seeks.push(frame); d.onSeek(frame); },
    seekTime(rel) { d.facts.op++; d.timeSeeks.push(rel); d.onSeek(Math.round(rel * 30)); },
    stepFrame(k) {
      d.facts.op++;
      d.steps.push(k);
      d.facts.playing = false;
      const from = d.owed ?? d.facts.shown;
      const to = Math.max(0, Math.min(d.facts.frames - 1, from + k));
      if (to === from) return false;
      d.onStep(to);
      return true;
    },
    flush() { if (d.owed === null) return; const f = d.owed; d.owed = null; d.facts.stale = false; d.present(f); },
    play() { d.facts.playing = true; },
    pause() { d.facts.playing = false; },
    setRate() {}, setLoop() {}, setHidden() {}, setFollowerMode() {},
    onPresented(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    get listeners() { return listeners.size; },
    /** Counts every picture, as the simulator's decoder does: a count alone cannot tell quick from sharp. */
    present(frame, quality = 'full', gen = d.facts.gen, pts = ptsOf(frame)) {
      Object.assign(d.facts, { shown: frame, frame, presented: true, shownCount: d.facts.shownCount + 1 });
      const receipt = Object.freeze({ pts, frame, quality, gen, revision: ++revision });
      d.last = receipt;
      for (const fn of [...listeners]) fn(receipt);
    },
    /** A cold seek: a new decoder generation, owed until a picture lands. */
    cold() { d.onSeek = () => { d.facts.gen++; d.facts.pendingSeek = true; }; },
    land(frame, quality = 'full', gen = d.facts.gen) { d.facts.pendingSeek = false; d.present(frame, quality, gen); },
  };
  return d;
}

const failed = [];
/** Runs one case; every case runs, so a red run lists each failing outcome. */
function check(name, fn) {
  try {
    fn();
  } catch (e) {
    failed.push(name);
    console.error(`FAIL ${name}: ${e.message.split('\n')[0]}`);
  }
}

function rig() {
  const d = handDecoder();
  const acks = [];
  const receipts = [];
  const a = new EnginePortAdapter(d, ({ receipt, ...e }) => {
    if (e.operation !== 'position') return;
    acks.push(e);
    receipts.push(receipt);
  });
  a.reconcile(true);
  return { d, a, acks, receipts, tick: () => a.reconcile(true) };
}

// 1. Cache hit: same decoder generation, the picture drawn on a later tick.
check('1. cache hit', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  d.onSeek = () => { d.facts.stale = true; };
  a.setWant(want(1, 11));
  tick();
  assert.deepEqual(acks, [], 'a cache hit owes its picture until it is drawn');
  d.facts.stale = false;
  d.present(11);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 11 }], 'the drawn picture acknowledges it');
  assert.equal(a.have().applied.pos, 1);
});

// 2. Cold decode: a new decoder generation; acknowledged by its landing picture, at the frame it shows.
check('2. cold decode', () => {
  const { d, a, acks, tick } = rig();
  d.present(0);
  d.cold();
  a.setWant(want(1, 40));
  tick();
  assert.deepEqual(acks, [], 'nothing while the seek is owed');
  d.land(39);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 39 }], 'the frame the receipt shows, not the one asked');
});

// 3. No redraw: the exact target already on stage, non-quick, decoder settled; not a wrong or a quick picture.
check('3. no redraw: the sharp target on stage', () => {
  const { d, a, acks } = rig();
  d.present(20, 'sharp');
  a.setWant(want(1, 20));
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 20 }], 'the sharp target on stage answers at once');
});
check('3. no redraw: a wrong picture on stage', () => {
  const { d, a, acks, tick } = rig();
  d.present(19);
  a.setWant(want(1, 20));
  tick();
  assert.deepEqual(acks, [], 'a settled decoder showing another picture does not answer');
});
check('3. no redraw: a quick target on stage', () => {
  const { d, a, acks, tick } = rig();
  d.present(20, 'quick');
  a.setWant(want(1, 20));
  tick();
  assert.deepEqual(acks, [], 'a quick preview of the target on stage does not answer');
  d.present(20, 'sharp');
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 20 }], 'its sharp replacement does');
});

// 4. Preview then sharp (or full): the quick picture never answers, the one replacing it does.
check('4. preview then sharp or full', () => {
  for (const final of ['sharp', 'full']) {
    const { d, a, acks, tick } = rig();
    d.present(0);
    d.cold();
    a.setWant(want(1, 30));
    d.land(30, 'quick');
    tick();
    tick();
    assert.deepEqual(acks, [], `a quick preview with the seek settled is no acknowledgement (${final})`);
    d.present(30, final);
    tick();
    assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 30 }], `the ${final} picture acknowledges it`);
  }
});

// 5. Late receipts: an older decoder generation, or a superseded request, never answer the active one.
check('5. late receipt of a superseded request', () => {
  const { d, a, acks, tick } = rig();
  d.present(0);
  d.cold();
  a.setWant(want(1, 10));
  const genA = d.facts.gen;
  a.setWant(want(2, 30));
  assert.ok(d.facts.gen > genA, 'the newer request seeks again');
  d.land(10, 'full', genA);
  tick();
  assert.deepEqual(acks, [], 'the superseded request\'s late picture answers nothing');
  d.land(30);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 2, frame: 30 }], 'only the active request is acknowledged');
});
check('5. late receipt of an older decoder generation', () => {
  const { d, a, acks, tick } = rig();
  d.present(0);
  d.cold();
  a.setWant(want(1, 50));
  d.land(50, 'full', d.facts.gen - 1);
  tick();
  assert.deepEqual(acks, [], 'a receipt of the decoder generation before the seek answers nothing');
});

// 6. Decode failure: the seek ends without a picture; the facts alone (even at the target) acknowledge nothing.
check('6. decode failure', () => {
  const { d, a, acks, tick } = rig();
  d.present(0);
  d.cold();
  a.setWant(want(1, 60));
  Object.assign(d.facts, { pendingSeek: false, shown: 60, frame: 60 });
  tick();
  tick();
  assert.deepEqual(acks, [], 'no committed picture, no acknowledgement');
  assert.equal(a.have().applied.pos, null);
});

// 7. Timeout: OperationQueue over the adapter retries once with a new seek, then gives up; a late picture lands nothing.
check('7. timeout', () => {
  const { d, a, tick } = rig();
  d.present(0);
  d.cold();
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, ackTimeoutMs: 100 });
  a.setWant(q.enqueue({ ...controls, pos: { frame: 70 } }, 0));
  tick();
  assert.equal(q.poll(a.have(), 50).ackedPos, null);
  const retry = q.poll(a.have(), 100);
  assert.ok(retry.retried && retry.dispatch, 'retried once');
  a.setWant(retry.dispatch);
  assert.equal(d.seeks.length, 2, 'the retry seeks again');
  assert.equal(q.poll(a.have(), 200).timedOut, true, 'then times out');
  d.land(70);
  tick();
  assert.equal(q.poll(a.have(), 300).ackedPos, null, 'a picture after the timeout lands nothing in the queue');
  assert.equal(q.landedGen, null);
});

// 8. Unsupported: an unseekable source refuses a position; a hidden want seeks nothing; invalid frames are refused;
//    a source without pictures (audio only) settles on the decoder's facts.
check('8. unseekable and invalid positions', () => {
  const d = handDecoder();
  const a = new EnginePortAdapter(d, () => {});
  a.setWant(want(1, 5));
  assert.throws(() => a.reconcile(true, false), /unavailable/, 'an unseekable source refuses a position');
  assert.throws(() => a.setWant(want(2, -1)), RangeError);
  assert.throws(() => a.setWant(want(2, 1.5)), RangeError);
});
check('8. hidden want', () => {
  const { d, a, acks, tick } = rig();
  a.setWant({ ...want(1, 5), hidden: true });
  tick();
  assert.deepEqual([d.seeks, acks], [[], []], 'a hidden tile neither seeks nor acknowledges');
});
check('8. no pictures (audio only)', () => {
  const { d, a, acks } = rig();
  d.info = { stepAdjacency: 'unavailable' };
  d.onSeek = (frame) => { d.facts.frame = frame; };
  a.setWant(want(1, 8));
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 8 }], 'no pictures: the settled position answers');
});

// Step adjacency by decoder kind.
check('step adjacency by decoder kind', () => {
  const of = decoderPort.stepAdjacencyOf;
  assert.equal(of('webcodecs', { seekable: true, video: true }), 'exact');
  assert.equal(of('wasm', { seekable: true, video: true }), 'exact');
  assert.equal(of('frames', { seekable: true, video: true }), 'exact');
  assert.equal(of('native', { seekable: true, video: true }), 'resampled');
  assert.equal(of('remote', { seekable: true, video: true }), 'resampled');
  assert.equal(of('remote', { seekable: false, video: true }), 'unavailable');
  assert.equal(of('wasm', { seekable: true, video: false }), 'unavailable');
});

check('9. the simulator\'s quick preview then sharp', () => {
  const vc = createVirtualClock();
  const p = createFakeDecoder({ clip: { id: 'A', fps: 30, frames: 300 }, openMs: 10, seekBaseMs: 30,
    quality: { quickMs: 5, sharpMs: 80 } }, () => 0, vc, { wake() {}, onFrame() {}, onEnded() {}, getMuted: () => true });
  const seen = [];
  p.onPort('ack', (e) => { if (e.operation === 'position') seen.push({ ...e, quality: p.quality }); });
  for (let i = 0; i < 20 && p.vmode === undefined; i++) { vc.advance(10); p.tick(vc.now()); }
  p.setWant(want(1, 150));
  for (let i = 0; i < 40 && !seen.length; i++) { vc.advance(10); p.tick(vc.now()); }
  p.dispose();
  assert.equal(seen.length, 1, 'acknowledged');
  assert.equal(seen[0].frame, 150);
  assert.notEqual(seen[0].quality, 'quick', 'never on the quick preview');
});

// 11. Receipt propagation: the ack carries the receipt that answered it, Have.landed keeps it until the next landing.
check('11. the answering receipt rides on the ack', () => {
  const { d, a, acks, receipts, tick } = rig();
  d.present(0);
  d.cold();
  a.setWant(want(1, 40));
  assert.equal(a.have().landed, null, 'nothing landed yet');
  d.land(40, 'quick');
  const quick = d.last;
  d.present(40, 'sharp');
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 40 }]);
  assert.equal(receipts[0], d.last, 'the sharp receipt itself, not a reconstruction');
  assert.notEqual(receipts[0], quick);
  assert.equal(a.have().landed, d.last, 'Have.landed is the same receipt');
  d.present(41);
  assert.equal(a.have().landed, receipts[0], 'a later picture does not move what landed');
  a.dispose();
  assert.equal(a.have().landed, null, 'dispose forgets it');
});
check('11. no pictures: no receipt', () => {
  const { d, a, receipts } = rig();
  d.info = { stepAdjacency: 'unavailable', startT: START_T };
  d.onSeek = (frame) => { d.facts.frame = frame; };
  a.setWant(want(1, 8));
  assert.deepEqual([receipts, a.have().landed], [[null], null]);
});

// 12. A picture anchor: clip-relative time to the decoder, answered by that picture's receipt, whatever startT is.
const anchored = (gen, frame, pts) => ({ ...controls, gen, pos: { frame, gen, anchor: { kind: 'picture', pts } } });
check('12. picture anchor seeks by time and lands on its receipt', () => {
  const { d, a, acks, receipts, tick } = rig();
  d.present(0);
  d.cold();
  a.setWant(anchored(1, 12, 12 / 30));
  assert.deepEqual([d.seeks, d.timeSeeks], [[], [12 / 30]], 'seekTime with the clip-relative PTS, never seekFrame');
  d.land(12);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 12 }]);
  assert.ok(Math.abs(receipts[0].pts - START_T - 12 / 30) < 1e-9, 'the receipt is the anchored picture');
});
check('12. picture anchor already on stage', () => {
  const { d, a, acks } = rig();
  d.present(20);
  a.setWant(anchored(1, 20, 20 / 30 + 4e-4));
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 20 }], 'within a millisecond of rounding');
});
check('12. picture anchor: the neighbour on stage does not answer', () => {
  const { d, a, acks, tick } = rig();
  d.present(19);
  a.setWant(anchored(1, 20, 20 / 30));
  tick();
  assert.deepEqual(acks, [], 'one picture off');
});
check('12. picture anchor: invalid time refused', () => {
  const d = handDecoder();
  const a = new EnginePortAdapter(d, () => {});
  assert.throws(() => a.setWant(anchored(1, 0, Number.NaN)), RangeError);
});

// 13. Relative steps: answered only by a fresh, settled, non-quick picture that is not the one stepped from, or (clamped)
//     by the picture already on stage; a retry of the same request counts from its pinned base, never twice.
const stepWant = (gen, steps, from = null, request = gen) => ({ ...controls, gen, pos: { frame: 0, gen, request, step: { steps, from } } });
check('13. a step lands on its drawn picture, with its receipt', () => {
  const { d, a, acks, receipts, tick } = rig();
  d.present(10);
  a.setWant(stepWant(1, 1));
  assert.deepEqual([d.steps, acks], [[1], []], 'stepFrame, then nothing until drawn');
  d.flush();
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 11 }]);
  assert.equal(receipts[0], d.last);
});
check('13. a quick picture or a redraw of the base never answers a step', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  a.setWant(stepWant(1, 1));
  d.facts.stale = false;
  d.present(10);
  tick();
  assert.deepEqual(acks, [], 'a redraw of the picture stepped from, same generation');
  d.present(11, 'quick');
  tick();
  assert.deepEqual(acks, [], 'a quick preview');
  d.present(11, 'sharp');
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 11 }]);
});
check('13. a late receipt of the generation before a cold step answers nothing', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  d.onStep = () => { d.facts.gen++; d.facts.pendingSeek = true; };
  a.setWant(stepWant(1, -1));
  assert.deepEqual([d.steps, d.seeks], [[-1], []], 'a step, not a seek');
  d.land(9, 'full', d.facts.gen - 1);
  tick();
  assert.deepEqual(acks, []);
  d.land(9);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 9 }]);
});
check('13. clamped at the last or first picture: the picture on stage answers, once settled and sharp', () => {
  for (const [at, k] of [[119, 1], [0, -1]]) {
    const { d, a, acks, receipts, tick } = rig();
    d.present(at, 'quick');
    a.setWant(stepWant(1, k));
    assert.deepEqual([d.steps, d.seeks, acks], [[k], [], []], `stepFrame refused, quick on stage (${at})`);
    d.present(at - k);
    tick();
    assert.deepEqual(acks, [], `another picture is not the clamped one (${at})`);
    d.present(at);
    tick();
    assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: at }], `clamped at ${at}`);
    assert.equal(receipts[0], d.last);
  }
});
check('13. a step from a base no longer on stage seeks it back first', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  const r10 = d.last;
  d.present(13);
  d.onSeek = (f) => { d.facts.stale = true; d.owed = f; };
  a.setWant(stepWant(1, 1, r10));
  assert.deepEqual([d.timeSeeks.map((t) => Math.round(t * 30)), d.steps], [[10], []], 'the base first');
  d.flush();
  tick();
  assert.deepEqual(d.steps, [1], 'then the step');
  d.flush();
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 11 }]);
});
check('13. a retry never applies the step twice', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  d.onSeek = (f) => { d.facts.stale = true; d.owed = f; };
  a.setWant(stepWant(1, 2, null, 7));
  a.setWant(stepWant(2, 2, null, 7));
  d.flush();
  tick();
  d.flush();
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 2, frame: 12 }], 'two pictures from the base, not four');
});
check('13. a retry of a step sent before any picture never steps again', () => {
  const { d, a, acks, tick } = rig();
  a.setWant(stepWant(1, 2, null, 7));
  a.setWant(stepWant(2, 2, null, 7));
  assert.deepEqual([d.steps, d.timeSeeks], [[2], []], 'no base to seek back to: the step goes on');
  d.flush();
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 2, frame: 2 }], 'answered under the retry, two pictures on');
});
check('13. rate, loop and hidden keep a step in flight', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  const w = stepWant(1, 1);
  a.setWant(w);
  a.setWant({ ...w, gen: 2, rate: 2, loop: true, hidden: true });
  a.setWant({ ...w, gen: 3, rate: 2, loop: true });
  d.flush();
  tick();
  assert.deepEqual([d.steps, acks], [[1], [{ operation: 'position', gen: 1, frame: 11 }]]);
});
check('13. a step from memory to a picture a microsecond after its base is answered by that picture', () => {
  const { d, a, acks, tick } = rig();
  // Two pictures of one nominal frame, a microsecond apart: the decoder's own times tell them apart.
  d.present(12, 'full', d.facts.gen, START_T + 0.4);
  d.onStep = () => { d.facts.stale = true; };
  a.setWant(stepWant(1, 1));
  d.facts.stale = false;
  d.present(12, 'full', d.facts.gen, START_T + 0.400001);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 12 }], 'the picture a microsecond on is a move');
});
check('13. a step from memory is never answered by its base, even redrawn by a later decode', () => {
  const { d, a, acks, tick } = rig();
  d.present(30);
  const w = stepWant(1, 1);
  a.setWant(w);
  a.setWant({ ...w, gen: 2, hidden: true });
  // Hidden before 31 was drawn; shown again, the decoder decodes 30 again under a new generation.
  Object.assign(d, { owed: null });
  Object.assign(d.facts, { stale: false, gen: d.facts.gen + 1 });
  a.setWant({ ...w, gen: 3 });
  d.present(30);
  tick();
  assert.deepEqual(acks, [], 'the picture stepped from is no landing');
  d.present(31);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 31 }], 'the stepped picture is');
});
check('13. a seek someone else asks of the decoder never answers a step: the step goes again from its base', () => {
  const { d, a, acks, tick } = rig();
  d.present(30);
  d.cold();
  a.setWant(stepWant(1, 1));
  assert.deepEqual(d.steps, [1], 'stepped from 30');
  // The X-ray strip seeks the decoder to 6 s itself.
  d.owed = null;
  d.facts.stale = false;
  d.seekTime(6);
  d.land(180);
  tick();
  assert.deepEqual(acks, [], '6 s is not one picture after 1 s');
  assert.deepEqual(d.timeSeeks.map((t) => Math.round(t * 30)), [180, 30], 'back to its base');
  d.land(30);
  tick();
  d.flush();
  tick();
  assert.deepEqual([d.steps, acks], [[1, 1], [{ operation: 'position', gen: 1, frame: 31 }]], 'then one picture on');
});
// A step that grows on its way: the same request, more pictures, under a new generation.
check('13. a grown step asks the decoder only for the difference and lands once, under its last generation', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  for (let k = 1; k <= 5; k++) a.setWant(stepWant(k, -k, null, 7));
  assert.deepEqual([d.steps, d.timeSeeks], [[-1, -1, -1, -1, -1], []], 'one more picture each time, no seek');
  d.flush();
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 5, frame: 5 }]);
});
check('13. a step grown while it decodes is answered by that same decode, not by a picture from before it', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  let cold = true;
  d.onStep = () => { if (cold) d.facts.gen++; cold = false; d.facts.pendingSeek = true; };
  a.setWant(stepWant(1, -1, null, 7));
  a.setWant(stepWant(2, -5, null, 7));
  assert.deepEqual([d.steps, d.seeks, d.timeSeeks], [[-1, -4], [], []]);
  d.land(9, 'full', d.facts.gen - 1);
  tick();
  assert.deepEqual(acks, [], 'a late picture of the generation before');
  d.land(5);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 2, frame: 5 }]);
});
check('13. a step grown past the first or last picture lands where it already goes', () => {
  for (const [from, k, end] of [[1, -1, 0], [118, 1, 119]]) {
    const { d, a, acks, tick } = rig();
    d.present(from);
    a.setWant(stepWant(1, k, null, 7));
    a.setWant(stepWant(2, 2 * k, null, 7));
    d.flush();
    tick();
    assert.deepEqual(acks, [{ operation: 'position', gen: 2, frame: end }], `from ${from}`);
  }
});
check('13. a retried grown step counts the whole step from its first base', () => {
  const { d, a, acks, tick } = rig();
  d.present(20);
  d.onSeek = (f) => { d.facts.stale = true; d.owed = f; };
  a.setWant(stepWant(1, -1, null, 7));
  a.setWant(stepWant(2, -4, null, 7));
  a.setWant(stepWant(3, -4, null, 7));
  assert.deepEqual(d.timeSeeks.map((t) => Math.round(t * 30)), [20], 'back to 20');
  for (let i = 0; i < 2; i++) { d.flush(); tick(); }
  assert.deepEqual(acks, [{ operation: 'position', gen: 3, frame: 16 }]);
});
check('13. a step grown after someone else moved the decoder goes whole from its base', () => {
  const { d, a, acks, tick } = rig();
  d.present(30);
  d.onSeek = (f) => { d.facts.stale = true; d.owed = f; };
  a.setWant(stepWant(1, -1, null, 7));
  d.seekTime(3);
  a.setWant(stepWant(2, -3, null, 7));
  for (let i = 0; i < 2; i++) { d.flush(); tick(); }
  assert.deepEqual([d.steps, acks], [[-1, -3], [{ operation: 'position', gen: 2, frame: 27 }]]);
});
check('13. invalid steps are refused', () => {
  const { a } = rig();
  for (const steps of [0, 1.5, Number.NaN]) assert.throws(() => a.setWant(stepWant(1, steps)), RangeError);
});

// 14. OperationQueue over the adapter: steps coalesce after the picture a seek actually lands on (CFR and VFR), and a
//     timed-out step retried from its immutable base moves once.
check('14. seek then +1 +1 lands two pictures after the seek\'s own picture', () => {
  for (const [what, cover] of [['CFR', (f) => f], ['VFR', (f) => f - 1]]) {
    const { d, a, acks, tick } = rig();
    d.present(0);
    d.onSeek = (f) => { d.facts.stale = true; d.owed = cover(f); };
    let g = 0;
    const q = new OperationQueue({ nextGen: () => ++g });
    const send = (w) => w && a.setWant(w);
    send(q.enqueue({ ...controls, pos: { frame: 100 } }, 0));
    send(q.enqueue({ ...controls, step: 1 }, 0));
    send(q.enqueue({ ...controls, step: 1 }, 0));
    for (let i = 0; i < 4; i++) { d.flush(); tick(); send(q.poll(a.have(), 0).dispatch); }
    assert.deepEqual(acks.map((e) => e.frame), [cover(100), cover(100) + 2], what);
    assert.equal(d.steps.join(), '2', `${what}: one coalesced step`);
  }
});
check('14. a retried step moves once', () => {
  const { d, a, acks, tick } = rig();
  d.present(10);
  d.onSeek = (f) => { d.facts.stale = true; d.owed = f; };
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, ackTimeoutMs: 100 });
  a.setWant(q.enqueue({ ...controls, step: 3 }, 0));
  const retry = q.poll(a.have(), 100);
  assert.ok(retry.retried);
  a.setWant(retry.dispatch);
  for (let i = 0; i < 3; i++) { d.flush(); tick(); }
  const res = q.poll(a.have(), 150);
  assert.deepEqual([acks.map((e) => e.frame), res.ackedPos && res.ackedPos.frame], [[13], 13]);
  assert.equal(res.ackedPos.receipt, d.last);
});

// 15. A decoder still opening keeps the latest Want: its rate, Loop and follower clock reach it at once, its
//     visibility, position and play state once it is open (an unopened engine drops a hide), each once.
check('15. a decoder still opening takes its settings at once, the rest once open', () => {
  const d = handDecoder();
  const moves = [];
  for (const k of ['setRate', 'setLoop', 'setHidden', 'setFollowerMode', 'play', 'pause']) {
    const inner = d[k];
    d[k] = (...args) => { moves.push([k, ...args]); return inner(...args); };
  }
  const acks = [];
  const a = new EnginePortAdapter(d, ({ receipt, ...e }) => acks.push(e));
  const clock = () => 0;
  const opening = { playing: true, rate: 1.5, loop: true, follow: 'A', hidden: true };
  a.setWant({ ...opening, gen: 1, pos: { frame: 4, gen: 1 } }, clock);
  assert.deepEqual(moves, [['setRate', 1.5], ['setLoop', true], ['setFollowerMode', clock]], 'settings while it opens');
  a.reconcile(false);
  a.setWant({ ...opening, rate: 2, gen: 2, pos: { frame: 8, gen: 2 } }, clock);
  a.reconcile(false);
  assert.deepEqual(moves.slice(3), [['setRate', 2]], 'only what the latest Want changed');
  assert.deepEqual([d.seeks, acks], [[], []], 'no position, no acknowledgement before it opens');
  moves.length = 0;
  a.reconcile(true);
  assert.deepEqual(moves, [['setHidden', true], ['play']], 'open: hidden, then its play state');
  assert.deepEqual([d.seeks, acks], [[], [{ operation: 'controls', gen: 2 }]], 'hidden: the controls, no position');
  moves.length = 0;
  a.setWant({ ...opening, rate: 2, hidden: false, playing: false, gen: 3, pos: { frame: 8, gen: 2 } }, clock);
  assert.deepEqual(moves, [['setHidden', false], ['pause']], 'shown: the position is sent paused');
  assert.deepEqual(d.seeks, [8], 'the latest position, once');
  d.present(8);
  a.reconcile(true);
  assert.deepEqual(acks.slice(1), [{ operation: 'position', gen: 2, frame: 8 }, { operation: 'controls', gen: 3 }]);
});

(async () => {
  // 10. Disposal mid-request: the receipt subscription ends with the adapter and a late picture acknowledges nothing.
  const dom = createDom('<!doctype html><body></body>');
  const live = new Set();
  await runTeardownContract(() => ({
    dom,
    mount: () => {
      const r = rig();
      live.add(r.d);
      return r;
    },
    open: (r) => { r.d.present(0); r.d.cold(); r.a.setWant(want(1, 90)); },
    interact: (r) => () => { r.d.land(90); r.tick(); },
    dispose: (r) => r.a.dispose(),
    effects: (r) => r.acks,
    works: (r) => { r.d.land(90); r.tick(); assert.equal(r.acks.length, 1, 'a fresh adapter still acknowledges'); },
    extra: () => [...live].filter((d) => d.listeners > 0).map((d) => `${d.listeners} receipt listener(s) left`),
  })).catch((e) => { failed.push('10. disposal mid-request'); console.error(`FAIL 10. disposal mid-request: ${e.message}`); });
  await runTeardownContract(() => ({
    dom,
    mount: () => {
      const r = rig();
      live.add(r.d);
      return r;
    },
    open: (r) => { r.d.present(10); r.a.setWant(stepWant(1, -1, null, 7)); r.a.setWant(stepWant(2, -5, null, 7)); },
    interact: (r) => () => { r.d.flush(); r.tick(); },
    dispose: (r) => r.a.dispose(),
    effects: (r) => r.acks,
    works: (r) => { r.d.flush(); r.tick(); assert.deepEqual(r.acks, [{ operation: 'position', gen: 2, frame: 5 }]); },
    extra: () => [...live].filter((d) => d.listeners > 0).map((d) => `${d.listeners} receipt listener(s) left`),
  })).catch((e) => { failed.push('16. disposal of a grown step'); console.error(`FAIL 16. disposal of a grown step: ${e.message}`); });
  assert.deepEqual(failed, [], 'every outcome holds');
  finish('engine port adapter: receipt-driven acknowledgement');
})().catch((e) => { console.error(e.message); process.exit(1); });
