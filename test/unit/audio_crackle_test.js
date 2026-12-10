'use strict';
// node test/run.js unit --grep audio_crackle: the scenarios where crackle was heard before (a slow Remote-SSH link
// that starts buffering, a Live transcode slower than real time, a decoder only just keeping up, a seek whose sound is
// not decoded yet, pause and play, a Compare follower whose sound starves, a tile opening while another plays), each
// through the real media/engine.js tick on the sample-accurate Web Audio model (test/lib/indexed_pcm.js). Crackle is
// counted: a hard edge (a gain step: a click), a skip or repeat at full gain (a cut waveform), and chatter (sound that
// fades in and out many times a second instead of waiting once for enough to play).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const test = require('node:test');
const { run, ctx } = require('./audio_underrun_test');
const { AudioModel, blobUrls, indexedPlanes, analyse, SR, Q } = require('../lib/indexed_pcm');
const { createVirtualClock } = require('../lib/virtual-clock');
const { START_S, RESUME_S } = require('../../media/dist/playback-core');

/** The least a run of sound after a start / a resume lasts: its watermark, less the fades and a render quantum. */
const START_RUN_MS = START_S * 1000 - 20;
const RESUME_RUN_MS = RESUME_S * 1000 - 50;
const { budgets } = require('../../media/membudget');

test.after(() => finish('audio crackle: all tests ran'));

const P = ctx.createEngine({
  host: new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage() {} }, page: undefined }), canvas: {}, log() {},
  showMessage() {}, getState() {}, setMuteUi() {}, toast() {}, onMeta() {}, onReady() {}, onEnded() {},
}).LibavPlayer.prototype;

/** `ms` of page time arriving in bursts every `burstMs`, `rate` x real time, from `leadS` decoded ahead. */
const bursts = (ms, leadS, rate, burstMs) => leadS + ((Math.floor(ms / burstMs) * burstMs) / 1000) * rate;

/** Silences of 1 ms and more; a shorter one is a fade out and in touching zero (a dip, counted by analyse). */
const silences = (a) => a.gaps.filter((g) => g.ms >= 1);

/** The runs of sound between silences (ms), without the last one (the scenario's end cuts it). */
function runs(a) {
  const out = [];
  let from = a.firstSoundMs;
  for (const g of silences(a)) {
    out.push(+(g.atMs - from).toFixed(1));
    from = g.atMs + g.ms;
  }
  return out;
}

const brief = (a) => JSON.stringify({ hardEdges: a.hardEdges.slice(0, 3), repeatedMs: a.repeatedMs, skips: a.skips.slice(0, 3),
  silences: silences(a).length, runs: runs(a).slice(0, 8), dips: a.dips, firstMs: a.firstSoundMs });

/** The model renders aheadMs (10) ahead of the page clock, rounded up to render quanta. */
const MODEL_AHEAD_MS = ((Math.ceil((0.01 * SR) / Q) * Q) / SR) * 1000;
/** A follower's sound may lag its picture this much (EBU R37). */
const MAX_LAG_MS = 60;

/** The most the sound heard in [fromMs, toMs) of page time lags its clock (ms), sampled every 10 ms. */
function maxLagMs(model, fromMs, toMs) {
  let most = -Infinity;
  for (let ms = fromMs; ms < toMs; ms += 10) {
    const n = Math.round((ms / 1000) * SR);
    if (model.out1[n] > 1e-9) most = Math.max(most, ((n - model.dom[n]) / SR) * 1000 - MODEL_AHEAD_MS);
  }
  return +most.toFixed(1);
}

/** Cut waveform: a jump in the decoded samples heard at more than a fade's gain. */
const loudSkips = (a) => a.skips.filter((s) => s.gain > 0.1);

/**
 * No click, no sample twice, no cut, at most one fade out and in per real underrun, and every run of sound after the
 * first at least `minRunMs` (the first may be START_S: a start waits for less than a resume).
 */
function assertClean(a, { minRunMs, dips = true }) {
  assert.ok(a.heard > 0, `no sound: ${brief(a)}`);
  assert.deepEqual(a.hardEdges, [], `a click (gain step): ${brief(a)}`);
  assert.equal(a.repeatedMs, 0, `sound heard twice: ${brief(a)}`);
  assert.deepEqual(loudSkips(a), [], `a cut waveform (skip at full gain): ${brief(a)}`);
  const [first, ...later] = runs(a);
  assert.ok(first === undefined || first >= START_RUN_MS, `chatter at the start: ${brief(a)}`);
  const short = later.filter((r) => r < minRunMs);
  assert.deepEqual(short, [], `chatter: sound runs shorter than ${minRunMs} ms between silences: ${brief(a)}`);
  if (dips) assert.ok(a.dips <= 2 * silences(a).length + 2, `fades without an underrun (dips): ${brief(a)}`);
}

