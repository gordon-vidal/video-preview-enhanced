'use strict';
// OperationQueue & ADR 0007 Rule 4 bounded waiting-state exits (media/playback/operation-queue.ts, player.ts).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { OperationQueue, createPlayer } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');

const baseControls = { playing: false, rate: 1, loop: false, follow: null, hidden: false };
const haveOf = (pos, controls, shown = 0) => ({
  facts: {
    gen: 1, ready: true, presented: true, shown, shownCount: 1, frame: shown, frames: 120,
    playing: false, phase: 'paused', pendingSeek: false, stale: false, owesFrame: false, busy: false,
    waitingPicture: false, previewReady: false, loop: false,
  },
  applied: { controls, pos },
  landed: null,
});

// ---- OperationQueue: requested vs acknowledged gen, coalescing, masking, ack timeout ----
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const w1 = q.enqueue({ ...baseControls, pos: { frame: 10 } }, 0);
  assert.ok(w1 && w1.pos && w1.pos.frame === 10 && w1.pos.gen === 1);
  assert.equal(q.maskedTarget(), 10, 'masked to requested frame before ack');
  assert.equal(q.landedGen, null, 'landedGen stays null before matching ack');

  // Even if decoder looks settled on frame 10, without matching applied.pos gen it does NOT land.
  const noAck = q.poll(haveOf(null, null, 10), 100);
  assert.equal(noAck.ackedPos, null, 'settled decoder without matching pos gen does not ack');
  assert.equal(q.landedGen, null);

  // Newer paused seeks while in flight are coalesced (latest wins).
  assert.equal(q.enqueue({ ...baseControls, pos: { frame: 20 } }, 200), null, 'held while paused seek in flight');
  assert.equal(q.enqueue({ ...baseControls, pos: { frame: 30 } }, 300), null, 'latest wins');
  assert.equal(q.maskedTarget(), 30, 'masking shows newest requested target immediately');

  // Matching ack for gen 1 lands gen 1 and immediately dispatches coalesced frame 30.
  const landed1 = q.poll(haveOf(w1.pos.gen, w1.gen, 10), 400);
  assert.deepEqual(landed1.ackedPos, { gen: 1, request: 1, frame: 10, receipt: null });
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

// ---- A seek's logical request is fixed when it is asked: landed with its receipt, pending, or superseded ----
{
  let g = 0;
  const q = new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 5000 });
  const w1 = q.enqueue({ ...baseControls, pos: { frame: 10 } }, 0);
  const sent = q.lastRequest;
  assert.equal(q.status(sent), 'pending', 'on its way');
  assert.equal(q.enqueue({ ...baseControls, pos: { frame: 40 } }, 10), null);
  const held = q.lastRequest;
  assert.notEqual(held, sent, 'a held seek has its own request before it is sent');
  assert.equal(q.status(held), 'pending', 'held');
  q.enqueue({ ...baseControls, step: 1 }, 20);
  assert.equal(q.status(held), 'pending', 'a step after it keeps it');
  assert.equal(q.enqueue({ ...baseControls, pos: { frame: 100 } }, 30), null);
  const later = q.lastRequest;
  assert.equal(q.status(held), 'superseded', 'a later seek replaced it before it was sent');
  const receipt = { pts: 10 / 30, frame: 10, quality: 'full', gen: 1, sink: 3, revision: 2 };
  const landed = q.poll({ ...haveOf(w1.pos.gen, w1.gen, 10), landed: receipt }, 40);
  assert.deepEqual(q.status(sent), { gen: w1.pos.gen, request: sent, frame: 10, receipt }, 'landed, with its receipt');
  assert.equal(landed.dispatch.pos.request, later, 'the replacing seek goes out under its own request');
  assert.equal(q.status(later), 'pending');
  q.cancel();
  assert.equal(q.status(later), 'superseded', 'cancelled: it never lands');
  q.dispose();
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
    setApplied(pos, controls) { appliedPos = pos; appliedControls = controls; },
    setPresented(frame) { presented = true; shown = frame; },
    setWant(w) {
      wants.push(w);
      if (opts.ackPos && w.pos) { appliedPos = w.pos.gen; shown = w.pos.frame; }
      if (opts.ackControls) appliedControls = w.gen;
    },
    portHave() {
      return { facts: this.portFacts(), applied: { controls: appliedControls, pos: appliedPos }, landed: null };
    },
    portFacts() {
      return {
        gen: 1, ready: presented, presented, shown, shownCount: presented ? 1 : 0,
        frame: shown ?? 0, frames: 300, playing: false, phase: presented ? 'paused' : 'loading',
        pendingSeek: false, stale: false, owesFrame: !presented, busy: !presented, waitingPicture: false, previewReady: false, loop: false,
      };
    },
    portInfo() { return { kind: 'fake', startT: 0, duration: 10, fps: 30, frames: 300, width: 320, height: 180, hasAudio: false, lossy: false }; },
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

