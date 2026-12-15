'use strict';
// Indexed PCM through the real media/engine.js tick: every rendered sample says which decoded sample it is, so a
// rewind (the "rapidly skipping record" of whenSlow 'every'), a skip, a gap or a click is counted, not guessed.
// The page runs in 1 ms steps against a sample-accurate Web Audio model (test/lib/indexed_pcm.js) with the
// AudioWorklet sink, the BufferSourceSink fallback, and a context whose addModule() is refused.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { AudioModel, blobUrls, indexedPlanes, analyse, SR } = require('../lib/indexed_pcm');
const { budgets } = require('../../media/membudget');


const media = path.join(__dirname, '..', '..', 'media');
const ctx = { performance: { now: () => ctx.perfNow }, perfNow: 0, console, setTimeout, clearTimeout, queueMicrotask, AbortController, globalThis: null };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const file of ['membudget.js', 'dist/platform-core.js', 'gl-renderer.js', 'dist/playback-core.js', 'dist/engine-core.js', 'codec-utils.js', 'decoder-boot.js']) {
  vm.runInContext(fs.readFileSync(path.join(media, file), 'utf8'), ctx, { filename: file });
}
vm.runInContext(`${fs.readFileSync(path.join(media, 'engine.js'), 'utf8')}\n;globalThis.createEngine = createEngine;`, ctx);
const noop = () => {};
const ended = [];
const { LibavPlayer } = ctx.createEngine({
  host: new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage: noop }, page: undefined }), canvas: {}, log: noop,
  showMessage: noop, getState: noop, setMuteUi: noop, toast: noop, onMeta: noop, onReady: noop,
  onEnded: (_p, info) => ended.push(info),
});
const P = LibavPlayer.prototype;

const FRAME = 1024;
const frame = (t) => ({ t, yuv: {}, bytes: 1 });
const lead = (ms, leadS, rate = 1, burstMs = 1) => (Math.floor(ms / burstMs) * burstMs / 1000) * rate + leadS;

/** A LibavPlayer without its constructor (no WebGL): the fields the constructor sets (test/engine/unit.js). */
function player(extra) {
  const p = Object.create(P);
  Object.assign(p, {
    meta: { duration: 30, size: 1e6 }, cfg: {}, mem: budgets(), fps: 30, n: 900, gen: 0, startT: 0, queue: [],
    requesting: false, eof: false, playing: false, pauseT: 0, shownT: null, seekTarget: null, hold: null, tsSeen: [],
    vdec: null, adec: null, outCount: 0, ac: null, rate: 1, loop: false, loopEnabled: false, whenSlow: 'every',
    gl: { drawFrame: noop, drawYuv: noop }, vmode: 'soft', amode: 'soft', pump: noop,
    worker: { msgs: [], postMessage(m) { this.msgs.push(m); }, terminate: noop },
  }, extra);
  if (typeof P.initAudio === 'function') P.initAudio.call(p);
  else { p.audio = []; p.audioOutput = p.createAudioOutput(); }
  return p;
}

/**
 * One playback: `supply(ms)` is how far (media s) the sound is decoded at page time ms, `video.decoded(ms)` the
 * pictures; `stall` [from, to) ms is a main-thread stall (no tick, no decoded data, no events; the audio renders on).
 * `o.onTick(p, ms, ctl)` runs before each tick; `ctl.seekTo(t)` seeks the player and decodes on from media time t.
 */
