'use strict';
// OperationQueue & ADR 0007 Rule 4 bounded waiting-state exits (media/playback/operation-queue.ts, player.ts).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { OperationQueue, createPlayer } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');

const baseControls = { playing: false, rate: 1, loop: false, follow: null, hidden: false };
/** `pos`: the generation the decoder applied, answered by the picture `answer` (else the one shown). */
const haveOf = (pos, controls, shown = 0, answer = { frame: shown }) => ({
  facts: {
    gen: 1, ready: true, presented: true, shown, shownCount: 1, frame: shown, frames: 120,
    playing: false, phase: 'paused', pendingSeek: false, stale: false, owesFrame: false, busy: false,
    waitingPicture: false, previewReady: false, loop: false,
  },
  applied: { controls, pos: pos === null ? null : { gen: pos, ...answer } },
});

// ---- OperationQueue: requested vs acknowledged gen, coalescing, masking, ack timeout ----
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const w1 = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 10 } }, 0);
  assert.ok(w1 && w1.pos && w1.pos.frame === 10 && w1.pos.gen === 1);
  assert.equal(q.maskedTarget(), 10, 'masked to requested frame before ack');
  assert.equal(q.landedGen, null, 'landedGen stays null before matching ack');

  // Even if decoder looks settled on frame 10, without matching applied.pos gen it does NOT land.
  const noAck = q.poll(haveOf(null, null, 10), 100);
  assert.equal(noAck.ackedPos, null, 'settled decoder without matching pos gen does not ack');
  assert.equal(q.landedGen, null);

  // Newer paused seeks while in flight are coalesced (latest wins).
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 20 } }, 200), null, 'held while paused seek in flight');
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 30 } }, 300), null, 'latest wins');
  assert.equal(q.maskedTarget(), 30, 'masking shows newest requested target immediately');

  // Matching ack for gen 1 lands gen 1 and immediately dispatches coalesced frame 30.
  const landed1 = q.poll(haveOf(w1.pos.gen, w1.gen, 10), 400);
  assert.deepEqual(landed1.ackedPos, { gen: 1, frame: 10 });
  assert.ok(landed1.dispatch && landed1.dispatch.pos && landed1.dispatch.pos.frame === 30);
  assert.equal(q.landedGen, 1);
  assert.equal(q.maskedTarget(), 30);

  // Missing ack for frame 30: retries once after ackTimeoutMs, then reports timedOut.
  const retry = q.poll(haveOf(w1.pos.gen, w1.gen, 10), 5400);
  assert.equal(retry.retried, true, 'retries once on ack timeout');
  assert.ok(retry.dispatch && retry.dispatch.pos && retry.dispatch.pos.frame === 30);
  assert.equal(retry.timedOut, false);
  const fail = q.poll(haveOf(w1.pos.gen, w1.gen, 10), 10400);
  assert.equal(fail.timedOut, true, 'times out after retry');
  q.dispose();
}