// ---- Receipts and relative steps: the answering receipt, signed coalescing, supersession, retry, controls ----
{
  const receipt = (frame, revision = frame) => Object.freeze({ pts: frame / 30, frame, quality: 'full', gen: 1, revision });
  /** The Have of a port that applied `w` (its position landing on `landed`), its facts still on `shown`. */
  const answered = (w, landed, shown = 0) => ({ ...haveOf(w.pos ? w.pos.gen : null, w.gen, shown), landed });
  const fresh = () => { let g = 0; return new OperationQueue({ nextGen: () => ++g, holdMaxMs: 8000, ackTimeoutMs: 1000 }); };
  const step = (steps, more = {}) => ({ ...baseControls, step: steps, ...more });

  let q = fresh();
  const seek = q.enqueue({ ...baseControls, pos: { frame: 10 } }, 0);
  const r10 = receipt(10);
  const acked = q.poll(answered(seek, r10, 9), 10).ackedPos;
  assert.deepEqual(acked, { gen: seek.pos.gen, request: 1, frame: 10, receipt: r10 }, 'the receipt, not stale facts');
  assert.equal(acked.receipt, r10, 'the very receipt that answered');

  q = fresh();
  const s1 = q.enqueue(step(1), 0);
  assert.deepEqual(s1.pos.step, { steps: 1, from: null }, 'a step with nothing pending counts from the stage');
  assert.equal(s1.playing, false);
  assert.equal(q.enqueue(step(1), 10), null, 'held behind the step in flight');
  assert.equal(q.enqueue(step(1), 20), null);
  const r11 = receipt(11);
  const s2 = q.poll(answered(s1, r11), 30).dispatch;
  assert.deepEqual(s2.pos.step, { steps: 2, from: r11 }, '+1 +1 coalesce into +2 from the landed picture');
  assert.equal(s2.pos.frame, 13);
  assert.notEqual(s2.pos.request, s1.pos.request, 'a new logical request');

  q = fresh();
  const r1 = q.enqueue(step(1), 0);
  q.enqueue(step(1), 10);
  q.enqueue(step(-1), 20);
  const fwd = q.poll(answered(r1, receipt(11)), 30).dispatch;
  assert.notEqual(fwd, null, '+1 -1 never net: the held steps still go');
  assert.deepEqual(fwd.pos.step, { steps: 1, from: receipt(11) }, '+1 -1 never net: +1 goes first');
  assert.deepEqual(q.pendingSteps, [1, -1], 'the step in flight, then the one held');
  const back = q.poll(answered(fwd, receipt(12)), 40).dispatch;
  assert.deepEqual(back.pos.step, { steps: -1, from: receipt(12) }, 'then -1 from where +1 landed');
  assert.equal(q.poll(answered(back, receipt(11)), 50).dispatch, null);
  assert.equal(q.hasPendingPos, false);

  // A controls change while a seek is held keeps the held seek and the steps after it, in order, under the new rate.
  q = fresh();
  const at50 = q.enqueue({ ...baseControls, pos: { frame: 50 } }, 0);
  assert.equal(q.enqueue({ ...baseControls, pos: { frame: 100 } }, 10), null, 'seek 100 is held');
  q.enqueue(step(1), 20);
  q.enqueue(step(1), 30);
  const faster = q.enqueue({ ...baseControls, rate: 2 }, 40);
  assert.deepEqual([faster.rate, faster.pos], [2, at50.pos], 'the rate goes now, keeping seek 50 on its way');
  assert.deepEqual(q.heldSeek, { frame: 100 }, 'seek 100 still held');
  const seek100 = q.poll(answered(faster, receipt(50)), 50).dispatch;
  assert.deepEqual([seek100.pos.frame, seek100.rate], [100, 2], 'then seek 100 under the new rate');
  const plus2 = q.poll(answered(seek100, receipt(100)), 60).dispatch;
  assert.deepEqual([plus2.pos.step, plus2.rate], [{ steps: 2, from: receipt(100) }, 2], 'then +2 under the new rate');

  q = fresh();
  const s100 = q.enqueue({ ...baseControls, pos: { frame: 100 } }, 0);
  q.enqueue(step(1), 10);
  q.enqueue(step(1), 20);
  assert.equal(q.hasPendingPos, true);
  const r99 = receipt(99);
  const after = q.poll(answered(s100, r99), 30).dispatch;
  assert.deepEqual(after.pos.step, { steps: 2, from: r99 }, 'steps count from the picture the seek landed on');
  assert.equal(after.pos.frame, 101);

  q = fresh();
  const s0 = q.enqueue({ ...baseControls, pos: { frame: 100 } }, 0);
  q.enqueue(step(1), 10);
  q.enqueue(step(1), 20);
  assert.equal(q.enqueue({ ...baseControls, pos: { frame: 50 } }, 30), null, 'a newer seek is held');
  const s50 = q.poll(answered(s0, receipt(100)), 40).dispatch;
  assert.deepEqual([s50.pos.frame, s50.pos.step], [50, undefined], 'the newer seek supersedes the steps');
  assert.equal(q.poll(answered(s50, receipt(50)), 50).dispatch, null, 'no step after it');

  q = fresh();
  const base = q.enqueue({ ...baseControls, pos: { frame: 100 } }, 0);
  q.enqueue(step(1), 10);
  const again = q.poll(answered({ gen: null, pos: null }, null), 1000);
  assert.ok(again.retried && again.dispatch.pos.frame === 100, 'the base seek is retried');
  assert.equal(again.dispatch.pos.request, base.pos.request, 'a retry keeps its logical request');
  assert.notEqual(again.dispatch.pos.gen, base.pos.gen, 'under a new generation');
  assert.equal(q.poll(answered({ gen: null, pos: null }, null), 2000).timedOut, true);
  assert.equal(q.poll(answered(base, receipt(100)), 2010).dispatch, null, 'a failed base seek clears its steps');
  assert.equal(q.hasPendingPos, false);

  q = fresh();
  const two = q.enqueue(step(2), 0);
  const retry = q.poll(answered({ gen: null, pos: null }, null), 1000).dispatch;
  assert.deepEqual([retry.pos.step, retry.pos.request], [two.pos.step, two.pos.request], 'a step retries as itself');
  assert.notEqual(retry.pos.gen, two.pos.gen);
  assert.equal(q.poll(answered(retry, receipt(12)), 1010).ackedPos.request, two.pos.request);

  for (const change of [{ rate: 2 }, { hidden: true }, { loop: true }]) {
    q = fresh();
    const one = q.enqueue(step(1), 0);
    const w = q.enqueue({ ...baseControls, ...change }, 10);
    assert.equal(w.pos, one.pos, `${Object.keys(change)[0]} keeps the step in flight`);
    assert.notEqual(w.gen, one.gen);
    const res = q.poll(answered(w, receipt(11)), 20);
    assert.equal(res.ackedPos.gen, one.pos.gen, `the step lands under ${Object.keys(change)[0]}`);
  }

  q = fresh();
  const hiddenStep = q.enqueue(step(1), 0);
  const hide = q.enqueue({ ...baseControls, hidden: true }, 10);
  for (const at of [1000, 5000, 60000]) {
    const res = q.poll(answered({ gen: hide.gen, pos: null }, null), at);
    assert.deepEqual([res.retried, res.timedOut], [false, false], `a hidden step does not age (${at} ms)`);
  }
  const show = q.enqueue(baseControls, 60010);
  assert.equal(show.pos, hiddenStep.pos, 'shown again, the step is still the one in flight');
  assert.equal(q.poll(answered({ gen: show.gen, pos: null }, null), 60900).retried, false, 'its wait starts at show');
  assert.equal(q.poll(answered(show, receipt(11)), 61000).ackedPos.gen, hiddenStep.pos.gen, 'and it lands');

  q = fresh();
  const pre = q.enqueue(step(1), 0);
  assert.equal(q.enqueue({ ...baseControls, playing: true }, 10), null, 'play waits for the step');
  assert.equal(q.poll(answered({ gen: pre.gen, pos: null }, null), 20).dispatch, null, 'still waiting');
  const play = q.poll(answered(pre, receipt(11)), 30).dispatch;
  assert.deepEqual([play.playing, play.pos], [true, null], 'then plays');

  // Play owed behind a step never holds back a show or a rate change: they go now, play goes once the step lands.
  const owedPlay = (label, { hideFirst }) => {
    q = fresh();
    const hidden = { ...baseControls, hidden: true };
    let s = null;
    if (hideFirst) assert.notEqual(q.enqueue(hidden, 0), null, `${label}: hide goes`);
    else s = q.enqueue(step(1), 0);
    if (hideFirst) assert.equal(q.enqueue(step(1, { hidden: true }), 10), null, `${label}: the step waits while hidden`);
    else q.enqueue(hidden, 10);
    assert.equal(q.enqueue({ ...hidden, playing: true }, 20), null, `${label}: play waits for the step`);
    const show = q.enqueue({ ...baseControls, playing: true }, 30);
    assert.notEqual(show, null, `${label}: show goes at once`);
    assert.deepEqual([show.hidden, show.playing], [false, false], `${label}: shown, still paused for the step`);
    let stepWant = show;
    if (hideFirst) {
      assert.equal(show.pos, null, `${label}: the show carries no move`);
      stepWant = q.poll(answered({ gen: show.gen, pos: null }, null), 40).dispatch;
    } else assert.equal(show.pos, s.pos, `${label}: the step in flight is kept`);
    assert.deepEqual([stepWant.pos.step.steps, stepWant.playing, stepWant.hidden], [1, false, false], `${label}: the step goes shown`);
    const res = q.poll(answered(stepWant, receipt(51)), 50);
    assert.equal(res.ackedPos.gen, stepWant.pos.gen, `${label}: the step lands`);
    assert.deepEqual([res.dispatch.playing, res.dispatch.hidden, res.dispatch.pos], [true, false, null], `${label}: then plays`);
  };
  owedPlay('Next, hide, Play, show', { hideFirst: false });
  owedPlay('hide, Next, Play, show', { hideFirst: true });

  q = fresh();
  const owedStep = q.enqueue(step(1), 0);
  assert.equal(q.enqueue({ ...baseControls, playing: true }, 10), null, 'play waits for the step');
  const faster2 = q.enqueue({ ...baseControls, playing: true, rate: 2 }, 20);
  assert.notEqual(faster2, null, 'a rate change behind owed play goes at once');
  assert.deepEqual([faster2.rate, faster2.playing, faster2.pos], [2, false, owedStep.pos], 'at rate 2, paused, with the step kept');
  const goes = q.poll(answered(faster2, receipt(51)), 30).dispatch;
  assert.deepEqual([goes.playing, goes.rate, goes.pos], [true, 2, null], 'the step lands, then it plays at rate 2');

  // Play behind steps held behind a seek: the seek lands, the steps go from there, then it plays.
  q = fresh();
  const to100 = q.enqueue({ ...baseControls, pos: { frame: 100 } }, 0);
  q.enqueue(step(1), 10);
  q.enqueue(step(1), 20);
  assert.equal(q.enqueue({ ...baseControls, playing: true }, 30), null, 'play waits for the seek and the steps');
  const held = q.poll(answered(to100, receipt(100)), 40).dispatch;
  assert.deepEqual([held.playing, held.pos.step.steps, held.pos.step.from.frame], [false, 2, 100], 'then +2 from 100');
  assert.equal(q.poll(answered({ gen: held.gen, pos: null }, null), 50).dispatch, null, 'not before they land');
  const played = q.poll(answered(held, receipt(102)), 60).dispatch;
  assert.deepEqual([played.playing, played.pos], [true, null], 'then plays from 102');

  // Two pictures share frame 30: the step's guess (31) is not the position once its receipt says 30.
  q = fresh();
  q.notePosition(30);
  const dense = q.enqueue(step(1), 0);
  assert.equal(q.lastRequestedFrame, 31, 'a guess while it is on its way');
  q.poll(answered(dense, receipt(30, 31)), 10);
  assert.equal(q.lastRequestedFrame, 30, 'the landed picture\'s frame once it lands');

  q = fresh();
  const old = q.enqueue(step(1), 0);
  const jump = q.enqueue({ ...baseControls, pos: { frame: 40, now: true } }, 10);
  assert.equal(q.poll(answered(old, receipt(11)), 20).ackedPos, null, 'a superseded step\'s receipt lands nothing');
  assert.equal(q.poll(answered(jump, receipt(40)), 30).ackedPos.frame, 40);

  q = fresh();
  const gone = q.enqueue(step(1), 0);
  q.enqueue(step(1), 10);
  q.dispose();
  const late = q.poll(answered(gone, receipt(11)), 20);
  assert.deepEqual([late.ackedPos, late.dispatch], [null, null], 'nothing after dispose');

  // A hide while a seek is on its way suspends that seek, never drops it: shown again (or replaced), it lands first and
  // the steps held behind it count from it, not from the picture confirmed before it.
  const hiddenSeek = (label, between) => {
    q = fresh();
    const to20 = q.enqueue({ ...baseControls, pos: { frame: 20 } }, 0);
    q.poll(answered(to20, receipt(20)), 5);
    const to100 = q.enqueue({ ...baseControls, pos: { frame: 100, land: 1 } }, 10);
    q.enqueue(step(1), 20);
    q.enqueue(step(1), 30);
    const hide = q.enqueue({ ...baseControls, hidden: true }, 40);
    assert.equal(hide.pos, to100.pos, `${label}: the hide carries seek 100 on its way`);
    assert.deepEqual(q.remaining(), { seek: { frame: 100, land: 1 }, steps: [2] }, `${label}: a replacement owes 100 (+1), then +2`);
    const last = between(hide);
    const show = q.enqueue({ ...baseControls, ...last }, 5000);
    assert.equal(show.pos, to100.pos, `${label}: shown, seek 100 is still the one on its way`);
    assert.equal(show.playing, false, `${label}: paused until the steps land`);
    const plus2 = q.poll(answered(show, receipt(100)), 5010).dispatch;
    assert.deepEqual([plus2.pos.step.steps, plus2.pos.step.from.frame], [2, 100], `${label}: +2 from 100`);
    const after = q.poll(answered(plus2, receipt(102)), 5020).dispatch;
    if (last.playing) assert.deepEqual([after.playing, after.pos], [true, null], `${label}: then plays from 102`);
  };
  hiddenSeek('confirm 20, seek 100, Next twice, hide, show', () => ({}));
  hiddenSeek('confirm 20, seek 100, Next twice, hide, speed 2, Play, show', () => {
    const hidden = { ...baseControls, hidden: true };
    const faster = q.enqueue({ ...hidden, rate: 2 }, 100);
    assert.notEqual(faster.pos, null, 'a rate change while hidden keeps the seek');
    q.enqueue({ ...hidden, rate: 2, playing: true }, 200);
    return { rate: 2, playing: true };
  });

  // Play while a paused seek is on its way, hidden or not, plays from where that seek lands: the seek is never dropped.
  for (const hidden of [true, false]) {
    const label = hidden ? 'confirm 20, seek 100, hide, Play, show' : 'confirm 20, seek 100, Play';
    q = fresh();
    const to20 = q.enqueue({ ...baseControls, pos: { frame: 20 } }, 0);
    q.poll(answered(to20, receipt(20)), 5);
    const to100 = q.enqueue({ ...baseControls, pos: { frame: 100, land: 1 } }, 10);
    if (hidden) q.enqueue({ ...baseControls, hidden: true }, 20);
    const play = q.enqueue({ ...baseControls, hidden, playing: true }, 30);
    assert.equal(play, null, `${label}: Play waits for seek 100 on its way, which stays in flight`);
    assert.equal(q.inFlightGen.pos, to100.pos.gen, `${label}: seek 100 still in flight`);
    assert.deepEqual(q.remaining(), { seek: { frame: 100, land: 1 }, steps: [] }, `${label}: a replacement owes 100 (+1)`);
    const shown = hidden ? q.enqueue({ ...baseControls, playing: true }, 5000) : to100;
    assert.deepEqual([shown.pos, shown.playing, shown.hidden], [to100.pos, false, false], `${label}: seek 100 still on its way`);
    const plays = q.poll(answered(shown, receipt(100)), 5010);
    assert.equal(plays.ackedPos.frame, 100, `${label}: 100 lands`);
    assert.deepEqual([plays.dispatch.playing, plays.dispatch.pos], [true, null], `${label}: then plays from 100`);
  }

  // Hidden with no poll at all (a hidden page draws no frames): shown again, the deadline starts at the show.
  for (const retried of [false, true]) {
    q = fresh();
    const lost = { ...haveOf(null, null), landed: null };
    q.enqueue({ ...baseControls, pos: { frame: 100 } }, 0);
    if (retried) assert.ok(q.poll(lost, 1000).retried, 'the first retry');
    q.enqueue({ ...baseControls, hidden: true }, 1100);
    q.enqueue(baseControls, 16100);
    const atShow = q.poll(lost, 16100);
    assert.deepEqual([atShow.retried, atShow.timedOut], [false, false], `retries ${+retried}: nothing at the show itself`);
    const later = q.poll(lost, 17100);
    assert.equal(retried ? later.timedOut : later.retried, true, `retries ${+retried}: a bound after the show`);
  }

  // A controls change on the way to a position never renews its deadline nor its one retry.
  const attempts = (label, change) => {
    q = fresh();
    const lost = { ...haveOf(null, null), landed: null };
    const first = q.enqueue({ ...baseControls, pos: { frame: 100, land: -1 } }, 0);
    const gens = new Set([first.pos.gen]);
    let timedOut = null;
    let flip = false;
    for (let at = 10; at <= 6000 && timedOut === null; at += 10) {
      if (at % 300 === 0) {
        flip = !flip;
        const w = q.enqueue({ ...baseControls, ...change(flip) }, at);
        if (w?.pos) gens.add(w.pos.gen);
      }
      const res = q.poll(lost, at);
      if (res.dispatch?.pos) gens.add(res.dispatch.pos.gen);
      if (res.timedOut) timedOut = at;
    }
    assert.equal(gens.size, 2, `${label}: the seek and its one retry, no third attempt`);
    assert.ok(timedOut !== null && timedOut <= 2000, `${label}: times out at the bound (2 x 1000 ms), not ${timedOut}`);
  };
  attempts('rate changes every 300 ms', (flip) => ({ rate: flip ? 2 : 1 }));
  attempts('loop changes every 300 ms', (flip) => ({ loop: flip }));
  {
    q = fresh();
    const lost = { ...haveOf(null, null), landed: null };
    const s = q.enqueue(step(1), 0);
    q.enqueue({ ...baseControls, rate: 2 }, 900);
    const again = q.poll(lost, 1000);
    assert.ok(again.retried && again.dispatch.pos.step, 'a step retried at 1000 ms despite a rate change at 900');
    assert.equal(again.dispatch.pos.request, s.pos.request);
    q.enqueue({ ...baseControls, rate: 1 }, 1900);
    assert.equal(q.poll(lost, 2000).timedOut, true, 'and times out at 2000 ms');
  }
  {
    // Hidden time does not count; once shown, the deadline runs from the show and rate changes do not renew it.
    q = fresh();
    const lost = { ...haveOf(null, null), landed: null };
    q.enqueue({ ...baseControls, pos: { frame: 100 } }, 0);
    q.enqueue({ ...baseControls, hidden: true }, 100);
    for (const at of [1000, 5000, 9000]) assert.equal(q.poll(lost, at).dispatch, null, `hidden, no retry (${at} ms)`);
    q.enqueue(baseControls, 9010);
    q.enqueue({ ...baseControls, rate: 2 }, 9500);
    const again = q.poll(lost, 10010);
    assert.ok(again.retried, 'retried a bound after the show');
    q.enqueue({ ...baseControls, rate: 1 }, 10500);
    assert.equal(q.poll(lost, 11010).timedOut, true, 'and times out a bound later');
  }

  // Play expedites a held seek as asked: the way it lands goes with it.
  q = fresh();
  q.enqueue({ ...baseControls, pos: { frame: 50 } }, 0);
  q.enqueue({ ...baseControls, pos: { frame: 101, land: 1 } }, 10);
  assert.deepEqual(q.heldSeek, { frame: 101, land: 1 }, 'the held seek, with the way it lands');

  // A speed, loop or hide change while a playing seek is on its way keeps it: owed to a replacement, its deadline and
  // its one retry unchanged. A Pause applies at once without it.
  for (const change of [{ rate: 2 }, { loop: true }, { hidden: true }]) {
    const label = Object.keys(change)[0];
    q = fresh();
    const lost = { ...haveOf(null, null), landed: null };
    const go = q.enqueue({ ...baseControls, playing: true, pos: { frame: 101, land: 1, now: true } }, 0);
    assert.equal(go.playing, true, 'a playing seek');
    const w = q.enqueue({ ...baseControls, playing: true, ...change }, 900);
    assert.deepEqual([w.playing, w.pos], [true, go.pos], `${label}: the playing seek rides along`);
    assert.deepEqual(q.remaining(), { seek: { frame: 101, land: 1 }, steps: [] }, `${label}: a replacement still owes it`);
    if (change.hidden) {
      assert.equal(q.poll(lost, 5000).dispatch, null, 'hidden, no retry');
      q.enqueue({ ...baseControls, playing: true }, 5000);
    }
    const t0 = change.hidden ? 5000 : 0;
    const again = q.poll({ ...haveOf(null, w.gen), landed: null }, t0 + 1000);
    assert.ok(again.retried && again.dispatch.pos.frame === 101, `${label}: retried a bound after it was sent`);
    assert.deepEqual([again.dispatch.pos.request, again.dispatch.pos.land, again.dispatch.playing], [go.pos.request, 1, true], `${label}: as itself`);
    assert.equal(q.poll(lost, t0 + 2000).timedOut, true, `${label}: then times out`);
  }
  q = fresh();
  q.enqueue({ ...baseControls, playing: true, pos: { frame: 101, land: 1, now: true } }, 0);
  const paused = q.enqueue(baseControls, 10);
  assert.deepEqual([paused.playing, paused.pos], [false, null], 'a Pause goes at once, without the playing seek');

  assert.throws(() => fresh().enqueue(step(1.5), 0), RangeError);
  assert.throws(() => fresh().enqueue(step(1, { playing: true }), 0), RangeError);
}

finish('operation_queue: gen tracking, coalescing, masking, and all Rule 4 bounded waiting exits passed');