async function run(sc, o = {}) {
  const sink = o.sink ?? 'worklet';
  const model = new AudioModel({ aheadMs: sc.aheadMs ?? 10, worklet: sink !== 'buffer-source', addModuleFails: sink === 'refused', seconds: sc.ms / 1000 + 2 });
  Object.assign(ctx, blobUrls(model), { AudioWorkletNode: model.workletNodeClass(), AudioContext: function AudioContext() { return model; } });
  ctx.perfNow = 0;
  ended.length = 0;
  const video = sc.video ? { decodedT: 0, fps: 30 } : null;
  const p = player({
    vmode: video ? 'soft' : 'none', meta: { duration: sc.duration ?? 30, size: 1e6 },
    info: { audio: { codec: 'aac', sampleRate: SR, channels: 2 }, video: video ? { codec: 'hevc', fps: 30 } : null },
    ...(o.onSlowTile ? { cfg: { onSlowTile: o.onSlowTile } } : {}),
  });
  P.ensureAudio.call(p);
  await new Promise(setImmediate);
  let decodedIdx = 0;
  const deliver = (untilT) => {
    const endIdx = sc.duration ? Math.round(sc.duration * SR) : Infinity;
    while (decodedIdx < endIdx && (decodedIdx + FRAME) / SR <= untilT + 1e-12) {
      const n = Math.min(FRAME, endIdx - decodedIdx);
      P.addAudio.call(p, decodedIdx / SR, SR, indexedPlanes(decodedIdx, n));
      decodedIdx += n;
    }
    if (decodedIdx >= endIdx && !p.eof) p.eof = true;
  };
  if (video) P.addFrame.call(p, frame(0));
  deliver(sc.supply(0));
  o.beforePlay?.(p);
  P.play.call(p);
  const ctl = {
    seekTo(t) {
      P.seekAbs.call(p, t, true);
      decodedIdx = Math.round(t * SR);
    },
  };
  let nextTick = 0;
  for (let ms = 0; ms <= sc.ms; ms++) {
    model.renderUntilPage(ms);
    if (sc.stall && ms >= sc.stall[0] && ms < sc.stall[1]) continue;
    ctx.perfNow = ms;
    model.fireEnded();
    deliver(sc.supply(ms));
    if (video) {
      const until = sc.video.decoded(ms);
      while (video.decodedT + 1 / video.fps <= until) {
        video.decodedT += 1 / video.fps;
        P.addFrame.call(p, frame(+video.decodedT.toFixed(6)));
      }
    }
    if (ms >= nextTick) {
      o.onTick?.(p, ms, ctl);
      P.tick.call(p);
      nextTick = ms + 1000 / 60;
    }
    if (ms % 10 === 0) await new Promise(setImmediate);
  }
  const a = analyse(model, sc.ms);
  const kind = p.audioOutput.sinkKind ?? 'buffer-source';
  return { a, p, model, kind, decodedIdx };
}

const SCENARIOS = {
  'video-every-0.5x': {
    ms: 5000, supply: (ms) => lead(ms, 0.5),
    video: { decoded: (ms) => (ms / 1000) * 0.5 + 0.2 },
  },
  'heavy-0.8x-bursty': { ms: 4000, supply: (ms) => lead(ms, 0.3, 0.8, 60) },
  'jitter-stall-200ms': { ms: 3000, stall: [1500, 1700], supply: (ms) => lead(ms, 0.03, 1, 20) },
  'steady-stall-200ms': { ms: 3000, stall: [1500, 1700], supply: (ms) => lead(ms, 0.1, 1, 20) },
  'short-clip': { ms: 1500, duration: 0.08, supply: () => 1 },
  'short-tail-trickle': { ms: 3000, duration: 0.6, supply: (ms) => (ms < 300 ? lead(ms, 0.5) : ms < 900 ? 0.5 : 1) },
};

const brief = (a) => JSON.stringify({ repeatedMs: a.repeatedMs, repeats: a.repeats.slice(0, 4), skips: a.skips.length,
  skippedMs: a.skippedMs, gaps: a.gaps.slice(0, 4), dips: a.dips, hardEdges: a.hardEdges.slice(0, 4), firstMs: a.firstSoundMs });

