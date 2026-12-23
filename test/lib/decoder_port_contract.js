'use strict';
// The DecoderPort contract (media/playback/decoder-port.ts; docs/adr/0007-player-owned-playback.md), written once and run
// against every decoder the core drives: FakeDecoderPort and FramePlayer in layer 1 (test/unit/decoder_port_test.js),
// the real engine on WebAssembly in layer 2 (test/engine/decoder_port.js). A fake that passes here is a verified fake.
//
//   await runDecoderPortContract('engine', async () => ({ port, until(cond, what, ms), wait(ms), close() }));
//
// until(cond, what, ms) moves the decoder's time (virtual or real) until cond() is truthy and throws after ms.
const assert = require('assert');
const { OperationQueue } = require('../../media/dist/playback-core');

const FACT_TYPES = {
  gen: 'number', ready: 'boolean', presented: 'boolean', shown: 'number|null',
  shownCount: 'number', op: 'number', frame: 'number', frames: 'number', playing: 'boolean|null', phase: 'string|null',
  pendingSeek: 'boolean', stale: 'boolean', owesFrame: 'boolean', busy: 'boolean', waitingPicture: 'boolean',
  previewReady: 'boolean', laterPicture: 'boolean', amendable: 'boolean', loop: 'boolean|null',
};
const INFO_TYPES = {
  kind: 'string', startT: 'number', duration: 'number|null', fps: 'number', frames: 'number', width: 'number',
  height: 'number', hasAudio: 'boolean', lossy: 'boolean', stepAdjacency: 'string',
};
const SYNC_TYPES = {
  startT: 'number|null', shownT: 'number|null', pauseT: 'number', seekTarget: 'number|null',
  nextQueuedT: 'number|null', eof: 'boolean', gen: 'number', fps: 'number', shownCount: 'number',
  current: 'boolean', filling: 'boolean',
};
const COSTS = ['cached', 'packets', 'decode', 'restart'];
/** media/playback/decoder-port.ts Decoder: what the playback core and the page may ask of a decoder. */
const CALLER_VIEW = ['setWant', 'portHave', 'portFacts', 'portInfo', 'onPort', 'canServe', 'setOutputSize', 'close', 'tick',
  'frameSeekTime', 'syncState', 'holdAt', 'setGroupGate', 'now', 'rel'];

const typeOf = (v) => (v === null ? 'null' : typeof v);
function shape(obj, types, what) {
  assert.deepStrictEqual(Object.keys(obj).sort(), Object.keys(types).sort(), `${what}: its fields`);
  for (const [k, t] of Object.entries(types)) assert.ok(t.split('|').includes(typeOf(obj[k])), `${what}.${k} is ${t}, got ${typeOf(obj[k])}`);
}

/**
 * @param {string} label
 * @param {(initialize: (port: any) => void) => Promise<{ port: any, until: (cond: () => any, what: string, ms?: number) => Promise<any>,
 *   wait: (ms: number) => Promise<void>, close?: () => void }>} makePort
 */