// ---- Steps: one accumulator, relative to the picture the position before them lands on ----
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 100, ackTimeoutMs: 5000 });
  const seek = (frame) => ({ ...baseControls, pos: { kind: 'seek', frame } });
  const step = (delta, frame) => ({ ...baseControls, pos: { kind: 'step', delta, frame } });
  // 0 shown, seek 100, then +1 +1 while it decodes: one step of 2 from the picture the seek lands on.
  const s100 = q.enqueue(seek(100), 0);
  assert.equal(q.enqueue(step(1, 101), 10), null, 'a step waits for the seek it follows');
  assert.equal(q.enqueue(step(1, 102), 20), null);
  assert.equal(q.maskedTarget(), 102, 'the bar shows where the steps are expected');
  assert.equal(q.poll(haveOf(null, s100.gen, 0), 500).dispatch, null, 'a held step never expires into a guess');
  const after = q.poll(haveOf(s100.pos.gen, s100.gen, 100), 600);
  assert.deepEqual(after.dispatch.pos, { kind: 'step', delta: 2, gen: after.dispatch.gen }, 'two pictures from 100');
  // Reversal: +2 -2 while that step is under way adds up to no move at all: nothing held, nothing sent after it, and
  // the step under way is never replaced by an empty position.
  q.enqueue(step(2, 104), 610);
  assert.equal(q.enqueue(step(-2, 102), 620), null, '+2 -2: nothing to send');
  assert.equal(q.holdsStep, false);
  assert.equal(q.poll(haveOf(null, after.dispatch.gen, 100), 625).dispatch, null, 'the step under way stays');
  assert.equal(q.lastRequestedFrame, 102, 'its slot');
  const none = q.poll(haveOf(after.dispatch.pos.gen, after.dispatch.gen, 102), 630);
  assert.equal(none.dispatch, null, 'it lands, nothing after it');
  // A seek supersedes held steps; steps after a held seek wait for its landing too.
  const s10 = q.enqueue({ ...seek(10), pos: { kind: 'seek', frame: 10, now: true } }, 700);
  q.enqueue(step(1, 11), 710);
  q.enqueue(seek(50), 720);
  q.enqueue(step(-1, 49), 730);
  const s50 = q.poll(haveOf(s10.pos.gen, s10.gen, 10), 740).dispatch;
  assert.deepEqual(s50.pos, { kind: 'seek', frame: 50, gen: s50.gen }, 'the newer seek, not the step before it');
  assert.equal(q.poll(haveOf(s10.pos.gen, s50.gen, 10), 750).dispatch, null, 'its step waits for it to land');
  const back = q.poll(haveOf(s50.pos.gen, s50.gen, 50), 760).dispatch;
  assert.deepEqual(back.pos, { kind: 'step', delta: -1, gen: back.gen }, 'then one picture back from it');
  // An unanswered step is sent again as itself: same generation, so the decoder never steps it twice.
  const retry = q.poll(haveOf(s50.pos.gen, back.gen, 50), 6000);
  assert.ok(retry.retried && retry.dispatch.gen !== back.gen);
  assert.deepEqual(retry.dispatch.pos, { ...back.pos, attempt: 1 }, 'the same step, not a new one, sent again');
  q.dispose();
}

// +1 -1 behind a seek in flight hold no step: Play plays at once instead of waiting paused for the landing.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const s = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 40 } }, 0);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 41 } }, 10);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: -1, frame: 40 } }, 20);
  assert.equal(q.holdsStep, false, 'a step of no pictures is no held step');
  assert.equal(q.heldSeek, null, 'nor a held seek');
  const play = q.enqueue({ ...baseControls, playing: true }, 30);
  assert.equal(play && play.playing, true, 'Play plays now');
  assert.equal(play.pos && play.pos.gen, s.pos.gen, 'over the same seek');
  assert.equal(q.poll(haveOf(null, play.gen, 0), 40).dispatch, null, 'nothing replaces it while it decodes');
  q.dispose();
}

// A step under way, then +1 -1 and Play: Play goes over that step (its generation), never a seek to its slot.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const s = q.enqueue({ ...baseControls, pos: { kind: 'step', delta: -5, frame: 201 } }, 0);
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 202 } }, 10), null);
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'step', delta: -1, frame: 201 } }, 20), null);
  assert.deepEqual([q.heldSeek, q.holdsStep, q.lastRequestedFrame], [null, false, 201], 'nothing held; its slot');
  const play = q.enqueue({ ...baseControls, playing: true }, 30);
  assert.deepEqual(play.pos, s.pos, 'Play over the step under way');
  assert.equal(q.poll(haveOf(null, play.gen, 206), 40).dispatch, null, 'no empty position after it');
  assert.equal(q.poll(haveOf(s.pos.gen, play.gen, 201), 50).dispatch, null, 'it lands; nothing more');
  q.dispose();
}

// A seek held behind another, +1 -1 behind it: the held seek alone, which Play sends at once.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const s140 = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 140 } }, 0);
  q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 206 } }, 10);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 207 } }, 20);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: -1, frame: 206 } }, 30);
  assert.deepEqual([q.heldSeek, q.holdsStep, q.lastRequestedFrame], [206, false, 206], 'the held seek, no step');
  const s206 = q.poll(haveOf(s140.pos.gen, s140.gen, 140), 40).dispatch;
  assert.deepEqual(s206.pos, { kind: 'seek', frame: 206, gen: s206.gen });
  assert.equal(q.poll(haveOf(s206.pos.gen, s206.gen, 206), 50).dispatch, null, 'no step after it');
  q.dispose();
}