module.exports = { run, SCENARIOS, ctx };
if (require.main === module) test.after(() => finish('audio underrun: all tests ran'));
for (const sink of require.main === module ? ['worklet', 'buffer-source', 'refused'] : []) {
  test(`video decoded at 0.5x under whenSlow 'every' never replays heard sound (${sink})`, async () => {
    const { a, kind } = await run(SCENARIOS['video-every-0.5x'], { sink });
    assert.equal(kind, sink === 'worklet' ? 'worklet' : 'buffer-source');
    assert.ok(a.heard > 0, `no sound: ${brief(a)}`);
    assert.equal(a.repeatedMs, 0, `the clock re-anchor rewound the sound: ${brief(a)}`);
    assert.deepEqual(a.hardEdges, [], `a click: ${brief(a)}`);
  });

  test(`onSlowTile 'hold' waits silent at the heard sample and goes on from it: no repeat, no skip (${sink})`, async () => {
    const { a } = await run(SCENARIOS['video-every-0.5x'], { sink, onSlowTile: 'hold' });
    assert.equal(a.repeatedMs, 0, brief(a));
    assert.ok(a.skippedMs <= 1, `held sound skipped: ${brief(a)}`);
    assert.ok(a.gaps.length >= 1, `the hold never waited: ${brief(a)}`);
    assert.deepEqual(a.hardEdges, [], brief(a));
  });

  for (const name of ['heavy-0.8x-bursty', 'jitter-stall-200ms', 'steady-stall-200ms']) {
    test(`${name}: zero repeated samples, fades only at real underruns (${sink})`, async () => {
      const { a } = await run(SCENARIOS[name], { sink });
      assert.equal(a.repeatedMs, 0, brief(a));
      assert.deepEqual(a.hardEdges, [], `a hard edge: ${brief(a)}`);
      assert.ok(a.dips <= 2 * a.gaps.length + 2, `dips without underruns: ${brief(a)}`);
      // 0.1 s decoded ahead cannot cover a 0.2 s stall: one real underrun, faded out and in.
      if (name === 'steady-stall-200ms') assert.ok(a.gaps.length <= 1, brief(a));
    });
  }

  for (const name of ['short-clip', 'short-tail-trickle']) {
    test(`${name}: below the watermark it still plays, every sample once, and ends (${sink})`, async () => {
      const sc = SCENARIOS[name];
      const { a, p, decodedIdx } = await run(sc, { sink });
      assert.equal(a.repeatedMs, 0, brief(a));
      assert.ok(a.heard > 0, `never left buffering: ${brief(a)}`);
      assert.ok(a.lastIndex >= decodedIdx - 1 - Math.round(0.012 * SR), `the tail was not drained (${a.lastIndex} of ${decodedIdx}): ${brief(a)}`);
      assert.equal(p.playing, false, 'still playing (hung in buffering) after the end');
      assert.equal(ended.length, 1, 'no end reported');
    });
  }
}

// --- Compare: the sound tile is heard only while the group plays at real time (GroupCadence, onSlowTile 'mute') ---

/**
 * The page's side of a Compare group around one engine (media/playback/player.ts): the lockstep holds the clock on its
 * picture while `held(ms)`, and GroupCadence gates the sound from what the clock actually does.
 */
function compareGroup(o) {
  const cadence = new ctx.VpePlayback.sync.GroupCadence();
  const gate = { open: null, opened: [], closed: [] };
  const send = (p, ms, open) => {
    if (gate.open === open) return;
    gate.open = open;
    (open ? gate.opened : gate.closed).push(ms);
    P.setGroupGate.call(p, open);
  };
  return {
    gate,
    beforePlay: (p) => send(p, 0, cadence.start(o.ready)),
    onTick: (p, ms) => {
      const held = o.held(ms);
      if (held && p.shownT !== null) P.holdAt.call(p, p.shownT);
      send(p, ms, cadence.step({ ms, sec: p.now(), rate: 1, fps: 30, offCadence: held }));
    },
  };
}
/** Rendered sound between page times [from, to) ms (the render position runs `aheadMs` ahead of the page). */
const heardIn = (model, from, to) => {
  let n = 0;
  for (let i = Math.round((from / 1000) * SR); i < Math.min(model.rendered, Math.round((to / 1000) * SR)); i++) if (model.out1[i] > 1e-9) n++;
  return (n / SR) * 1000;
};
const COMPARE = { ms: 2000, supply: (ms) => lead(ms, 0.5), video: { decoded: (ms) => ms / 1000 + 0.3 } };

