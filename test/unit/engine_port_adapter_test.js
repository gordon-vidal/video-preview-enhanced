'use strict';
// EnginePortAdapter (media/playback/engine-port-adapter.ts): a position Want is acknowledged only by the picture on
// stage, as the port's committed presentation receipts name it: never a quick preview, never a receipt of an older
// decoder generation or a superseded request, and a picture already on stage only when it is the exact target. Also
// the step adjacency each decoder kind reports (decoder-port.ts stepAdjacencyOf).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { EnginePortAdapter, OperationQueue, decoderPort } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoder } = require('../sim/fake-decoder');
const { createDom } = require('../host/fake-dom');
const { runTeardownContract } = require('../lib/teardown');

const controls = { playing: false, rate: 1, loop: false, follow: null, hidden: false };
const want = (gen, frame) => ({ ...controls, gen, pos: { kind: 'seek', frame, gen } });
const step = (gen, delta) => ({ ...controls, gen, pos: { kind: 'step', delta, gen } });

/** A decoder the test moves by hand: its facts, its seeks, and every picture it presents as a numbered receipt. */
function handDecoder() {
  const listeners = new Set();
  let revision = 0;
  const d = {
    facts: { gen: 1, ready: true, presented: false, shown: null, shownCount: 0, frame: 0, frames: 120, playing: false,
      phase: 'paused', pendingSeek: false, stale: false, owesFrame: false, busy: false, waitingPicture: false,
      previewReady: false, loop: false },
    info: { seekable: true, stepAdjacency: 'exact' },
    seeks: [],
    /** Seeks by presentation time, as seekTime takes them: from the clip's start. */
    times: [],
    steps: [],
    startT: 0,
    onSeek: (_frame) => {},
    /** Whether a step finds a picture that way. */
    stepsTo: true,
    /** The position gen follows the decoder's gen unless the test sets it (the decoder's own further seek). */
    portFacts: () => ({ positionGen: d.facts.gen, ...d.facts }),
    portInfo: () => d.info,
    seekFrame(frame) { d.seeks.push(frame); d.onSeek(frame); },
    seekTime(t) { d.times.push(t); d.onSeek(); },
    rel: (pts) => pts - d.startT,
    stepFrame(delta, from) { d.steps.push([delta, from]); d.onSeek(); return d.stepsTo; },
    play() { d.facts.playing = true; },
    pause() { d.facts.playing = false; },
    setRate() {}, setLoop() {}, setHidden() {}, setFollowerMode() {},
    onPresented(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    get listeners() { return listeners.size; },
    /** Counts every picture, as the simulator's decoder does: a count alone cannot tell quick from sharp. */
    present(frame, quality = 'full', gen = d.facts.gen, pts = frame / 30) {
      Object.assign(d.facts, { shown: frame, frame, presented: true, shownCount: d.facts.shownCount + 1 });
      const receipt = Object.freeze({ pts, frame, quality, gen, revision: ++revision });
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
  const a = new EnginePortAdapter(d, (e) => { if (e.operation === 'position') acks.push(e); });
  a.reconcile(true);
  return { d, a, acks, tick: () => a.reconcile(true) };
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
  assert.deepEqual(a.have().applied.pos, { gen: 1, frame: 11, rel: 11 / 30 });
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
  a.setWant(q.enqueue({ ...controls, pos: { kind: 'seek', frame: 70 } }, 0));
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

// 7b. A stalled step's retry steps again, once, from the picture it first stepped from; a change of controls alone
//     around it never steps it again.
check('7b. stalled step retry', () => {
  const { d, a, acks, tick } = rig();
  d.present(0);
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, ackTimeoutMs: 100 });
  a.setWant(q.enqueue({ ...controls, pos: { kind: 'step', delta: 1, frame: 1 } }, 0));
  tick();
  assert.deepEqual(d.steps, [[1, 0]], 'one step from the picture on stage');
  a.setWant(q.enqueue({ ...controls, rate: 2 }, 50));
  tick();
  assert.equal(d.steps.length, 1, 'a rate change alone steps nothing');
  const retry = q.poll(a.have(), 100);
  assert.ok(retry.retried && retry.dispatch, 'retried once');
  a.setWant(retry.dispatch);
  assert.deepEqual(d.steps, [[1, 0], [1, 0]], 'the retry steps again, from the same picture');
  a.setWant(q.enqueue({ ...controls, rate: 2, loop: true }, 120));
  a.setWant(q.enqueue({ ...controls, rate: 2, loop: true, playing: true }, 130));
  tick();
  assert.equal(d.steps.length, 2, 'controls after the retry step nothing');
  d.present(1);
  tick();
  assert.equal(acks.length, 1, 'the retried step is answered by its picture');
  const done = q.poll(a.have(), 140);
  assert.deepEqual(done.ackedPos, { gen: retry.dispatch.pos.gen, frame: 1, rel: 1 / 30 });
  assert.equal(q.poll(a.have(), 400).timedOut, false, 'and never times out');
});

// 8. Unsupported: an unseekable (live) source refuses a position as it is sent and still takes controls; one found
//    live after the want was sent never applies it; a hidden want seeks nothing; invalid frames are refused; a source
//    without pictures (audio only, seekable) settles on the decoder's facts.
check('8. unseekable and invalid positions', () => {
  const live = handDecoder();
  live.info = { seekable: false, stepAdjacency: 'unavailable' };
  const opened = new EnginePortAdapter(live, () => {});
  opened.reconcile(true);
  assert.throws(() => opened.setWant(want(1, 5)), /unavailable/, 'an unseekable source refuses a seek');
  assert.throws(() => opened.setWant(step(1, 1)), /unavailable/, 'and a step');
  opened.setWant({ ...controls, gen: 2, pos: null, playing: true });
  assert.equal(live.facts.playing, true, 'its controls still apply');
  assert.equal(opened.have().applied.controls, 2);
  const later = handDecoder();
  const unopened = new EnginePortAdapter(later, () => {});
  unopened.setWant(step(1, 1));
  later.info = { seekable: false, stepAdjacency: 'unavailable' };
  unopened.reconcile(true);
  assert.deepEqual([later.seeks, later.steps, unopened.have().applied], [[], [], { controls: 1, pos: null }],
    'found live after it was sent: no position applied, the controls are');
  const d = handDecoder();
  const a = new EnginePortAdapter(d, () => {});
  assert.throws(() => a.setWant(want(2, -1)), RangeError);
  assert.throws(() => a.setWant(want(2, 1.5)), RangeError);
  assert.throws(() => a.setWant(step(2, 0)), RangeError, 'a step of no pictures');
  assert.throws(() => a.setWant(step(2, 0.5)), RangeError);
});

// 11. A step moves from the committed picture's time; its own receipt answers it, though the nominal frame repeats
//     (60 fps pictures 45 and 46 share 30 fps slot 60).
check('11. a step: the receipt, never the frame label', () => {
  const { d, a, acks, tick } = rig();
  d.present(60, 'full', d.facts.gen, 2.0);
  d.onSeek = () => { d.facts.stale = true; };
  a.setWant(step(1, 1));
  tick();
  assert.deepEqual(d.steps, [[1, 2.0]], 'stepped from the picture on stage, by its time');
  assert.deepEqual(acks, [], 'the same frame label on stage is not the step');
  d.facts.stale = false;
  d.present(60, 'full', d.facts.gen, 2.0 + 1 / 60);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 60 }], 'the next picture, in the same slot');
});
check('11. a step with nowhere to go answers at once on the picture on stage', () => {
  const { d, a, acks } = rig();
  d.present(104);
  d.stepsTo = false;
  a.setWant(step(1, 1));
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 104 }], 'the last picture stays and answers');
});
check('11. a step sent again steps from the same picture, never twice', () => {
  const { d, a, acks, tick } = rig();
  d.present(10, 'full', d.facts.gen, 1.0);
  d.cold();
  const first = step(1, -5);
  a.setWant(first);
  d.present(9, 'quick', d.facts.gen, 0.9);
  a.setWant({ ...first, gen: 2 });
  tick();
  assert.deepEqual(d.steps, [[-5, 1.0]], 'the same step (its generation) is not stepped again');
  d.facts.gen++;
  tick();
  assert.deepEqual(d.steps, [[-5, 1.0], [-5, 1.0]], 'a decoder restarted under it steps again from the same picture');
  d.land(5, 'full', d.facts.gen, 0.5);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 5 }]);
});
// 11b. A step asked while playing (Play right behind it): the decoder holds it paused until its own picture answers,
//      then plays: playing on first would draw past it and answer with a later picture.
check('11b. a step asked playing plays once its picture answers', () => {
  for (const was of [false, true]) {
    const { d, a, acks, tick } = rig();
    d.present(46, 'full', d.facts.gen, 1.5);
    d.facts.playing = was;
    d.onSeek = () => { d.facts.stale = true; };
    a.setWant({ ...step(1, 2), playing: true });
    assert.deepEqual([d.steps, d.facts.playing], [[[2, 1.5]], false], `${was ? 'playing' : 'paused'}: stepped, paused`);
    tick();
    assert.equal(d.facts.playing, false, 'still paused while its picture is owed');
    d.facts.stale = false;
    d.present(48, 'full', d.facts.gen, 1.5 + 2 / 60);
    tick();
    assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 48 }], 'its own picture answers it');
    assert.equal(d.facts.playing, true, 'then it plays');
  }
});
// 11c. A step back the decoder reads again from further back (its own seek: a new decoder gen, the same position gen)
//      is that step going on, never stepped again; only its further picture answers it.
check('11c. the decoder\'s own further seek for a step is not stepped again', () => {
  const { d, a, acks, tick } = rig();
  d.present(223, 'full', d.facts.gen, 7.4);
  d.cold();
  a.setWant(step(1, -5));
  const issued = d.facts.gen;
  d.facts.gen++;
  d.facts.positionGen = issued;
  tick();
  assert.deepEqual(d.steps, [[-5, 7.4]], 'one step');
  d.land(218, 'full', issued);
  tick();
  assert.deepEqual(acks, [], 'a picture of the shallow decode answers nothing');
  d.land(218);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 218 }], 'the further decode\'s picture does');
  assert.deepEqual(d.steps, [[-5, 7.4]], 'still one step');
});
// 12. Hidden and shown before a step is drawn: the decoder re-seeks on show to the picture it had (its own resync),
//     which is not the step. The step goes again from the picture it first stepped from, cached or cold; a seek's
//     resync is that seek.
check('12. hide and show under a step', () => {
  for (const kind of ['cached', 'cold']) {
    for (const delta of [1, -1, 2, -2]) {
      const { d, a, acks, tick } = rig();
      d.present(223, 'full', d.facts.gen, 7.4);
      if (kind === 'cold') d.cold();
      else d.onSeek = () => { d.facts.stale = true; };
      const first = step(1, delta);
      a.setWant(first);
      a.setWant({ ...first, gen: 2, hidden: true });
      d.setHidden = (h) => { if (!h) { d.facts.gen++; d.facts.pendingSeek = true; d.facts.stale = true; } };
      d.cold();
      a.setWant({ ...first, gen: 3 });
      const resync = d.facts.gen - 1;
      assert.deepEqual(d.steps, [[delta, 7.4], [delta, 7.4]], `${kind} ${delta}: stepped again from the same picture`);
      d.facts.stale = false;
      d.land(223, 'full', resync);
      tick();
      assert.deepEqual(acks, [], `${kind} ${delta}: the resync's picture is not the step`);
      d.land(223 + delta);
      tick();
      assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 223 + delta }], `${kind} ${delta}`);
    }
  }
});
check('12. hide and show under a seek: the decoder\'s resync is that seek', () => {
  const { d, a, acks, tick } = rig();
  d.present(0);
  d.cold();
  const first = want(1, 40);
  a.setWant(first);
  a.setWant({ ...first, gen: 2, hidden: true });
  d.setHidden = (h) => { if (!h) { d.facts.gen++; d.facts.pendingSeek = true; } };
  a.setWant({ ...first, gen: 3 });
  assert.deepEqual(d.seeks, [40], 'no second seek');
  d.land(40);
  tick();
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 40 }]);
});
// 13. A show's resync ends with its own decoder generation: a later seek the decoder starts itself (an A–B wrap while
//     playing) is no resync, and a step under it pauses and steps at once.
check('13. a show resync while idle does not hold a later step behind an unrelated seek', () => {
  const { d, a, acks } = rig();
  d.present(50, 'full', d.facts.gen, 50 / 30);
  const idle = (gen, extra = {}) => ({ ...controls, gen, pos: null, ...extra });
  a.setWant(idle(1));
  a.setWant(idle(2, { hidden: true }));
  d.setHidden = (h) => { if (!h) { d.facts.gen++; d.facts.pendingSeek = true; } };
  a.setWant(idle(3));
  d.land(50);
  a.reconcile(true);
  a.setWant(idle(4, { playing: true }));
  assert.equal(d.facts.playing, true, 'playing');
  d.facts.gen++;
  d.facts.pendingSeek = true;
  d.onSeek = () => { d.facts.stale = true; };
  a.setWant(step(5, -1));
  assert.equal(d.facts.playing, false, 'paused at once');
  assert.deepEqual(d.steps, [[-1, 50 / 30]], 'stepped at once from the picture on stage');
  d.facts.pendingSeek = false;
  d.facts.stale = false;
  d.present(49, 'full', d.facts.gen, 49 / 30);
  a.reconcile(true);
  assert.deepEqual(acks, [{ operation: 'position', gen: 5, frame: 49 }]);
});
check('8. hidden want', () => {
  const { d, a, acks, tick } = rig();
  a.setWant({ ...want(1, 5), hidden: true });
  tick();
  assert.deepEqual([d.seeks, acks], [[], []], 'a hidden tile neither seeks nor acknowledges');
});
check('8. no pictures (audio only)', () => {
  const { d, a, acks } = rig();
  d.info = { seekable: true, stepAdjacency: 'unavailable' };
  d.onSeek = (frame) => { d.facts.frame = frame; };
  a.setWant(want(1, 8));
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 8 }], 'no pictures: the settled position answers');
});
check('8. a step with no pictures (audio only)', () => {
  const { d, a, acks } = rig();
  d.info = { seekable: true, stepAdjacency: 'unavailable' };
  d.facts.frame = 9;
  a.setWant(step(1, 1));
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 9 }], 'its settled position answers');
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