// A want the decoder refuses as it is sent (a live source asked for a position) is owed no more: no retry, no timeout,
// and the next request goes out in full.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const refused = q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 1 } }, 0);
  q.refuse(refused);
  assert.deepEqual([q.hasPendingPos, q.controlsAcked, q.lastRequestedFrame], [false, true, null], 'nothing owed');
  for (const at of [6000, 12000]) {
    const r = q.poll(haveOf(null, null, 0), at);
    assert.deepEqual([r.dispatch, r.retried, r.timedOut], [null, false, false], `nothing to retry at ${at} ms`);
  }
  const pause = q.enqueue({ ...baseControls }, 12010);
  assert.ok(pause && pause.pos === null && pause.playing === false, 'the same controls are sent again');
  q.refuse({ ...pause });
  assert.equal(q.controlsAcked, false, 'another want than the one in flight refuses nothing');
  q.dispose();
}

// A step behind a seek the decoder runs itself (an A-B loop wrapping, nothing sent from here) goes out at once: it
// counts from the picture on stage, not from where that seek lands. A paused seek still waits for it.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const step = q.enqueue({ ...baseControls, pos: { kind: 'step', delta: -1, frame: 78 } }, 0, true);
  assert.deepEqual(step && step.pos, { kind: 'step', delta: -1, gen: step && step.gen }, 'sent, not held');
  q.dispose();
  const r = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  assert.equal(r.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 40 } }, 0, true), null, 'a seek waits');
  assert.equal(r.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 41 } }, 10, true), null, 'behind it');
  assert.equal(r.lastRequestedFrame, 41, 'the step composes behind the held seek');
  r.dispose();
}

// Steps held behind a held seek: their slot is the request (Play and speed are no new seek), and the seek lands paused
// so the steps go out before play starts.
for (const change of ['play', 'rate']) {
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const s140 = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 140 } }, 0);
  q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 206 } }, 10);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 207 } }, 20);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 208 } }, 30);
  assert.equal(q.lastRequestedFrame, 208, `${change}: the slot the steps are expected near`);
  assert.equal(q.maskedTarget(), 208);
  const controls = change === 'play' ? { ...baseControls, playing: true } : { ...baseControls, rate: 1.5 };
  const c = q.enqueue(controls, 40);
  assert.equal(c.playing, false, `${change}: held steps keep the decoder paused`);
  const seek = q.poll(haveOf(s140.pos.gen, c.gen, 140), 50).dispatch;
  assert.deepEqual(seek.pos, { kind: 'seek', frame: 206, gen: seek.gen }, `${change}: the held seek`);
  assert.equal(seek.playing, false, `${change}: it lands paused, its steps go first`);
  assert.equal(q.lastRequestedFrame, 208, `${change}: still the steps' slot`);
  assert.equal(q.poll(haveOf(s140.pos.gen, seek.gen, 140), 60).dispatch, null, `${change}: the steps wait for it`);
  const steps = q.poll(haveOf(seek.pos.gen, seek.gen, 206), 70).dispatch;
  assert.deepEqual(steps.pos, { kind: 'step', delta: 2, gen: steps.gen }, `${change}: two pictures from its landing`);
  assert.equal(steps.playing, change === 'play', `${change}: then play starts`);
  assert.equal(steps.rate, controls.rate);
  q.dispose();
}

// Hidden time is no waiting time: the acknowledgement clock and a held seek's expiry stop while hidden and start
// again on show, so 12 s hidden, a brief show and 12 s hidden again neither retry nor fail.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 10000 });
  const s = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 40 } }, 0);
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 60 } }, 10), null, 'held behind it');
  let controls = s.gen;
  const show = (hidden, at) => { controls = q.enqueue({ ...baseControls, hidden }, at).gen; };
  const quiet = (from, to) => {
    for (let t = from; t <= to; t += 500) {
      const r = q.poll(haveOf(null, controls), t);
      assert.deepEqual([r.dispatch, r.retried, r.timedOut], [null, false, false], `nothing sent or failed at ${t} ms`);
    }
  };
  show(true, 100);
  quiet(100, 12100);
  show(false, 12100);
  quiet(12100, 12600);
  show(true, 12600);
  quiet(12600, 24600);
  show(false, 24600);
  quiet(24600, 32500);
  const expired = q.poll(haveOf(null, controls), 32700);
  assert.equal(expired.dispatch.pos.frame, 60, 'shown 8 s: the held seek goes out');
  const retried = q.poll(haveOf(null, expired.dispatch.gen), 42700);
  assert.ok(retried.retried && !retried.timedOut, 'shown 10 s unanswered: retried once');
  q.dispose();
}