for (const sink of require.main === module ? ['worklet', 'buffer-source'] : []) {
  test(`Compare, nine tiles: a start below real time is silent, then fades in once real time holds (${sink})`, async () => {
    // Followers not ready at the start; for 200 ms the lockstep holds the clock every other tick (it runs at half speed).
    const group = compareGroup({ ready: false, held: (ms) => ms < 200 && Math.floor(ms / 16) % 2 === 0 });
    const { a, model } = await run(COMPARE, { sink, beforePlay: group.beforePlay, onTick: group.onTick });
    const opened = group.gate.opened[0];
    assert.ok(opened >= 200, `opened during the ramp (${opened} ms)`);
    assert.equal(heardIn(model, 0, opened), 0, `sluggish sound during the ramp: ${brief(a)}`);
    assert.ok(heardIn(model, opened + 100, COMPARE.ms) > 1000, `no sound once real time held: ${brief(a)}`);
    assert.equal(a.repeatedMs, 0, brief(a));
    assert.deepEqual(a.hardEdges, [], `a click: ${brief(a)}`);
  });

  test(`Compare: a tile held mid-playback mutes the sound cleanly until real time resumes (${sink})`, async () => {
    const group = compareGroup({ ready: true, held: (ms) => ms >= 800 && ms < 1100 });
    const { a, model } = await run(COMPARE, { sink, beforePlay: group.beforePlay, onTick: group.onTick });
    const [closed] = group.gate.closed;
    const reopened = group.gate.opened.find((ms) => ms > closed);
    assert.ok(closed >= 800 && closed < 820 && reopened >= 1100, JSON.stringify(group.gate));
    assert.ok(heardIn(model, 0, 800) > 500, `sound before the hold: ${brief(a)}`);
    assert.equal(heardIn(model, closed + 40, reopened), 0, `sound while held: ${brief(a)}`);
    assert.ok(heardIn(model, reopened + 100, COMPARE.ms) > 500, `no sound after: ${brief(a)}`);
    assert.equal(a.repeatedMs, 0, brief(a));
    assert.deepEqual(a.hardEdges, [], `a click: ${brief(a)}`);
  });

  test(`Compare, two tiles ready at once: the sound starts as soon as alone, no added delay (${sink})`, async () => {
    const solo = await run(COMPARE, { sink });
    const group = compareGroup({ ready: true, held: () => false });
    const { a } = await run(COMPARE, { sink, beforePlay: group.beforePlay, onTick: group.onTick });
    assert.deepEqual(group.gate.closed, [], 'never gated');
    assert.equal(a.firstSoundMs, solo.a.firstSoundMs, `first sound ${a.firstSoundMs} ms vs ${solo.a.firstSoundMs} ms alone`);
    assert.equal(a.repeatedMs, 0, brief(a));
  });
}

// --- Compare: only the tile heard holds the group clock for its sound ------------------------------------------------

// The sound runs out at 0.2 s while the pictures go on: a heard tile holds its clock on the sound, a leader tile that
// is not the sound tile has nothing to hold for (the follower that is heard would play early, then go silent).
const DRY = { ms: 400, supply: () => 0.2, video: { decoded: (ms) => ms / 1000 + 0.3 } };
for (const sink of require.main === module ? ['worklet'] : []) {
  test(`a leader tile that is not the sound tile runs on when its sound runs out; a heard one holds (${sink})`, async () => {
    const heard = await run(DRY, { sink });
    const quiet = await run(DRY, { sink, beforePlay: (p) => { p.wantsAudio = false; } });
    assert.ok(heard.p.now() < 0.3, `the heard tile did not hold on its sound: ${heard.p.now().toFixed(3)} s`);
    assert.ok(quiet.p.now() > 0.35, `the leader that is not heard held the group on sound it does not play: ${quiet.p.now().toFixed(3)} s`);
  });
}

// --- AudioOutput directly on the model: what drained by itself was heard too --------------------------------------

/**
 * One AudioOutput on the sample-accurate model, fed `ms` of PCM from media 0 on `sink`: indexed at the context's rate,
 * or `o.planes(startIdx, n)` at `o.rate`.
 */