async function runDecoderPortContract(label, makePort) {
  const at = (what) => `${label}: ${what}`;
  const acks = [];
  const h = await makePort((port) => {
    const controls = { playing: false, rate: 1.25, loop: true, follow: null, hidden: false };
    port.onPort('ack', (e) => acks.push(e));
    port.setWant({ ...controls, gen: 101, pos: { frame: 4, gen: 201 } });
    port.setWant({ ...controls, gen: 102, pos: { frame: 8, gen: 202 } });
    assert.strictEqual(port.portHave().applied.pos, null, at('no seek ack before a picture lands'));
  });
  const { port } = h;
  const facts = () => port.portFacts();
  const events = { picture: [], seeked: [], end: [], error: [] };
  const stamps = [];
  for (const k of Object.keys(events)) {
    port.onPort(k, (e) => {
      events[k].push(e);
      // Every event carries the generation the decoder is in when it fires: an older one's reply never shows.
      const gen = facts().gen;
      if (e.gen !== gen) stamps.push(`${k} gen ${e.gen} while at ${gen}`);
    });
  }
  const settledOn = (k) => () => {
    const f = facts();
    return !f.pendingSeek && !f.stale && f.shown === k && f.frame === k && !f.busy;
  };
  const land = async (k, what) => {
    await h.until(settledOn(k), at(`${what}: lands on ${k} (${JSON.stringify(facts())})`), 10000);
    const last = events.picture[events.picture.length - 1];
    assert.ok(last && last.frame === k, at(`${what}: the last picture is frame ${k}, got ${last && last.frame}`));
  };
  /** A seek the decoder cannot serve from what it holds starts a new generation, and says when it landed. */
  const seekTo = async (k, what, stepping = false, landing = 0) => {
    const before = facts().gen;
    const op = facts().op;
    const fresh = port.canServe({ frame: k }).cost !== 'cached';
    const seen = events.seeked.length;
    port.seekFrame(k, stepping, landing);
    const gen = facts().gen;
    assert.ok(facts().op > op, at(`${what}: a seek asked of the port is a new op`));
    assert.ok(fresh ? gen > before : gen >= before, at(`${what}: generation ${before} -> ${gen} (fresh decode: ${fresh})`));
    await land(k, what);
    if (gen > before) {
      const s = events.seeked.slice(seen).find((e) => e.gen === gen);
      assert.ok(s && s.frame === k && Number.isFinite(s.pts), at(`${what}: seeked for gen ${gen} at ${k}, got ${JSON.stringify(events.seeked.slice(seen))}`));
    }
  };

  try {
    await h.until(() => port.portHave().applied.pos === 202, at('latest opening position acknowledged'), 20000);
    assert.strictEqual(facts().shown, 8, at('latest opening position shown'));
    assert.deepStrictEqual(port.portHave().applied, { controls: 102, pos: 202 }, at('opening generations'));
    assert.deepStrictEqual(acks.map(({ receipt, ...ack }) => ack),
      [{ operation: 'position', gen: 202, frame: 8 }, { operation: 'controls', gen: 102 }],
      at('only the latest opening want acknowledged'));
    // The position ack carries the receipt of the picture that answered it, and the port's Have keeps the same one.
    const { receipt } = acks[0];
    assert.ok(receipt && receipt.frame === 8 && receipt.quality !== 'quick' && Number.isFinite(receipt.pts)
      && Number.isSafeInteger(receipt.revision), at(`the answering receipt: ${JSON.stringify(receipt)}`));
    assert.strictEqual(port.portHave().landed, receipt, at('Have.landed is the receipt the ack carried'));
    assert.ok(Math.abs(port.rel(receipt.pts) - port.frameSeekTime(8)) < 1 / port.portInfo().fps,
      at('the receipt PTS is the landed picture on the decoder\'s own clock'));

    // ---- open: the file's numbers, then the first picture ----
    await h.until(() => port.portInfo() && facts().presented, at('first picture'), 20000);
    const info = port.portInfo();
    shape(info, INFO_TYPES, at('portInfo()'));
    assert.ok(info.fps > 0 && info.frames > 1 && info.width > 0 && info.height > 0, at(`portInfo() numbers: ${JSON.stringify(info)}`));
    assert.ok(info.duration === null || info.duration > 0, at('portInfo().duration'));
    assert.equal(info.stepAdjacency, ['native', 'remote'].includes(info.kind) ? 'resampled' : 'exact',
      at(`portInfo().stepAdjacency of a seekable ${info.kind} video`));
    shape(facts(), FACT_TYPES, at('portFacts()'));
    assert.ok(facts().shownCount > 0, at('counts the first picture'));
    // ---- full DecoderPort surface (ADR 0007 Rule 3): no optional timing or sync methods ----
    for (const m of ['syncState', 'setFollowerMode', 'holdAt', 'now', 'rel', 'frameSeekTime']) {
      assert.strictEqual(typeof port[m], 'function', at(`implements required method ${m}()`));
    }
    const st0 = port.syncState();
    shape(st0, SYNC_TYPES, at('syncState()'));
    assert.ok(st0.fps > 0 && st0.shownT !== null && st0.startT !== null, at('syncState() reports live timing'));
    assert.ok(Number.isFinite(port.now()) && Number.isFinite(port.rel(st0.shownT)) && Number.isFinite(port.frameSeekTime(0)),
      at('now(), rel(), frameSeekTime() return finite numbers'));
    port.setFollowerMode(() => st0.shownT);
    port.setFollowerMode(null);
    port.holdAt(st0.shownT);
    const frames = info.frames;

    // ---- seek and step: land exactly, generations never go back ----
    const k = Math.floor(frames / 2);
    await seekTo(k, 'seek');
    const pic = events.picture[events.picture.length - 1];
    assert.ok(['quick', 'sharp', 'full'].includes(pic.quality) && pic.width > 0 && pic.height > 0
      && Number.isFinite(pic.pts), at(`picture descriptor ${JSON.stringify(pic)}`));
    await seekTo(k + 1, 'step forward', false, 1);
    await seekTo(k, 'step back', false, -1);
    // An anchored position: a picture's own receipt time, also rounded to milliseconds, seeks that picture.
    const anchor = port.rel(pic.pts);
    for (const [what, t] of [['its receipt time', anchor], ['its receipt time in ms', Math.round(anchor * 1000) / 1000]]) {
      await seekTo(0, `home before an anchored seek to ${what}`);
      port.seekTime(t);
      await land(k, `anchored seek to ${what}`);
    }

    // ---- relative steps through OperationQueue: steps behind a seek count from the picture it landed on, and one
    //      past the last or first picture lands on it without moving ----
    let opGen = 1000;
    const ops = new OperationQueue({ nextGen: () => ++opGen });
    const still = { playing: false, rate: 1, loop: false, follow: null, hidden: false };
    const operate = async (what, ...reqs) => {
      let landed = null;
      for (const r of reqs) {
        const w = ops.enqueue({ ...still, ...r }, 0, facts().pendingSeek, facts().amendable);
        if (w) port.setWant(w);
      }
      await h.until(() => {
        const res = ops.poll(port.portHave(), 0);
        if (res.dispatch) port.setWant(res.dispatch);
        if (res.ackedPos) landed = res.ackedPos;
        return landed && !ops.hasPendingPos;
      }, at(`${what}: lands`), 10000);
      assert.ok(landed.receipt && landed.receipt.quality !== 'quick' && landed.receipt.frame === landed.frame,
        at(`${what}: its receipt ${JSON.stringify(landed.receipt)}`));
      return landed.frame;
    };
    assert.strictEqual(await operate('seek, +1 +1', { pos: { frame: k - 6 } }, { step: 1 }, { step: 1 }), k - 4, at('seek, +1 +1'));
    assert.strictEqual(await operate('-1', { step: -1 }), k - 5, at('step back'));
    assert.strictEqual(await operate('+2 -1 +1', { step: 2 }, { step: -1 }, { step: 1 }), k - 3, at('+2 -1 +1'));
    // Quicker than they are drawn, from a neighbour and from far away: they add up exactly, however many join.
    const quick = (steps) => Array.from({ length: Math.abs(steps) }, () => ({ step: Math.sign(steps) }));
    assert.strictEqual(await operate('-1 five times', ...quick(-5)), k - 8, at('-1 five times'));
    assert.strictEqual(await operate('+1 four times, -1 twice', ...quick(4), ...quick(-2)), k - 6, at('+1 four times, -1 twice'));
    assert.strictEqual(facts().amendable, false, at('nothing on its way takes more steps'));
    assert.strictEqual(await operate('home, -1', { pos: { frame: 0 } }, { step: -1 }), 0, at('clamped at the first picture'));
    await seekTo(k, 'back to the middle');

    // ---- canServe: the shown picture is at hand, any frame has a cost ----
    assert.strictEqual(port.canServe({ frame: k }).cost, 'cached', at('canServe(shown frame)'));
    for (const target of [{ frame: 0 }, { frame: frames - 1 }, { pts: info.startT }]) {
      const r = port.canServe(target);
      assert.ok(COSTS.includes(r.cost), at(`canServe(${JSON.stringify(target)}) cost ${r.cost}`));
      assert.ok(r.ms === undefined || r.ms >= 0, at('canServe ms'));
    }
    assert.strictEqual(typeof port.setOutputSize(640, 360, { when: 'next-seek' }), 'boolean', at('setOutputSize'));

    // ---- the callers' route (Decoder): the playback core and the page hold this view, which has no move. Every
    //      position and transport decision is a Want, answered in portHave() ----
    const view = Object.fromEntries(CALLER_VIEW.filter((m) => typeof port[m] === 'function').map((m) => [m, port[m].bind(port)]));
    let wantGen = 5000;
    /** Sends a Want for `over`, with a new position on `frame` when given; returns its generation. */
    const ask = (over = {}, frame) => {
      const gen = ++wantGen;
      view.setWant({ ...still, ...over, gen, pos: frame === undefined ? null : { frame, gen } });
      return gen;
    };
    const applied = () => view.portHave().applied;
    const positionAcks = (gen) => acks.filter((e) => e.operation === 'position' && e.gen === gen);
    /** A paused position Want lands on its frame, acknowledged once with that picture's receipt. */
    const wantLands = async (frame, what) => {
      const cost = view.canServe({ frame }).cost;
      const gen = ask({}, frame);
      const inline = applied().pos === gen;
      await h.until(() => applied().pos === gen, at(`${what}: acknowledged`), 10000);
      const landed = view.portHave().landed;
      assert.ok(landed && landed.frame === frame && landed.quality !== 'quick', at(`${what}: its receipt ${JSON.stringify(landed)}`));
      assert.deepStrictEqual(positionAcks(gen).map((e) => e.frame), [frame], at(`${what}: one acknowledgement`));
      await h.until(settledOn(frame), at(`${what}: shows ${frame}`), 10000);
      assert.strictEqual(applied().controls, gen, at(`${what}: its controls acknowledged`));
      routes.push(`${what} (${cost}): ${inline ? 'inline' : 'delayed'}`);
    };
    const routes = [];
    await wantLands(k, 'a Want for the picture on stage');
    await wantLands(k + 1, 'a Want for a neighbour');
    await wantLands(k > frames / 2 ? 1 : frames - 2, 'a Want for a far picture');
    // Stale: a Want superseded before it landed is never acknowledged; the latest one is.
    const stale = ask({}, Math.floor(frames / 5));
    const latest = ask({}, k);
    await h.until(() => applied().pos === latest, at('the latest Want lands'), 10000);
    await h.until(settledOn(k), at('the latest Want shows its picture'), 10000);
    assert.deepStrictEqual(positionAcks(stale), [], at('a superseded Want is never acknowledged'));
    // Hidden: the controls apply, the position waits (no outcome) until a Want shows the decoder again.
    const q = Math.floor(frames / 4);
    const hidden = ask({ hidden: true }, q);
    await h.until(() => applied().controls === hidden && !facts().busy, at('a hidden Want: applied, and the decoder rests'), 5000);
    await h.wait(200);
    assert.notStrictEqual(applied().pos, hidden, at('a hidden Want lands no position'));
    view.setWant({ ...still, gen: ++wantGen, pos: { frame: q, gen: hidden } });
    await h.until(() => applied().pos === hidden, at('shown again: the position lands'), 10000);
    await h.until(settledOn(q), at('shown again: its picture'), 10000);
    // Play, pause and the end, as Wants.
    const playing = ask({ playing: true });
    await h.until(() => facts().playing === true && facts().frame > q + 2, at('a playing Want: frames advance'), 10000);
    assert.strictEqual(applied().controls, playing, at('a playing Want: acknowledged'));
    const pausedGen = ask({ playing: false });
    assert.strictEqual(facts().playing, false, at('a paused Want: paused at once'));
    assert.strictEqual(applied().controls, pausedGen, at('a paused Want: acknowledged'));
    await h.until(() => !facts().busy, at('a paused Want: settles'), 10000);
    await wantLands(Math.max(0, frames - 10), 'a Want near the end');
    const wantEnds = events.end.length;
    ask({ playing: true });
    await h.until(() => events.end.length > wantEnds, at('a playing Want with Loop off: an end event'), 10000);
    assert.strictEqual(events.end[events.end.length - 1].reason, 'natural', at('a playing Want with Loop off: a natural end'));
    assert.strictEqual(facts().playing, false, at('a playing Want with Loop off: paused at the end'));
    await wantLands(k, 'a Want back to the middle');
    console.log(`  ${label}: ${routes.join('; ')}`);

    // ---- hidden: rests, and shown again presents its frame anew, also with a seek still on its way ----
    for (const [target, inFlight] of [[k, false], [Math.floor(frames / 4), true]]) {
      // In flight: the request for the target has gone out and its reply arrives only after the show.
      if (inFlight) { port.seekFrame(target); await h.wait(20); }
      port.setHidden(true);
      port.setHidden(true);
      await h.until(() => !facts().busy, at(`hidden: rests (seek in flight: ${inFlight})`), 5000);
      const count = events.picture.length;
      port.setHidden(false);
      await land(target, `shown again (seek in flight: ${inFlight})`);
      assert.ok(events.picture.length > count, at(`shown again: a fresh picture, not the one from before the hide (seek in flight: ${inFlight})`));
    }
    // The steps above may all come from memory; a show after a hide decodes afresh.
    assert.ok(events.seeked.length > 0, at('seeked events'));

    // ---- play and pause ----
    port.setLoop(false);
    port.play();
    assert.strictEqual(facts().playing, true, at('play: playing'));
    await h.until(() => facts().frame > k + 2, at('play: frames advance'), 10000);
    port.pause();
    assert.strictEqual(facts().playing, false, at('pause: paused'));
    await h.until(() => !facts().busy, at('pause: settles'), 10000);
    const paused = facts().frame;
    await h.wait(200);
    assert.ok(Math.abs(facts().frame - paused) <= 1, at(`pause: holds (${paused} -> ${facts().frame})`));

    // ---- end: loop off stops at the last picture with one natural end ----
    const near = Math.max(0, frames - 10);
    await seekTo(near, 'seek near the end');
    const ends = events.end.length;
    port.play();
    await h.until(() => events.end.length > ends, at('end: an end event'), 10000);
    const end = events.end[events.end.length - 1];
    assert.strictEqual(end.reason, 'natural', at('end: natural'));
    assert.ok(Number.isFinite(end.lastPts) && typeof end.terminal === 'boolean', at(`end event ${JSON.stringify(end)}`));
    assert.strictEqual(facts().playing, false, at('end: paused'));
    assert.ok(facts().frame >= frames - 2, at(`end: on the last pictures (${facts().frame} of ${frames})`));

    // ---- loop: wraps to the start, no end ----
    port.setLoop(true);
    await seekTo(near, 'seek near the end, loop on');
    const loopEnds = events.end.length;
    const loopGen = facts().gen;
    port.play();
    let late = false;
    await h.until(() => {
      const f = facts().frame;
      if (f >= frames - 3) late = true;
      return late && f < near;
    }, at('loop: wraps to the start'), 10000);
    port.pause();
    assert.strictEqual(events.end.length, loopEnds, at('loop: no end event'));
    assert.ok(facts().gen > loopGen, at('loop: the restart is a new generation'));
    port.setLoop(false);

    assert.deepStrictEqual(stamps, [], at('events carry the current generation'));
    assert.deepStrictEqual(events.error, [], at('no decode errors'));

    // ---- close mid-flight: with playback and a fresh seek on their way; idempotent, nothing after it ----
    port.play();
    port.seekFrame(Math.floor(frames / 3));
    port.close();
    port.close();
    const count = () => Object.values(events).reduce((n, list) => n + list.length, 0) + acks.length;
    const after = count();
    port.tick(1e9);
    facts();
    port.portHave();
    const refused = { gen: 999, pos: { frame: 0, gen: 999 }, playing: true, rate: 1, loop: false, follow: null, hidden: false };
    assert.throws(() => port.setWant(refused), /closed/, at('a want after close is refused'));
    await h.wait(100);
    assert.strictEqual(count(), after, at('no events after close'));
  } finally {
    if (h.close) h.close();
  }
}

module.exports = { runDecoderPortContract };