// A seek that never lands drops the steps held behind it; so does a new clip (dispose).
for (const end of ['timeout', 'dispose']) {
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, ackTimeoutMs: 100 });
  const s = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 40 } }, 0);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 41 } }, 10);
  if (end === 'dispose') q.dispose();
  else assert.ok(q.poll(haveOf(null, s.gen), 100).retried && q.poll(haveOf(null, s.gen), 200).timedOut);
  assert.equal(q.hasPendingPos, false, `${end}: no step held`);
  assert.equal(q.poll(haveOf(null, null, 40), 300).dispatch, null, `${end}: none sent later`);
}

// ---- An acknowledgement names the picture that answered it, though playback has drawn on since ----
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g });
  const w = q.enqueue({ ...baseControls, playing: true, pos: { kind: 'seek', frame: 60 } }, 0);
  const res = q.poll(haveOf(w.pos.gen, w.gen, 65, { frame: 62 }), 10);
  assert.deepEqual(res.ackedPos, { gen: w.pos.gen, frame: 62 }, 'the receipt, not the picture shown at poll time');
  assert.equal(q.landedFrame, 62);
}

// ---- ADR 0007 Rule 4: every waiting state has a bounded time limit and an explicit exit ----
function makeCore(vc, timeouts) {
  const errors = [];
  const logs = [];
  const tab = (frame, playing, tiles) => Object.freeze({ frame, playing, tiles, clockId: tiles[0], fps: 30, maxFrame: 299 });
  const player = createPlayer({
    clock: vc,
    targetOf: (t, _id, f = t.frame) => (f >= 0 && f < 300 ? f : null),
    sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null,
    rateNow: () => 1,
    effectiveLoop: () => false,
    soundIdNow: () => 'A',
    scheduleTick: () => {},
    log: (m) => logs.push(m),
    timeouts,
  });
  player.on('error', (e) => errors.push(e));
  return { player, tab, errors, logs };
}

/** A stub DecoderPort whose acks / presentation can be frozen to test every waiting state exit. */
function controllablePort(opts = {}) {
  let presented = opts.presented ?? false;
  let shown = presented ? 0 : null;
  let appliedPos = null;
  let appliedControls = null;
  let wants = [];
  return {
    wants,
    setApplied(pos, controls) { appliedPos = pos === null ? null : { gen: pos, frame: shown ?? 0 }; appliedControls = controls; },
    setPresented(frame) { presented = true; shown = frame; },
    setWant(w) {
      wants.push(w);
      if (opts.ackPos && w.pos) { shown = w.pos.frame; appliedPos = { gen: w.pos.gen, frame: shown }; }
      if (opts.ackControls) appliedControls = w.gen;
    },
    portHave() {
      return { facts: this.portFacts(), applied: { controls: appliedControls, pos: appliedPos } };
    },
    portFacts() {
      return {
        gen: 1, ready: presented, presented, shown, shownCount: presented ? 1 : 0,
        frame: shown ?? 0, frames: 300, playing: false, phase: presented ? 'paused' : 'loading',
        pendingSeek: false, stale: false, owesFrame: !presented, busy: !presented, waitingPicture: false, previewReady: false, loop: false,
      };
    },
    portInfo() { return { kind: 'fake', startT: 0, duration: 10, fps: 30, frames: 300, width: 320, height: 180, hasAudio: false, lossy: false, seekable: true, stepAdjacency: 'exact' }; },
    onPort() { return () => {}; },
    canServe() { return { cost: 'decode' }; },
    setOutputSize() { return false; },
    setHidden() {},
    close() {},
    tick() {},
    play() {},
    pause() {},
    seekFrame() {},
    seekTime() {},
    setRate() {},
    setLoop() {},
    frameSeekTime: (f) => (f + 0.5) / 30,
    syncState() {
      return { startT: 0, shownT: shown === null ? null : shown / 30, pauseT: 0, seekTarget: null, nextQueuedT: null,
        eof: false, gen: 1, fps: 30, shownCount: presented ? 1 : 0, current: presented };
    },
    setFollowerMode() {},
    holdAt() {},
    now: () => 0,
    rel: (t) => t,
  };
}