check('12. the receipt that answers a position is kept: playback drawing on cannot rewrite it', () => {
  const { d, a, acks } = rig();
  d.present(10);
  d.cold();
  a.setWant({ ...want(1, 60), playing: true });
  d.land(60);
  a.reconcile(true);
  assert.deepEqual(acks, [{ operation: 'position', gen: 1, frame: 60 }], 'answered by picture 60');
  d.present(61);
  d.present(62);
  assert.deepEqual(a.have().applied, { controls: 1, pos: { gen: 1, frame: 60, rel: 2 } }, 'the answering picture, not the later one');
  const q = new OperationQueue({ nextGen: () => 1 });
  q.enqueue({ ...controls, playing: true, pos: { kind: 'seek', frame: 60 } }, 0);
  assert.deepEqual(q.poll(a.have(), 10).ackedPos, { gen: 1, frame: 60, rel: 2 }, 'the queue lands on the receipt');
});
check('13. a position without its kind is refused, never taken for a seek', () => {
  const { d, a } = rig();
  d.present(10);
  const untagged = { frame: 1, gen: 1 };
  assert.throws(() => a.setWant({ ...controls, gen: 1, pos: untagged }), RangeError);
  assert.deepEqual([d.seeks, d.steps], [[], []], 'nothing moved');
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

check('14. a seek that names its picture goes there by its seconds from the clip start, and that picture answers it', () => {
  for (const startT of [0, 3600]) {
    const { d, a, acks } = rig();
    d.startT = startT;
    d.present(60, 'full', 1, startT + 2.0);
    d.cold();
    a.setWant({ ...controls, gen: 1, pos: { kind: 'seek', frame: 61, rel: 2.033333, gen: 1 } });
    assert.deepEqual([d.seeks, d.times], [[], [2.033333]], `start ${startT}: by time from the clip start, exactly`);
    a.reconcile(true);
    assert.deepEqual(acks, [], `start ${startT}: owed until its picture lands`);
    d.facts.pendingSeek = false;
    d.present(61, 'full', d.facts.gen, startT + 2.033333);
    a.reconcile(true);
    const pos = a.have().applied.pos;
    assert.deepEqual([pos.gen, pos.frame], [1, 61], `start ${startT}: applied`);
    assert.ok(Math.abs(pos.rel - 2.033333) < 1e-9, `start ${startT}: with its picture's seconds from the start: ${pos.rel}`);
    assert.ok(Math.abs(a.have().stage.rel - 2.033333) < 1e-9, `start ${startT}: the stage in the same seconds`);
  }
  // One decoder's picture carried to the next, whatever either's start: 0 to 3600 and 3600 to 0.
  for (const [from, to] of [[0, 3600], [3600, 0]]) {
    const old = rig();
    old.d.startT = from;
    old.d.present(61, 'full', 1, from + 2.033333);
    const rel = old.a.have().stage.rel;
    const next = rig();
    next.d.startT = to;
    next.d.present(0, 'full', 1, to);
    next.d.cold();
    next.a.setWant({ ...controls, gen: 1, pos: { kind: 'seek', frame: 61, rel, gen: 1 } });
    assert.deepEqual(next.d.times, [rel], `${from} to ${to}: sought by the same seconds`);
    next.d.facts.pendingSeek = false;
    next.d.present(61, 'full', next.d.facts.gen, to + 2.033333);
    next.a.reconcile(true);
    assert.equal(next.a.have().applied.pos?.frame, 61, `${from} to ${to}: that picture answers it`);
  }
  const { d, a } = rig();
  d.present(61, 'full', 1, 2.033333);
  a.setWant({ ...controls, gen: 1, pos: { kind: 'seek', frame: 61, rel: 2.05, gen: 1 } });
  assert.equal(a.have().applied.pos, null, 'its slot on stage, another picture: not answered');
  d.present(61, 'full', 1, 2.05);
  a.reconcile(true);
  assert.deepEqual(a.have().applied.pos, { gen: 1, frame: 61, rel: 2.05 }, 'its own picture answers it');
  const on = rig();
  on.d.present(61, 'full', 1, 2.05);
  on.a.setWant({ ...controls, gen: 1, pos: { kind: 'seek', frame: 61, rel: 2.05, gen: 1 } });
  assert.deepEqual(on.a.have().applied.pos, { gen: 1, frame: 61, rel: 2.05 }, 'already on stage: answered at once');
  for (const rel of [NaN, -1]) {
    assert.throws(() => a.setWant({ ...controls, gen: 2, pos: { kind: 'seek', frame: 1, rel, gen: 2 } }), RangeError);
  }
});

check('15. a move the decoder refuses as it is sent is not sent again: the request before it stands', () => {
  for (const persistent of [false, true]) {
    const what = persistent ? 'refused every time' : 'refused once';
    const { d, a, acks, tick } = rig();
    d.present(223);
    a.setWant(want(1, 223));
    let refusals = 0;
    d.stepFrame = (delta, from) => {
      d.steps.push([delta, from]);
      if (persistent || refusals === 0) {
        refusals++;
        throw new Error('injected: step refused');
      }
      return true;
    };
    assert.throws(() => a.setWant(step(2, 1)), /injected/);
    tick();
    tick();
    assert.equal(d.steps.length, 1, `${what}: stepFrame called once`);
    assert.deepEqual(a.have().applied.pos, { gen: 1, frame: 223, rel: 223 / 30 }, `${what}: still on 223`);
    a.setWant({ ...controls, gen: 3, pos: null, playing: true });
    assert.equal(d.facts.playing, true, `${what}: Play still works`);
    assert.equal(d.steps.length, 1, `${what}: and steps nothing`);
    assert.deepEqual(acks.map((e) => e.gen), [1], `${what}: nothing acknowledged for the refused step`);
  }
  // A listener that sends a newer want while the refused one goes out: the newer one is kept.
  const { d, a, tick } = rig();
  d.present(10);
  d.stepFrame = () => {
    d.stepFrame = () => true;
    a.setWant({ ...controls, gen: 3, pos: null, playing: true });
    throw new Error('injected: step refused');
  };
  assert.throws(() => a.setWant(step(2, 1)), /injected/);
  tick();
  assert.deepEqual([d.facts.playing, a.have().applied.controls], [true, 3], 'the want sent meanwhile stands');
});

// 16. A seek acknowledged on a slot's first picture (47, 2.0333 s) whose second (48, 2.05 s, the same slot 61) is drawn
//     after it, no new frame number: a step goes from 48, and a restart under it carries that picture, not the acked one.
check('16. a step carried across a restart goes from the picture it was sent from, not the one acknowledged', () => {
  const { d, a, tick } = rig();
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g });
  d.present(60, 'full', 1, 2.0);
  d.cold();
  const seek = q.enqueue({ ...controls, pos: { kind: 'seek', frame: 61 } }, 0);
  a.setWant(seek);
  d.facts.pendingSeek = false;
  d.present(61, 'full', d.facts.gen, 2.033333);
  tick();
  assert.deepEqual(q.poll(a.have(), 10).ackedPos, { gen: seek.pos.gen, frame: 61, rel: 2.033333 }, 'acked on 47');
  d.present(61, 'full', d.facts.gen, 2.05);
  assert.deepEqual(a.have().stage, { frame: 61, rel: 2.05 }, 'the port names 48 on stage');
  assert.equal(q.unresolved(a.have()), null, 'at rest: nothing owed');
  d.onSeek = () => { d.facts.stale = true; };
  const plus = q.enqueue({ ...controls, pos: { kind: 'step', delta: 1, frame: 62 } }, 20);
  a.setWant(plus);
  assert.deepEqual(d.steps, [[1, 2.05]], 'stepped from 48 on stage');
  assert.deepEqual(a.have().stepFrom, { gen: plus.pos.gen, frame: 61, rel: 2.05 }, 'and says so');
  assert.equal(a.have().stage, null, 'nothing settled on stage while the step decodes');
  const carried = { kind: 'seek', frame: 61, rel: 2.05, then: { delta: 1, frame: 62 } };
  assert.deepEqual(q.unresolved(a.have()), carried, 'carried from 48, never from 47 (2.033333 s)');
  d.facts.stale = false;
  d.present(62, 'full', d.facts.gen, 2.066667);
  tick();
  assert.equal(a.have().stepFrom, undefined, 'the step answered: no picture it is still sent from');
  assert.equal(q.unresolved(a.have()), null, 'applied by the port before the queue polls: nothing owed');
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
  assert.deepEqual(failed, [], 'every outcome holds');
  finish('engine port adapter: receipt-driven acknowledgement');
})().catch((e) => { console.error(e.message); process.exit(1); });