for (const sink of ['worklet', 'buffer-source']) {
  test(`Remote-SSH slow link: 0.2 s blocks at 0.95x real time play without chatter (${sink})`, async () => {
    const { a } = await run({ ms: 6000, supply: (ms) => bursts(ms, 0.15, 0.95, 210) }, { sink });
    assertClean(a, { minRunMs: RESUME_RUN_MS });
    assert.ok(silences(a).length >= 1, `the link never ran dry: the scenario tests nothing: ${brief(a)}`);
  });

  test(`Live transcode at 0.85x real time: each underrun waits once and goes on from the held sample (${sink})`, async () => {
    const { a } = await run({ ms: 6000, supply: (ms) => bursts(ms, 0.1, 0.85, 100) }, { sink });
    assertClean(a, { minRunMs: RESUME_RUN_MS });
    assert.ok(a.skippedMs <= 1, `sound skipped over an underrun: ${brief(a)}`);
  });

  test(`a decoder only 60 ms ahead plays back to back: no silence, no click (${sink})`, async () => {
    const { a } = await run({ ms: 3000, supply: (ms) => bursts(ms, 0.06, 1, 10) }, { sink });
    // The buffer-source fallback joins on the page a render-ahead early: a successor that close fades in (a dip).
    assertClean(a, { minRunMs: 0, dips: sink === 'worklet' });
    assert.equal(silences(a).length, 0, brief(a));
    if (sink === 'worklet') assert.ok(a.dips <= 1, `dips at piece boundaries: ${brief(a)}`);
  });

  test(`a seek while playing whose sound arrives 300 ms later starts at the target, faded, without chatter (${sink})`, async () => {
    const TARGET = 10;
    let seekedAt = null;
    const supply = (ms) => (seekedAt === null ? bursts(ms, 0.5, 1, 20) : ms < seekedAt + 300 ? TARGET : TARGET + bursts(ms - seekedAt - 300, 0.02, 1.1, 20));
    const { a, model } = await run({ ms: 3000, supply }, {
      sink,
      onTick: (p, ms, ctl) => {
        if (seekedAt === null && ms >= 1000) {
          seekedAt = ms;
          ctl.seekTo(TARGET);
        }
      },
    });
    const jump = a.skips.find((s) => s.aheadMs > 1000);
    assert.ok(jump, `no sound after the seek: ${brief(a)}`);
    assert.ok(jump.gain <= 0.1, `the first sound after the seek did not fade in: ${brief(a)}`);
    const at = Math.round((jump.atMs / 1000) * SR);
    // The first frames of a fade-in are at gain 0 (silent): within 3 samples of the target.
    const first = Math.round(model.dom[at]) - Math.round(TARGET * SR);
    assert.ok(first >= 0 && first <= 3, `the sound after the seek starts ${first} samples from the target: ${brief(a)}`);
    assert.deepEqual(a.hardEdges, [], `a click: ${brief(a)}`);
    assert.equal(a.repeatedMs, 0, brief(a));
    assert.deepEqual(loudSkips(a), [], `a cut waveform: ${brief(a)}`);
    assert.ok(runs(a).every((r) => r >= RESUME_RUN_MS), `chatter after the seek: ${brief(a)}`);
  });

  test(`pause and play resume at the heard sample: faded both ways, nothing heard twice or skipped (${sink})`, async () => {
    const { a } = await run({ ms: 2500, supply: (ms) => bursts(ms, 0.5, 1, 20) }, {
      sink,
      onTick: (p, ms) => {
        if (ms >= 1000 && ms < 1400 && p.playing) P.pause.call(p);
        if (ms >= 1400 && !p.playing) P.play.call(p);
      },
    });
    assertClean(a, { minRunMs: RESUME_RUN_MS });
    assert.equal(silences(a).length, 1, `paused once: ${brief(a)}`);
    assert.ok(a.skippedMs <= 1, `sound skipped over the pause: ${brief(a)}`);
  });

  test(`Compare follower whose link starves: once the sound comes back it plays without chatter (${sink})`, async () => {
    // A follower's clock is its leader's (real time here); its sound ran dry from 1.5 s to 1.8 s of page time and then
    // comes back in 20 ms pieces at 1.2x, catching up with the clock around 3.3 s.
    const supply = (ms) => (ms < 1000 ? bursts(ms, 0.5, 1, 20) : ms < 1800 ? 1.5 : 1.5 + bursts(ms - 1800, 0, 1.2, 20));
    const { a } = await run({ ms: 5000, supply }, {
      sink,
      beforePlay: (p) => P.setFollowerMode.call(p, () => ctx.perfNow / 1000),
    });
    assertClean(a, { minRunMs: RESUME_RUN_MS });
    assert.ok(silences(a).length >= 1, `the sound never ran dry: ${brief(a)}`);
  });

  test(`Compare follower decoded only 60 ms ahead: its sound starts and plays back to back (${sink})`, async () => {
    // Its clock never waits for its sound, so the lead never reaches the watermark: a steady lead must do.
    const { a } = await run({ ms: 3000, supply: (ms) => bursts(ms, 0.06, 1, 10) }, {
      sink,
      beforePlay: (p) => P.setFollowerMode.call(p, () => ctx.perfNow / 1000),
    });
    assert.ok(a.firstSoundMs !== null && a.firstSoundMs <= 500, `the sound did not start: ${brief(a)}`);
    assertClean(a, { minRunMs: 0, dips: sink === 'worklet' });
    assert.equal(silences(a).length, 0, brief(a));
  });

  // A decoder only just keeping up: under 15 ms ahead at a tick the sound runs dry, so on its clock it would chatter.
  const follower = { beforePlay: (p) => P.setFollowerMode.call(p, () => ctx.perfNow / 1000) };

  test(`Compare follower whose lead swings 20-70 ms in 50 ms bursts: sound within 1 s, then no break, at most ${MAX_LAG_MS} ms late (${sink})`, async () => {
    const { a, model } = await run({ ms: 3000, supply: (ms) => bursts(ms, 0.07, 1, 50) }, { sink, ...follower });
    assert.ok(a.firstSoundMs !== null && a.firstSoundMs <= 1000, `the sound did not start: ${brief(a)}`);
    assertClean(a, { minRunMs: RESUME_RUN_MS, dips: sink === 'worklet' });
    assert.equal(silences(a).length, 0, brief(a));
    const lag = maxLagMs(model, a.firstSoundMs, 3000);
    assert.ok(lag <= MAX_LAG_MS, `the sound lags its picture ${lag} ms: ${brief(a)}`);
  });

  test(`Compare follower that ran dry at 1.5 s and then keeps 0-50 ms ahead: its sound comes back within 1 s and stays (${sink})`, async () => {
    const supply = (ms) => (ms < 1500 ? Math.min(1.5, bursts(ms, 0.5, 1, 20)) : bursts(ms, 0.05, 1, 50));
    const { a, model } = await run({ ms: 3000, supply }, { sink, ...follower });
    assertClean(a, { minRunMs: RESUME_RUN_MS });
    const [dry, ...more] = silences(a);
    assert.ok(dry && dry.atMs + dry.ms <= 2500, `the sound did not come back: ${brief(a)}`);
    assert.deepEqual(more, [], `breaks after it came back: ${brief(a)}`);
    const lag = maxLagMs(model, dry.atMs + dry.ms, 3000);
    assert.ok(lag <= MAX_LAG_MS, `the sound lags its picture ${lag} ms: ${brief(a)}`);
  });

  test(`Compare follower catching up at 1.02x from no lead: sound within 1 s, then no break (${sink})`, async () => {
    const { a, model } = await run({ ms: 3000, supply: (ms) => bursts(ms, 0, 1.02, 20) }, { sink, ...follower });
    assert.ok(a.firstSoundMs !== null && a.firstSoundMs <= 1000, `the sound did not start: ${brief(a)}`);
    assertClean(a, { minRunMs: RESUME_RUN_MS });
    assert.equal(silences(a).length, 0, brief(a));
    const lag = maxLagMs(model, a.firstSoundMs, 3000);
    assert.ok(lag <= MAX_LAG_MS, `the sound lags its picture ${lag} ms: ${brief(a)}`);
  });

  test(`Compare follower that came back late goes back on its clock once its decoder is well ahead (${sink})`, async () => {
    const supply = (ms) => (ms < 1000 ? bursts(ms, 0.5, 1, 20) : ms < 1800 ? 1.5 : 1.5 + bursts(ms - 1800, 0, 1.2, 20));
    const { a, model } = await run({ ms: 5000, supply }, { sink, ...follower });
    assertClean(a, { minRunMs: RESUME_RUN_MS });
    const back = silences(a)[0];
    const late = maxLagMs(model, back.atMs + back.ms, 3900);
    assert.ok(late > 5 && late <= MAX_LAG_MS, `it came back ${late} ms late: the scenario tests nothing, or too late: ${brief(a)}`);
    const end = maxLagMs(model, 4500, 5000);
    assert.ok(Math.abs(end) <= 1, `still ${end} ms behind its clock: ${brief(a)}`);
  });
}