// 1. Opening timeout -> retry once -> failed.
{
  const vc = createVirtualClock();
  const { player, tab, errors } = makeCore(vc, { openingMs: 500, ackMs: 400, holdingMs: 500, maxPrerollAttempts: 3 });
  const stuck = controllablePort({ presented: false });
  player.setIntent(tab(0, false, ['A']), 1);
  player.addTile({ id: 'A' }, stuck);
  player.tick(vc.now());
  assert.equal(player.state().phase, 'loading');
  vc.advance(500);
  player.tick(vc.now());
  assert.equal(errors.length, 0, 'first timeout retries once');
  vc.advance(500);
  player.tick(vc.now());
  assert.equal(errors.length, 1, 'second timeout exits Opening to Failed');
  assert.equal(player.state().phase, 'error');
  assert.equal(player.state().loading.length, 0, 'loading ring cleared on failure');
}

// 2. Prerolling missing ack -> retry once -> failed.
{
  const vc = createVirtualClock();
  const { player, tab, errors } = makeCore(vc, { openingMs: 500, ackMs: 400, holdingMs: 500, maxPrerollAttempts: 3 });
  const leader = controllablePort({ presented: true, ackPos: true, ackControls: true });
  const follower = controllablePort({ presented: true, ackPos: false, ackControls: false });
  player.setIntent(tab(10, true, ['A', 'B']), 1);
  player.addTile({ id: 'A' }, leader);
  player.addTile({ id: 'B' }, follower);
  player.tick(vc.now()); // A restores to running, B starts prerolling
  const before = follower.wants.length;
  assert.ok(before >= 1, 'B sent preroll want');
  vc.advance(400);
  player.tick(vc.now());
  assert.equal(follower.wants.length, before + 1, 'preroll retried once on ack timeout');
  assert.equal(errors.length, 0);
  vc.advance(400);
  player.tick(vc.now());
  assert.equal(errors.length, 1, 'preroll exits to Failed after retry times out');
  assert.equal(player.state().loading.includes('B'), false);
}

// 3. Joining missing ack -> retry once -> failed.
{
  const vc = createVirtualClock();
  const { player, tab, errors } = makeCore(vc, { openingMs: 500, ackMs: 400, holdingMs: 500, maxPrerollAttempts: 3 });
  const leader = controllablePort({ presented: true, ackPos: true, ackControls: true });
  // Follower acks pos immediately (at frame 28) but NEVER acks controls (playing: true).
  const follower = controllablePort({ presented: true, ackPos: true, ackControls: false });
  player.setIntent(tab(10, true, ['A', 'B']), 1);
  player.addTile({ id: 'A' }, leader);
  player.addTile({ id: 'B' }, follower);
  player.tick(vc.now()); // B prerolls to 28 (10 + 18) and acks pos
  // Advance clock to frame 28 so B transitions Holding -> Joining.
  player.setIntent(tab(28, true, ['A', 'B']), 2, 'presentation');
  player.tick(vc.now());
  const joinWants = follower.wants.filter((w) => w.playing).length;
  assert.equal(joinWants, 1, 'B sent playing: true join want');
  vc.advance(400);
  player.tick(vc.now());
  assert.equal(follower.wants.filter((w) => w.playing).length, 2, 'join retried once on ack timeout');
  assert.equal(errors.length, 0);
  vc.advance(400);
  player.tick(vc.now());
  assert.equal(errors.length, 1, 'joining exits to Failed after retry times out');
}

