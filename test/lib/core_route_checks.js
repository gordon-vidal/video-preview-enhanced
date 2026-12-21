'use strict';
// The playback core (media/playback/player.ts) over one decoder route's real DecoderPort, with no page or UI: it lands,
// a replacement port takes over mid-seek (the decoder fallback), a port that fails is retired and a replacement recovers,
// and a removed tile or a disposed core drives its port no more. Run once per route (test/unit/decoder_port_test.js).
//
//   await runCoreRouteChecks('FramePlayer', { clock, frames, fps, makePort, step })
//
// makePort() opens a new port on the clip; step() moves the clock one display frame and lets promise callbacks run.
const assert = require('node:assert/strict');
const { createPlayer, decoderPort } = require('../../media/dist/playback-core');

/** Counts the core's calls into a port from now on. */
function spy(port) {
  const calls = { setWant: 0, tick: 0 };
  for (const k of Object.keys(calls)) {
    const fn = port[k];
    port[k] = function (...a) { calls[k]++; return fn.apply(this, a); };
  }
  return calls;
}

/**
 * @param {string} label
 * @param {{ clock: { now(): number }, frames: number, fps: number, makePort: () => any, step: () => Promise<void> }} route
 */
async function runCoreRouteChecks(label, route) {
  const at = (what) => `${label}: ${what}`;
  const { clock, frames, fps } = route;
  const core = createPlayer({
    clock, targetOf: (t, _id, f = t.frame) => (f >= 0 && f <= t.maxFrame ? f : null), sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
    log() {},
  });
  const errors = [];
  core.on('error', (e) => errors.push(e));
  let commit = 0;
  const show = (frame, playing = false) =>
    core.setIntent(Object.freeze({ frame, playing, tiles: ['A'], clockId: 'A', fps, maxFrame: frames - 1 }), ++commit, playing ? 'play' : 'change');
  const run = async (n) => { for (let i = 0; i < n; i++) { await route.step(); core.tick(clock.now()); } };
  const settleOn = async (frame, port, what) => {
    for (let i = 0; i < 600; i++) {
      const s = core.state();
      if (s.settled && s.shown.A === frame && decoderPort.factsOf(port).shown === frame) return;
      await run(1);
    }
    assert.fail(at(`${what}: settles on ${frame} (${JSON.stringify(core.state())}, port ${JSON.stringify(decoderPort.factsOf(port))})`));
  };
  const events = (port) => {
    const got = [];
    for (const k of ['picture', 'seeked', 'end', 'error', 'ack']) port.onPort(k, (e) => got.push(k));
    return got;
  };

  // ---- open: the core positions a new port on the tab's frame ----
  const a = route.makePort();
  show(Math.floor(frames / 5));
  core.addTile({ id: 'A' }, a);
  await settleOn(Math.floor(frames / 5), a, 'open');

  // ---- fallback: a replacement port takes over while a seek on the first is still on its way ----
  const mid = Math.floor(frames / 2);
  show(mid);
  const aCalls = spy(a);
  const b = route.makePort();
  core.restartTile('A', b);
  await settleOn(mid, b, 'replacement');
  assert.deepEqual(aCalls, { setWant: 0, tick: 0 }, at('the replaced port is driven no more'));
  a.close();
  assert.deepEqual(errors, [], at('no errors so far'));

  // ---- failure: a playing port that throws is retired, paused and never ticked again; a replacement recovers ----
  show(mid, true);
  await run(3);
  assert.equal(decoderPort.factsOf(b).playing, true, at('playing before the failure'));
  const originalTick = b.tick;
  b.tick = () => { throw new Error('the decoder failed'); };
  const bCalls = spy(b);
  await run(1);
  assert.equal(bCalls.tick, 1, at('the failing tick was observed'));
  assert.equal(errors.length, 1, at('one error'));
  assert.equal(errors[0].id, 'A', at('for the tile'));
  assert.equal(core.state().phase, 'error', at('the tile shows the failure'));
  assert.equal(decoderPort.factsOf(b).playing, false, at('the failed port is paused'));
  assert.deepEqual(bCalls, { setWant: 1, tick: 1 }, at('one last Want pauses the failed port'));
  await run(10);
  assert.deepEqual(bCalls, { setWant: 1, tick: 1 }, at('the failed port is driven no more'));
  b.tick = originalTick;
  b.close();
  show(mid);
  const c = route.makePort();
  core.restartTile('A', c);
  await settleOn(mid, c, 'recovery');
  assert.notEqual(core.state().phase, 'error', at('recovered'));

  // ---- teardown: a tile removed mid-seek, then a core disposed mid-seek, drive their ports no more ----
  show(Math.floor(frames / 3));
  const cCalls = spy(c);
  core.removeTile('A');
  const cAfter = { ...cCalls };
  await run(10);
  assert.deepEqual(cCalls, cAfter, at('a removed tile\'s port is driven no more'));
  const cEvents = events(c);
  c.close();
  await run(5);
  assert.deepEqual(cEvents, [], at('a closed port sends nothing'));

  const d = route.makePort();
  show(Math.floor(frames / 4));
  core.addTile({ id: 'A' }, d);
  await run(2);
  show(Math.floor((frames * 3) / 4));
  const dCalls = spy(d);
  core.dispose();
  const dAfter = { ...dCalls };
  await run(10);
  assert.deepEqual(dCalls, dAfter, at('a disposed core drives its ports no more'));
  d.close();
  assert.deepEqual(errors.length, 1, at('no errors besides the injected one'));
}

module.exports = { runCoreRouteChecks };