// --- a tile opening on the page's shared AudioContext while another plays ------------------------------------------

for (const sink of ['worklet', 'buffer-source']) {
  test(`a second tile opening and resting on the shared context leaves the playing tile's sound untouched (${sink})`, async () => {
    const model = new AudioModel({ aheadMs: 10, worklet: sink === 'worklet', seconds: 6 });
    const globals = { ...blobUrls(model), AudioWorkletNode: model.workletNodeClass() };
    Object.assign(ctx, globals);
    const shared = new ctx.VpePlayback.SharedAudioContext({ create: () => model, worklet: sink === 'worklet' ? globals : null });
    const vc = createVirtualClock();
    let rests = 0;
    const engine = ctx.createEngine({
      clock: { now: () => ctx.perfNow, setTimer: vc.setTimeout, clearTimer: vc.clearTimeout },
      host: new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage() {} }, page: undefined }), canvas: {}, log() {},
      showMessage() {}, getState() {}, setMuteUi() {}, toast() {}, onMeta() {}, onReady() {}, onEnded() {},
      audio: () => {
        const lease = shared.lease();
        const suspend = lease.suspend.bind(lease);
        lease.suspend = () => {
          rests++;
          return suspend();
        };
        return lease;
      },
    });
    const Q = engine.LibavPlayer.prototype;
    const tile = () => {
      const p = Object.create(Q);
      Object.assign(p, {
        meta: { duration: 30, size: 1e6 }, cfg: {}, mem: budgets(), fps: 30, n: 900, gen: 0, startT: 0, queue: [],
        requesting: false, eof: false, playing: false, pauseT: 0, shownT: null, seekTarget: null, hold: null, tsSeen: [],
        vdec: null, adec: null, outCount: 0, ac: null, rate: 1, loop: false, loopEnabled: false, whenSlow: 'every',
        gl: { drawFrame() {}, drawYuv() {} }, vmode: 'none', amode: 'soft', pump() {},
        worker: { msgs: [], postMessage(m) { this.msgs.push(m); }, terminate() {} },
        info: { audio: { codec: 'aac', sampleRate: SR, channels: 2 }, video: null },
      });
      Q.initAudio.call(p);
      Q.ensureAudio.call(p);
      return p;
    };
    ctx.perfNow = 0;
    const a = tile();
    await new Promise(setImmediate);
    let idx = 0;
    const deliver = (untilT) => {
      for (; (idx + 1024) / SR <= untilT; idx += 1024) Q.addAudio.call(a, idx / SR, SR, indexedPlanes(idx, 1024));
    };
    deliver(0.5);
    Q.play.call(a);
    let b = null;
    let nextTick = 0;
    for (let ms = 0; ms <= 5000; ms++) {
      model.renderUntilPage(ms);
      ctx.perfNow = ms;
      vc.advance(ms - vc.now());
      model.fireEnded();
      deliver(0.5 + ms / 1000);
      // The second tile opens at 1 s (its lease, its worklet sink), never plays, and rests REST_MS later.
      if (ms === 1000) b = tile();
      if (ms >= nextTick) {
        Q.tick.call(a);
        if (b) Q.tick.call(b);
        nextTick = ms + 1000 / 60;
      }
      if (ms % 10 === 0) await new Promise(setImmediate);
    }
    const r = analyse(model, 5000);
    assert.equal(rests, 1, 'the second tile never rested: the scenario tests nothing');
    assert.equal(model.state, 'running', 'the resting tile suspended the shared context under the playing one');
    assert.equal(silences(r).length, 0, `the playing tile's sound broke off: ${brief(r)}`);
    assert.ok(r.dips <= 1, `the playing tile's sound dipped: ${brief(r)}`);
    assert.deepEqual(r.hardEdges, [], brief(r));
    assert.equal(r.repeatedMs, 0, brief(r));
    assert.equal(r.skippedMs, 0, brief(r));
    shared.dispose();
  });
}