// 4. Holding timeout -> retries preroll -> eventually surfaces visible 'behind' state.
{
  const vc = createVirtualClock();
  const { player, tab } = makeCore(vc, { openingMs: 500, ackMs: 400, holdingMs: 300, maxPrerollAttempts: 2 });
  const leader = controllablePort({ presented: true, ackPos: true, ackControls: true });
  const follower = controllablePort({ presented: true, ackPos: true, ackControls: true });
  player.setIntent(tab(10, true, ['A', 'B']), 1);
  player.addTile({ id: 'A' }, leader);
  player.addTile({ id: 'B' }, follower);
  player.tick(vc.now()); // preroll attempt 0 -> acks -> holding
  for (let i = 0; i < 4; i++) {
    vc.advance(350);
    player.tick(vc.now());
  }
  assert.deepEqual(player.state().behind, ['B'], 'holding timeout exits to visible behind state');
  assert.equal(player.state().loading.includes('B'), false, 'behind tile stops spinning');
}

// 5. Slow decoder (9 s/seek > 8 s max lead cap): bounded retries, exits to visible 'behind' state (never retries forever).
{
  const vc = createVirtualClock();
  let curFrame = 0;
  let commit = 0;
  const tab = (frame, playing, tiles) => Object.freeze({ frame, playing, tiles, clockId: tiles[0], fps: 30, maxFrame: 2999 });
  const player = createPlayer({
    clock: vc,
    targetOf: (t, _id, f = t.frame) => (f >= 0 && f < 3000 ? f : null),
    sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null,
    rateNow: () => 1,
    effectiveLoop: () => false,
    soundIdNow: () => 'A',
    scheduleTick: () => {},
    log: () => {},
    timeouts: { ackMs: 15000, maxPrerollAttempts: 3 },
  });
  let intent = tab(0, false, ['A']);
  player.on('intent', ({ frame }) => {
    curFrame = frame;
    intent = tab(frame, intent.playing, intent.tiles);
    player.setIntent(intent, ++commit, 'presentation');
  });
  const fac = createFakeDecoderFactory({
    clock: vc, rng: () => 0,
    model: (c) => (c.id === 'B' ? { openMs: 50, seekBaseMs: 9000 } : { openMs: 20, seekBaseMs: 20 }),
  });
  const make = (id) => fac({ id, name: `${id}.mp4`, fps: 30, frames: 3000, width: 320, height: 180 }, null, {
    onFrame: (f) => player.onFrame(id, f), onEnded: (info) => player.onEnded(id, info), wake() {},
  });
  const step = (ms) => { for (let e = 0; e < ms; e += 100) { vc.advance(100); player.tick(vc.now()); } };
  player.setIntent(intent, ++commit);
  player.addTile({ id: 'A' }, make('A'));
  step(300);
  intent = tab(curFrame, true, ['A']);
  player.setIntent(intent, ++commit, 'play');
  step(500);
  const decB = make('B');
  intent = tab(curFrame, true, ['A', 'B']);
  player.setIntent(intent, ++commit);
  player.addTile({ id: 'B' }, decB);
  // Advance 40 virtual seconds: 3 attempts * 9 s = 27 s; must terminate in 'behind', not retry forever.
  step(40000);
  assert.deepEqual(player.state().behind, ['B'], '9s/seek decoder exits to behind state instead of retrying forever');
  const seeks = decB.edge.filter((e) => e.op === 'seekFrame').length;
  assert.ok(seeks <= 4, `bounded seeks (${seeks}), not infinite`);
  // Pausing restores the behind tile to running.
  intent = tab(curFrame, false, ['A', 'B']);
  player.setIntent(intent, ++commit);
  step(200);
  assert.deepEqual(player.state().behind, [], 'pausing clears behind state');
}

// 6. Running tile seek missing ack -> retry once -> failed.
{
  const vc = createVirtualClock();
  const { player, tab, errors } = makeCore(vc, { openingMs: 500, ackMs: 400, holdingMs: 500, maxPrerollAttempts: 3 });
  const port = controllablePort({ presented: true, ackPos: false, ackControls: true });
  player.setIntent(tab(0, false, ['A']), 1);
  player.addTile({ id: 'A' }, port);
  player.tick(vc.now()); // restores to running (onTarget = 0)
  player.setIntent(tab(50, false, ['A']), 2); // seeks to 50, never acks pos
  assert.equal(player.state().target.A, 50, 'masked to 50 while waiting');
  vc.advance(400);
  player.tick(vc.now());
  assert.equal(errors.length, 0, 'retries once on seek ack timeout');
  vc.advance(400);
  player.tick(vc.now());
  assert.equal(errors.length, 1, 'running seek exits to Failed after retry times out');
  assert.equal(player.state().phase, 'error');
}