async function directOutput(sink, ms, o = {}) {
  const rate = o.rate ?? SR;
  const planesAt = o.planes ?? indexedPlanes;
  const core = require('../../media/dist/playback-core');
  const { createVirtualClock } = require('../lib/virtual-clock');
  const model = new AudioModel({ aheadMs: 10, worklet: sink === 'worklet', seconds: 2 });
  const globals = { ...blobUrls(model), AudioWorkletNode: model.workletNodeClass() };
  const shared = new core.SharedAudioContext({ create: () => model, worklet: sink === 'worklet' ? globals : null });
  const lease = shared.lease();
  const chosen = sink === 'worklet' ? await core.createWorkletSink(lease, globals) : new core.BufferSourceSink(lease);
  assert.ok(chosen, `no ${sink} sink`);
  const total = Math.round((ms / 1000) * rate);
  const chunks = [];
  for (let i = 0; i < total; i += FRAME) {
    const n = Math.min(FRAME, total - i);
    chunks.push({ t: i / rate, dur: n / rate, buf: new core.PcmBlock(planesAt(i, n), rate), src: null });
  }
  const clock = createVirtualClock();
  const output = new core.AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => true, hidden: () => false, enabled: () => true, chunks: () => chunks, onRunning() {}, onAutoplayMute() {},
    beforeWakeEnds: () => () => {}, stretch: () => undefined,
  });
  output.attach(lease, chosen);
  output.play();
  let pageMs = 0;
  const anchorAt = (mediaT) => {
    output.updateLive(mediaT);
    output.onAnchor({ mediaT, at: clock.now(), rate: 1 });
    output.schedule(mediaT, true);
  };
  const renderFor = async (span) => {
    for (const end = pageMs + span; pageMs < end; pageMs++) {
      model.renderUntilPage(pageMs);
      model.fireEnded();
      clock.advance(1);
      await new Promise(setImmediate);
    }
  };
  return { model, output, shared, anchorAt, renderFor, pageMs: () => pageMs };
}

for (const sink of require.main === module ? ['worklet', 'buffer-source'] : []) {
  test(`a voice that drained by itself counts as heard: a backward re-anchor without a seek replays nothing (${sink})`, async () => {
    const d = await directOutput(sink, 100);
    d.anchorAt(0);
    await d.renderFor(160);
    assert.equal(d.output.sources.size, 0, 'every voice reported ended');
    assert.ok(d.output.heardUntil >= 0.1 - 1e-6, `heard only up to ${d.output.heardUntil}`);
    d.anchorAt(0.05);
    await d.renderFor(120);
    const a = analyse(d.model, d.pageMs());
    assert.ok(a.heard > 0, brief(a));
    assert.equal(a.repeatedMs, 0, `drained sound replayed: ${brief(a)}`);
    d.output.dispose();
    d.shared.dispose();
  });
}

const sine = (hz, rate) => (startIdx, n) => [Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * (startIdx + i)) / rate))];
const rms = (x, from, to) => { let e = 0; for (let n = from; n < to; n++) e += x[n] * x[n]; return Math.sqrt(e / (to - from)); };

for (const sink of require.main === module ? ['worklet'] : []) {
  test(`96 kHz sound on a 48 kHz context is band-limited: a 36 kHz tone leaves no 12 kHz alias, 1 kHz passes (${sink})`, async () => {
    const level = async (hz) => {
      const d = await directOutput(sink, 200, { rate: 96000, planes: sine(hz, 96000) });
      d.anchorAt(0);
      await d.renderFor(220);
      // The steady middle: past the fade-in, before the last voice fades out.
      const r = rms(d.model.out0, Math.round(0.05 * SR), Math.round(0.15 * SR));
      d.output.dispose();
      d.shared.dispose();
      return r;
    };
    const alias = await level(36000);
    const pass = await level(1000);
    assert.ok(pass > 0.69 && pass < 0.72, `the pass band is not unity: rms ${pass}`);
    assert.ok(alias < 0.01, `a 36 kHz tone aliased into the audible band at rms ${alias} (full scale 0.707)`);
  });
}