// A step under way is owed from the picture it steps from: where playback left the tile, not the last seek's landing.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const s206 = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 206 } }, 0);
  q.poll(haveOf(s206.pos.gen, s206.gen, 206), 10);
  assert.equal(q.landedFrame, 206);
  q.notePosition(400); // Play on to 400, then Pause
  const step = q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 401 } }, 20);
  assert.deepEqual(step.pos, { kind: 'step', delta: 1, gen: step.gen });
  const owed = { kind: 'seek', frame: 400, then: { delta: 1, frame: 401 } };
  assert.deepEqual(q.unresolved(), owed, 'from 400, where Play left it, not the seek to 206');
  const retry = q.poll(haveOf(s206.pos.gen, step.gen, 400), 5020);
  assert.equal(retry.retried, true);
  assert.deepEqual(q.unresolved(), owed, 'the step sent again still steps from 400, not from its own slot');
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 402 } }, 5030), null, 'held');
  assert.deepEqual(q.unresolved(), { kind: 'seek', frame: 400, then: { delta: 2, frame: 402 } }, 'and the held one after');
  q.dispose();
}
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  q.notePosition(0); // a fresh decoder whose first picture is the tile's frame: nothing sought, nothing acked
  assert.equal(q.landedFrame, null);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 1 } }, 0);
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 2 } }, 10), null, 'held');
  assert.deepEqual(q.unresolved(), { kind: 'seek', frame: 0, then: { delta: 2, frame: 2 } }, 'two pictures from 0');
  q.dispose();
}
// A held step sent the moment the one before lands steps from where that one landed, not from its nominal slot.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const s206 = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 206 } }, 0);
  q.poll(haveOf(s206.pos.gen, s206.gen, 206), 10);
  const first = q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 207 } }, 20);
  assert.equal(q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 208 } }, 30), null, 'held');
  const res = q.poll(haveOf(first.pos.gen, first.gen, 208), 40);
  assert.equal(res.ackedPos.frame, 208, 'the first step landed on 208 (a VFR picture past its slot)');
  assert.deepEqual(res.dispatch.pos, { kind: 'step', delta: 1, gen: res.dispatch.gen }, 'the held step goes at once');
  assert.deepEqual(q.unresolved(), { kind: 'seek', frame: 208, then: { delta: 1, frame: 208 } }, 'from 208, not 207');
  q.dispose();
}

// The picture a position landed on, frame and time together, is where a carried step goes from: never its slot alone.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const s60 = q.enqueue({ ...baseControls, pos: { kind: 'seek', frame: 60 } }, 0);
  const res = q.poll(haveOf(s60.pos.gen, s60.gen, 61, { frame: 60, rel: 2.0 }), 10);
  assert.deepEqual(res.ackedPos, { gen: s60.pos.gen, frame: 60, rel: 2.0 }, 'acknowledged as the decoder applied it');
  const first = q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 61 } }, 20);
  assert.deepEqual(q.unresolved(), { kind: 'seek', frame: 60, rel: 2.0, then: { delta: 1, frame: 61 } }, 'from picture 46');
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: 1, frame: 62 } }, 30);
  // The first lands on picture 47 (2.0333 s, slot 61, shared with 48 at 2.05 s); the second goes in the same poll.
  const landed = q.poll(haveOf(first.pos.gen, first.gen, 61, { frame: 61, rel: 2.033333 }), 40);
  assert.equal(landed.dispatch.pos.kind, 'step', 'the held step goes at once');
  const carried = q.unresolved();
  assert.deepEqual(carried, { kind: 'seek', frame: 61, rel: 2.033333, then: { delta: 1, frame: 62 } }, 'from 47 itself');
  q.dispose();
  // Sent to a new decoder, the carried seek names that picture: its time goes with its frame.
  const r = new OperationQueue({ nextGen: () => ++g });
  const sent = r.enqueue({ ...baseControls, pos: carried }, 0);
  assert.deepEqual(sent.pos, { kind: 'seek', frame: 61, rel: 2.033333, gen: sent.pos.gen });
  const retried = r.poll(haveOf(null, sent.gen), 20_000);
  assert.ok(retried.retried && retried.dispatch.pos.rel === 2.033333, 'a seek sent again keeps its picture');
  r.dispose();
}
// A step held behind nothing (the queue idle) goes from the picture noted on stage, its time included.
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  q.notePosition(61, 2.033333);
  q.enqueue({ ...baseControls, pos: { kind: 'step', delta: -1, frame: 60 } }, 0);
  assert.deepEqual(q.unresolved(), { kind: 'seek', frame: 61, rel: 2.033333, then: { delta: -1, frame: 60 } });
  q.dispose();
}

// At rest on a picture that shares its slot (47, 2.0333 s, slot 61 with 48): a restarted decoder reopens on that
// picture, not on the slot; Compare, Play, another frame and a new tile in the tile's place carry nothing.
{
  const vc = createVirtualClock();
  const { player, tab } = makeCore(vc, { openingMs: 5000, ackMs: 5000 });
  const onStage = (port, stage) => {
    const have = port.portHave.bind(port);
    port.portHave = () => ({ ...have(), stage });
    return port;
  };
  const settle = (port) => { port.setPresented(61); for (let i = 0; i < 3; i++) { vc.advance(16); player.tick(vc.now()); } };
  const a = onStage(controllablePort({ ackPos: true, ackControls: true }), { frame: 61, rel: 2.033333 });
  player.setIntent(tab(61, false, ['A']), 1);
  player.addTile({ id: 'A' }, a);
  settle(a);
  const exact = { kind: 'seek', frame: 61, rel: 2.033333 };
  assert.deepEqual(player.carryOver('A'), exact, 'at rest: the picture on stage, its time with its frame');
  player.setIntent(tab(61, true, ['A']), 2);
  assert.equal(player.carryOver('A'), null, 'playing: no resting picture');
  player.setIntent(tab(62, false, ['A']), 3);
  assert.equal(player.carryOver('A'), null, 'the tile on another frame: not its picture');
  player.setIntent(tab(61, false, ['A', 'B']), 4);
  assert.equal(player.carryOver('A'), null, 'Compare: each tile seeks the shared frame');
  player.setIntent(tab(61, false, ['A']), 5);
  const b = controllablePort({ ackPos: true, ackControls: true });
  player.restartTile('A', b);
  settle(b);
  assert.deepEqual(b.wants.filter((w) => w.pos).map((w) => w.pos), [{ ...exact, gen: b.wants.find((w) => w.pos).pos.gen }],
    'the replacement opens on 47 by its time, never slot 61 alone');
  // A replacement on another time base (its clip start 3600 s on) and back: the same seconds from the clip's start.
  onStage(b, { frame: 61, rel: 2.033333 });
  const shifted = Object.assign(controllablePort({ ackPos: true, ackControls: true }), { rel: (t) => t - 3600 });
  player.restartTile('A', shifted);
  settle(shifted);
  assert.deepEqual(shifted.wants.filter((w) => w.pos).map((w) => w.pos.rel), [2.033333], '0 to 3600: picture 47 itself');
  onStage(shifted, { frame: 61, rel: 2.033333 });
  const back = controllablePort({ ackPos: true, ackControls: true });
  player.restartTile('A', back);
  settle(back);
  assert.deepEqual(back.wants.filter((w) => w.pos).map((w) => w.pos.rel), [2.033333], '3600 to 0: picture 47 itself');
  const c = controllablePort({ ackPos: true, ackControls: true });
  onStage(shifted, { frame: 61, rel: 2.033333 });
  player.removeTile('A');
  player.addTile({ id: 'A' }, c);
  settle(c);
  assert.deepEqual(c.wants.filter((w) => w.pos?.rel !== undefined), [], 'a tile removed and added: carries nothing');
  player.dispose();
}

finish('operation_queue: gen tracking, coalescing, masking, and all Rule 4 bounded waiting exits passed');
