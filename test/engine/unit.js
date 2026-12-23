#!/usr/bin/env node
// Regression checks for engine.js / pool.js logic that runs without a browser:
// LibavPlayer runs with stub decoders, clocks and workers. Playback in a real page is covered by test/vscode.
//
//   node test/host/run_all.js
'use strict';
const { finish } = require('../lib/finish');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { budgets } = require('../../media/dist/engine-core').memBudget;

const media = path.join(__dirname, '..', '..', 'media');
const ctx = { performance: { now: () => ctx.perfNow }, perfNow: 0, console, setTimeout, clearTimeout, queueMicrotask, AbortController, globalThis: null };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(media, 'dist/platform-core.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(media, 'gl-renderer.js'), 'utf8'), ctx);
for (const file of ['dist/playback-core.js', 'dist/engine-core.js', 'decoder-boot.js']) {
  vm.runInContext(fs.readFileSync(path.join(media, file), 'utf8'), ctx, { filename: file });
}
vm.runInContext(`${fs.readFileSync(path.join(media, 'engine.js'), 'utf8')}\n;globalThis.createEngine = createEngine;`, ctx);
const noop = () => {};
const posted = [];
const { LibavPlayer } = ctx.createEngine({
  host: new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage: (m) => posted.push(m) }, page: undefined }), canvas: {}, log: noop, showMessage: noop, getState: noop, setMuteUi: noop, toast: noop,
  onMeta: noop, onReady: noop,
});
const P = LibavPlayer.prototype;
ctx.Worker = class { constructor() { this.msgs = []; } postMessage(m) { this.msgs.push(m); } terminate() { this.dead = true; } };
vm.runInContext(fs.readFileSync(path.join(media, 'pool.js'), 'utf8'), ctx);

/** `fake` as the decoder the player's WebCodecs stage opens with `open`. */
function openAs(kind, fake, open) {
  const saved = ctx[kind];
  ctx[kind] = function () { return Object.assign(fake, { configure: noop }); };
  try { open(); } finally { ctx[kind] = saved; }
}

/** A LibavPlayer without its constructor (no WebGL): the fields the constructor sets, and its open WebCodecs decoders. */
function player({ vconf, aconf, vdec, adec, ...extra } = {}, prototype = P) {
  const p = Object.create(prototype);
  Object.assign(p, {
    meta: { duration: 10, size: 1e6 }, cfg: {}, mem: budgets(), fps: 30, n: 300, gen: 0, startT: 0, queue: [],
    requesting: false, eof: false, playing: false, pauseT: 0, shownT: null, seekTarget: null, hold: null, tsSeen: [],
    ac: null, rate: 1, loop: true, whenSlow: 'every',
    gl: { drawFrame: noop, drawYuv: noop }, vmode: 'soft', amode: 'soft', worker: { msgs: [], postMessage(m) { this.msgs.push(m); }, terminate: noop },
  });
  // Getters on the prototype (decodeRate, mediaRate) can't be assigned: stub them as own values.
  for (const [k, val] of Object.entries(extra)) {
    const d = Object.getOwnPropertyDescriptor(P, k);
    if (d && d.get && !d.set) Object.defineProperty(p, k, { value: val, writable: true, configurable: true, enumerable: true });
    else p[k] = val;
  }
  p.audioOutput = p.createAudioOutput();
  if (p.ac) p.attachAudio(p.ac);
  if (vconf) p.webCodecs().useVideo(vconf);
  if (aconf) p.webCodecs().useAudio(aconf);
  if (vdec) openAs('VideoDecoder', vdec, () => p.webCodecs().openVideo());
  if (adec) openAs('AudioDecoder', adec, () => p.webCodecs().openAudio());
  return p;
}
const fakeGain = () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} }, connect() {}, disconnect() {} });
const fakeSource = () => ({ buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} });
const fakeAc = () => ({
  currentTime: 0, state: 'running', sampleRate: 48000, destination: {}, onstatechange: null,
  close: async () => {}, suspend: async () => {}, resume: async () => {}, createGain: fakeGain, createBufferSource: fakeSource,
  createBuffer: (ch, n, sr) => ({ numberOfChannels: ch, length: n, sampleRate: sr, duration: n / sr, data: [], copyToChannel() {}, getChannelData: () => new Float32Array(n) }),
});
const frame = (t) => ({ t, yuv: {}, bytes: 1 });

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('remote playback holds through loading and seeking and never rewinds during a blackout', () => {
  ctx.perfNow = 0;
  const p = player({ remoteStream: true, amode: 'none', pump: noop });
  p.play();
  for (; ctx.perfNow < 3000; ctx.perfNow += 10) {
    p.tick();
    assert.strictEqual(p.playbackPhase(), 'loading');
    assert.strictEqual(p.now(), 0);
  }
  p.addFrame(frame(0));
  p.tick();
  assert.strictEqual(p.playbackPhase(), 'playing');
  for (let i = 1; i <= 30; i++) {
    p.addFrame(frame(i / 30));
    ctx.perfNow = 3000 + i * 1000 / 30;
    p.tick();
  }
  let previous = p.now();
  for (let t = 4010; t <= 5500; t += 10) {
    ctx.perfNow = t;
    assert.ok(p.now() >= previous, 'reading the clock between render ticks must be monotonic');
    previous = p.now();
    p.tick();
    assert.ok(p.now() >= previous, 'starvation must not rewind the clock');
    previous = p.now();
  }
  assert.ok(p.waitPic, 'the blackout reached the starvation path');
  assert.ok(previous <= p.shownT + 0.15 + 1e-6, 'playhead stayed near the frozen picture');
  for (let i = 4; i <= 20; i++) p.addFrame(frame(1 + i / 30));
  p.tick();
  assert.ok(p.shownT > 1 && p.now() >= previous, 'picture and clock resume together');

  p.seekAbs(5);
  for (let i = 0; i < 20; i++) {
    ctx.perfNow += 10;
    p.tick();
    assert.strictEqual(p.playbackPhase(), 'seeking');
    assert.strictEqual(p.now(), 5);
  }
  p.addFrame(frame(5));
  p.tick();
  p.pause();
  ctx.perfNow += 1000;
  assert.strictEqual(p.playbackPhase(), 'paused');
  assert.strictEqual(p.now(), 5);
});

test('frame count: a stream without a duration has an unknown count (0), not one frame; one frame still counts 1', async () => {
  const counts = (p) => [p.n, p.meta.frames];
  const rate = (meta) => { const p = player({ meta, n: 0 }); p.setFrameRate(30); return counts(p); };
  assert.deepStrictEqual(rate({ size: 1e6 }), [0, 0], 'measured rate, no duration (Matroska without one)');
  assert.deepStrictEqual(rate({ duration: 3 }), [90, 90]);
  assert.deepStrictEqual(rate({ duration: 1 / 30 }), [1, 1], 'a known one-frame clip');
  const video = { fps: 30, sourceWidth: 640, sourceHeight: 360 };
  const native = async (duration) => {
    const p = player({ meta: { size: 1e6 }, n: 0, cfg: { native: true }, setupHdr: noop, updateNativeSize: noop,
      gl: { drawFrame: noop, drawYuv: noop, prepareNative: noop } });
    await p.onStreams({ native: true, video, audio: null, ...(duration ? { duration } : {}) });
    return counts(p);
  };
  assert.deepStrictEqual(await native(0), [0, 0], 'native ffmpeg, no duration (a live stream)');
  assert.deepStrictEqual(await native(3), [90, 90]);
});

test('shown frame numbers tolerate rounded PTS without advancing for snapped rates', () => {
  const rounded = player({ startT: 0.007, shownT: 0.073, fps: 30, info: { video: { fps: 30 } } });
  assert.strictEqual(rounded.currentFrame(), 2);
  const fractional = player({ meta: { duration: 11 }, info: { video: { fps: 29.9 } }, shownT: 300 / 29.9 });
  fractional.setFrameRate(29.9);
  assert.strictEqual(fractional.fps, 30000 / 1001);
  assert.strictEqual(fractional.currentFrame(), 300);
  // After the rates have drifted by multiple pictures, a step by label still advances.
  fractional.meta.duration = 31;
  fractional.setFrameRate(29.9);
  fractional.shownT = 900 / 29.9;
  let target;
  fractional.seekTime = (t) => { target = t; };
  fractional.seekFrame(fractional.currentFrame() + 1);
  assert.strictEqual(target, 901.5 / 29.9);
  assert.strictEqual(player({ shownT: 300.7 / 30, n: 400 }).currentFrame(), 300);
  assert.strictEqual(player({ shownT: 12 / 30, info: { video: { fps: 600 } } }).currentFrame(), 12);
});

test('a paused seek to frame i shows the picture numbered i, also when pictures sit late in their slots', () => {
  // A file joined from clips (or with a gap): after the gap every picture starts 0.88 of a frame into its slot.
  ctx.perfNow = 0;
  const slot = (k) => (k + 0.88) / 30;
  const p = player({ shownT: slot(98), pauseT: slot(98) });
  P.anchor.call(p, slot(98));
  assert.strictEqual(p.currentFrame(), 98);
  P.seekFrame.call(p, 99, true);
  for (const k of [97, 98, 99, 100]) P.addFrame.call(p, frame(slot(k)));
  assert.strictEqual(p.seekTarget, null);
  P.tick.call(p);
  assert.strictEqual(p.currentFrame(), 99, 'a step forward moves to the next picture');
  // Pictures on their slots are unchanged: frame i is the picture at i / fps.
  const q = player({ shownT: 10 / 30, pauseT: 10 / 30 });
  P.anchor.call(q, 10 / 30);
  P.seekFrame.call(q, 11, true);
  for (const k of [9, 10, 11, 12]) P.addFrame.call(q, frame(k / 30));
  P.tick.call(q);
  assert.strictEqual(q.currentFrame(), 11);
});

test('#5 ms-rounded audio chunks are placed back to back', () => {
  const p = player({ ac: fakeAc() });
  const n = 1024;
  const sr = 44100;
  const plane = [new Float32Array(n)];
  // MKV: 1024-sample AAC frames at 23.2 ms, stored rounded to whole ms.
  for (let i = 0; i < 50; i++) P.addAudio.call(p, Math.round((i * n) / sr * 1000) / 1000, sr, plane);
  for (let i = 1; i < p.audio.length; i++) assert.strictEqual(p.audio[i].t, p.audio[i - 1].t + p.audio[i - 1].dur, `chunk ${i} not contiguous`);
  // A real gap (100 ms) is kept.
  const last = p.audio[p.audio.length - 1];
  P.addAudio.call(p, last.t + last.dur + 0.1, sr, plane);
  assert.ok(Math.abs(p.audio[p.audio.length - 1].t - (last.t + last.dur + 0.1)) < 1e-9);
});

test('#6 the clock waits for an accurate seek and starts at its target', () => {
  ctx.perfNow = 0;
  const p = player({ playing: true });
  P.anchor.call(p, 0);
  P.seekAbs.call(p, 5);
  ctx.perfNow = 2000; // a slow seek: 2 s until its frame
  assert.strictEqual(P.now.call(p), 5);
  P.addFrame.call(p, frame(4.99));
  P.addFrame.call(p, frame(5.02));
  assert.strictEqual(p.seekTarget, null);
  assert.strictEqual(P.now.call(p), 5);
  P.tick.call(p);
  assert.ok(!p.behindUntil, 'a slow seek counted as decoding behind');
  ctx.perfNow = 2500;
  assert.ok(Math.abs(P.now.call(p) - 5.5) < 1e-9);
});

test('user seeks, pause and rate changes forget a slow episode; keyframe skips do not', () => {
  const slow = () => {
    const p = player({ playing: true, whenSlow: 'skip', shownT: 0, meta: { duration: 60, size: 1e6 } });
    P.anchor.call(p, 0);
    p.catchUpPolicy.nothingToSkip();
    p.behindUntil = 1e9;
    P.skipTo.call(p, 5);
    P.skipTo.call(p, 10);
    assert.deepEqual([p.autoEvery, p.catchUpPolicy.state.skips.length, !!p.behindUntil], [true, 2, true],
      'internal keyframe skips keep the episode');
    return p;
  };
  const forgot = (p, how) => assert.deepEqual([p.autoEvery, p.catchUpPolicy.state.skips.length, p.behindUntil],
    [false, 0, 0], how);
  ctx.perfNow = 1000;
  let p = slow();
  P.setRate.call(p, 0.5);
  forgot(p, 'setRate');
  p = slow();
  P.pause.call(p);
  forgot(p, 'pause');
  p = slow();
  P.seekTime.call(p, 20);
  forgot(p, 'seek');
});

test('#6 every-frame mode keeps up when frames are decoded past the clock', () => {
  ctx.perfNow = 0;
  const p = player({ playing: true, fps: 120, amode: 'none', eof: true, shownT: 0 });
  P.anchor.call(p, 0);
  for (let i = 0; i <= 240; i++) p.queue.push(frame(i / 120));
  p.behindUntil = 1e9;
  ctx.perfNow = 1000;
  P.tick.call(p);
  assert.ok(Math.abs(p.shownT - 1) < 1 / 120 + 1e-9, `showed ${p.shownT}, expected the newest due frame near 1 s`);
  assert.ok(Math.abs(P.now.call(p) - 1) < 1e-9, 'the clock was pulled back');
  // Decoding behind (nothing decoded past the clock): the oldest due frame, the clock waits.
  const q = player({ playing: true, fps: 30, amode: 'none' });
  ctx.perfNow = 0;
  P.anchor.call(q, 0);
  for (let i = 0; i < 6; i++) q.queue.push(frame(i / 30));
  q.behindUntil = 1e9;
  ctx.perfNow = 1000;
  P.tick.call(q);
  assert.strictEqual(q.shownT, 0);
  assert.strictEqual(P.now.call(q), 0);
});

/** Playing at media time t on the timer clock (a picture already shown: before the first one the clock holds). */
function playingAt(p, t) { ctx.perfNow = 0; p.playing = true; if (p.shownT === null) p.shownT = t; P.anchor.call(p, t); }
const audioItem = (t, dur) => ({ t, dur, buf: null, src: null });

test('#8a sound that outlasts the picture is not cut', () => {
  const p = player({ eof: true, lastT: 2, loop: false, shownCount: 60, meta: { duration: 5 } }); // the sound's 5 s
  p.audio.push(audioItem(4.5, 0.5));
  playingAt(p, 2.5);
  P.tick.call(p);
  assert.ok(p.playing, 'stopped at the last frame although sound runs to 5 s');
  playingAt(p, 5.01);
  P.tick.call(p);
  assert.ok(!p.playing);
});

test('#8b sound only: the loop comes at the end of the sound', () => {
  const p = player({ vmode: 'none', eof: true, startT: null, meta: { duration: 5 } }); // declares the 5 s it has
  p.audio.push(audioItem(4.5, 0.5));
  playingAt(p, 3.5); // eof arrives ~1.5 s before the sound is played
  P.tick.call(p);
  assert.strictEqual(p.gen, 0, 'looped 1.5 s early');
  playingAt(p, 5.01);
  P.tick.call(p);
  assert.strictEqual(p.gen, 1);
});

// Where Play starts is PlaybackCore's one decision (media/playback/player.ts playStart): the engine plays where it is.
test('#8c play after the end moves nothing (loop off): no seek, no new generation', () => {
  const p = player({ eof: true, lastT: 2, loop: false, startT: 0, shownCount: 60, shownT: 2, meta: { duration: 2.033 } });
  playingAt(p, 2.1);
  P.tick.call(p);
  assert.ok(!p.playing);
  const seeks = p.worker.msgs.filter((m) => m.type === 'seek').length;
  P.play.call(p);
  assert.ok(p.playing);
  assert.strictEqual(p.gen, 0, 'play after the end started a new generation');
  assert.strictEqual(p.seekTarget, null, 'play after the end sought by itself');
  assert.strictEqual(p.worker.msgs.filter((m) => m.type === 'seek').length, seeks, 'play after the end asked the worker to seek');
});

test('Play after a failed seek asks the worker for nothing by itself: PlaybackCore sends the target again', () => {
  const p = player({ shownT: 1, loop: false });
  p.seekTime(3);
  const gen = p.gen;
  for (let i = 0; i < 3; i++) p.onWorker({ type: 'error', gen, where: 'seek', message: 'damaged packet' });
  const seeks = p.worker.msgs.filter((m) => m.type === 'seek').length;
  p.play();
  assert.ok(p.playing);
  assert.strictEqual(p.gen, gen, 'Play started a new generation by itself');
  assert.strictEqual(p.worker.msgs.filter((m) => m.type === 'seek').length, seeks, 'Play sought again by itself');
});

for (const [cache, target, decoded] of [
  ['forward queue', 2, [2, 3]],
  ['backward cache', 0.5, [0.5, 1, 2, 3]],
]) {
  test(`Play follows a seek from the ${cache} after playback stopped`, () => {
    const p = player({ shownT: 1, loop: false, amode: 'none' });
    playingAt(p, 12);
    p.tick();
    assert.ok(!p.playing, 'the engine stopped after exceeding the declared duration without EOF');
    for (const t of decoded) p.addFrame(frame(t));
    if (decoded[0] < 1) p.seekTime(1); // the picture before 1 s is passed, not dropped
    const requests = () => p.worker.msgs.filter((m) => m.type === 'seek').length;
    const before = requests();
    p.seekTime(target);
    assert.equal(requests(), before, 'the seek lands from memory');
    p.play();
    assert.equal(requests(), before, 'Play keeps running from the cached target');
    assert.ok(Math.abs(p.now() - target) < 1e-6);
  });
}

test('#8d WebCodecs: eof waits for the decoder flush', async () => {
  let done;
  const vdec = { state: 'configured', decodeQueueSize: 0, flush: () => new Promise((r) => { done = r; }) };
  const p = player({ vmode: 'webcodecs', vdec });
  P.onBatch.call(p, { gen: 0, eof: true, video: [], audio: [] });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!p.eof, 'eof set before the flush finished');
  done();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(p.eof);
});

test('DecodePipeline: a late answer during the end flush does not read past the end', async () => {
  let done;
  const vdec = { state: 'configured', decodeQueueSize: 0, flush: () => new Promise((r) => { done = r; }) };
  const p = player({ vmode: 'webcodecs', vdec });
  P.onBatch.call(p, { gen: 0, eof: true, video: [], audio: [] });
  p.worker.msgs.length = 0;
  await p.onWorker({ type: 'seeked', gen: 0 });
  assert.ok(p.requesting && !p.worker.msgs.some((m) => m.type === 'more'), 'a read went out while the decoders flushed');
  done();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(p.eof && !p.requesting);
});

test('DecodePipeline: WebCodecs giving up is a rendition change, and its configured reply seeks again', () => {
  const seeks = [];
  const p = player({ vmode: 'webcodecs', info: { video: { width: 320, height: 180 } }, shownT: 2, seekAbs: (t) => seeks.push(t) });
  p.noteRendition();
  assert.strictEqual(JSON.stringify(p.pipeline().rendition), '{"width":320,"height":180,"lossy":false,"route":"webcodecs"}');
  assert.ok(p.pipeline().reconfigure());
  p.onConfigured({ video: 'soft', audio: 'soft' });
  assert.deepStrictEqual(seeks, [2]);
  assert.strictEqual(p.vmode, 'soft');
  assert.strictEqual(p.pipeline().rendition.route, 'wasm');
  assert.strictEqual(p.pipeline().recovery.kind, 'software');
});

test('DecodePipeline: a config error answering the reconfigure to software seeks again instead of waiting forever', async () => {
  const seeks = [];
  const p = player({ vmode: 'webcodecs', info: { video: { width: 320, height: 180 } }, shownT: 2, seekAbs: (t) => seeks.push(t) });
  assert.ok(p.pipeline().reconfigure());
  p.vmode = 'soft';
  await p.onWorker({ type: 'error', where: 'config', message: 'discard failed' });
  assert.deepStrictEqual(seeks, [2]);
  assert.deepStrictEqual({ ...p.pipeline().recovery }, { kind: 'failed', error: 'discard failed' });
  assert.strictEqual(p.pipeline().rendition.route, 'wasm');
});

test('DecodePipeline: a config error at the open neither seeks nor counts as a recovery', async () => {
  const seeks = [];
  const p = player({ vmode: undefined, shownT: null, seekAbs: (t) => seeks.push(t) });
  await p.onWorker({ type: 'error', where: 'config', message: 'discard failed' });
  assert.deepStrictEqual(seeks, []);
  assert.strictEqual(p.pipeline().recovery.kind, 'none');
});

test('DecodePipeline: a videoMode error answering the open-GOP switch ends it with reads reopened', async () => {
  const seeks = [];
  const p = player({ vmode: 'webcodecs', shownT: 1, seekAbs: (t) => seeks.push(t) });
  assert.ok(p.pipeline().switchToSoftware());
  await p.onWorker({ type: 'error', where: 'videoMode', message: 'no decoder' });
  assert.deepStrictEqual({ ...p.pipeline().recovery }, { kind: 'failed', error: 'no decoder' });
  assert.ok(p.pipeline().canRead, 'reads stay closed after the switch failed');
  assert.deepStrictEqual(seeks, []);
});

test('DecodePipeline: an unasked videoMode reply neither switches the decoder nor seeks', () => {
  const p = player({ vmode: 'webcodecs', shownT: 1 });
  p.onVideoMode({ video: 'soft' });
  assert.strictEqual(p.vmode, 'webcodecs');
  assert.strictEqual(p.worker.msgs.length, 0);
});

test('open-GOP fallback preserves the seek target when the key arrives with EOF', async () => {
  const target = 9.5;
  const p = player({ vmode: 'webcodecs', shownT: 1, seekTarget: target, pauseT: target,
    vdec: { state: 'configured', close: noop } });
  p.onBatch({ gen: p.gen, eof: true, video: [{ kind: 'packet', key: true, idr: false, t: 9 }], audio: [] });
  await Promise.resolve(); // let the old batch's EOF handling run before the worker replies
  p.pump();
  assert.deepStrictEqual(p.worker.msgs.map((m) => m.type), ['videoMode']);
  assert.strictEqual(p.seekTarget, target);
  p.onVideoMode({ video: 'soft' });
  assert.strictEqual(p.worker.msgs.at(-1).type, 'seek');
  assert.strictEqual(p.worker.msgs.at(-1).t, target);
});

test('a track switch that rewinds during the end flush reads on (no eof)', async () => {
  let done;
  const vdec = { state: 'configured', decodeQueueSize: 0, flush: () => new Promise((r) => { done = r; }) };
  const p = player({ vmode: 'webcodecs', vdec });
  P.onBatch.call(p, { gen: 0, eof: true, video: [], audio: [] });
  // selectSub's reply (rewound) arrives while the decoder flushes.
  p.pipeline().rewound(); p.catchUp = true;
  p.worker.msgs.length = 0;
  done();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!p.eof, 'eof after the rewind');
  assert.ok(p.worker.msgs.some((m) => m.type === 'more'), 'no read after the rewind');
});

test('#8e no endless loop when nothing ever decodes', () => {
  const p = player({ eof: true, loop: true });
  playingAt(p, 0);
  P.tick.call(p);
  assert.ok(!p.playing, 'looped although nothing was shown or heard');
  assert.strictEqual(p.gen, 0);
});

test('#7 a seek past the last frame shows the last frame', async () => {
  const p = player();
  P.seekAbs.call(p, 9.9);
  P.onBatch.call(p, { gen: 1, eof: false, video: [{ kind: 'yuv', t: 9.5, data: new Uint8Array(1) }, { kind: 'yuv', t: 9.6, data: new Uint8Array(1) }], audio: [] });
  P.onBatch.call(p, { gen: 1, eof: true, video: [], audio: [] });
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(p.seekTarget, null);
  assert.strictEqual(p.queue.length, 1);
  assert.strictEqual(p.queue[0].t, 9.6);
  P.tick.call(p);
  assert.strictEqual(p.shownT, 9.6);
});

test('#10 a WebCodecs error restarts the decoder at a keyframe, then falls back to software', () => {
  const made = [];
  ctx.VideoDecoder = class { constructor(cb) { this.cb = cb; this.state = 'configured'; this.decodeQueueSize = 0; made.push(this); } configure() {} decode() {} close() { this.state = 'closed'; } };
  const p = player({ vmode: 'webcodecs', vconf: {}, gl: { norm16: null } });
  p.webCodecs().openVideo();
  made[0].state = 'closed';
  made[0].cb.error(new Error('damaged packet'));
  assert.strictEqual(made.length, 2, 'no new decoder after the error');
  assert.strictEqual(p.vdec, made[1]);
  made[1].cb.error(new Error('again'));
  made[2].cb.error(new Error('and again'));
  assert.strictEqual(p.vdec, null);
  assert.strictEqual(p.vmode, 'soft');
  const cfg = p.worker.msgs.find((m) => m.type === 'config');
  assert.ok(cfg && cfg.video === 'soft', 'worker not switched to software video');
  P.onConfigured.call(p, { video: 'soft', audio: 'soft' });
  assert.strictEqual(p.gen, 1, 'no re-seek after the switch');
  assert.ok(p.worker.msgs.some((m) => m.type === 'seek'));
});

test('a WebCodecs error reads the picture again from the failure; the end of the file waits for the answer', async () => {
  const { VideoDecoder, EncodedVideoChunk } = ctx;
  const made = [];
  ctx.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
  ctx.VideoDecoder = class {
    constructor(cb) { this.cb = cb; this.state = 'configured'; this.decodeQueueSize = 0; this.chunks = []; made.push(this); }
    configure() {}
    decode(chunk) { this.chunks.push(chunk.timestamp / 2e6); }
    flush() { return new Promise((res, rej) => { this.flushed = { res, rej }; }); }
    close() { this.state = 'closed'; }
    /** As Chromium: closed, the pending flush rejected, the packets it held gone, then the error callback. */
    fail() { this.state = 'closed'; if (this.flushed) this.flushed.rej(new Error('EncodingError')); this.cb.error(new Error('damaged packet')); }
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const pk = (t, key = false) => ({ kind: 'packet', t, key, idr: key ? true : undefined, data: new Uint8Array(1) });
  const file = () => [pk(0, true), pk(0.5), pk(1, true), pk(1.5), pk(2, true), pk(2.5)];
  const vf = (t) => ({ timestamp: Math.round(t * 1e6) * 2, displayWidth: 2, displayHeight: 2, close: noop });
  const start = () => {
    const p = player({ vmode: 'webcodecs', amode: 'none', vconf: {}, noSpill: true, gl: { norm16: null }, addFrame: noop });
    made.length = 0;
    p.webCodecs().openVideo();
    return p;
  };
  const sent = (p, type) => p.worker.msgs.filter((m) => m.type === type);
  try {
    // A short file: every packet and the end of the file are in the decoder's hands when it fails after 0.5 s.
    let p = start();
    p.onBatch({ gen: 0, eof: true, video: file(), audio: [] });
    assert.deepStrictEqual(made[0].chunks, [0, 0.5, 1, 1.5, 2, 2.5]);
    made[0].cb.output(vf(0));
    made[0].cb.output(vf(0.5));
    made[0].fail();
    assert.strictEqual(made.length, 2, 'no new decoder after the error');
    assert.deepStrictEqual(sent(p, 'rereadVideo').map((m) => [m.gen, m.t]), [[0, 0.5]], 'the picture is not asked for again from the last one that came out');
    await tick();
    assert.strictEqual(p.eof, false, 'the failed flush counts as the end of the file');
    p.pump();
    assert.strictEqual(sent(p, 'more').length, 0, 'reads go on before the worker has rewound');
    // A batch read before the rewind arrives late: its picture comes again, it must not reach the new decoder twice.
    p.onBatch({ gen: 0, eof: false, video: [pk(2, true)], audio: [] });
    assert.deepStrictEqual(made[1].chunks, []);
    p.worker.msgs.length = 0;
    await p.onWorker({ type: 'videoReread', gen: 0, rewound: true });
    assert.strictEqual(sent(p, 'more').length, 1, 'no read after the rewind');
    // The worker starts again at the keyframe before the failure: the new decoder takes the first one after it.
    p.onBatch({ gen: 0, eof: true, video: file(), audio: [] });
    assert.deepStrictEqual(made[1].chunks, [1, 1.5, 2, 2.5]);
    assert.strictEqual(p.eof, false);
    made[1].flushed.res();
    await tick();
    assert.strictEqual(p.eof, true, 'no end of the file after the re-read');

    // The worker can't rewind (no timestamps to find the place): the end that was held back is reached after all.
    p = start();
    p.onBatch({ gen: 0, eof: true, video: file(), audio: [] });
    made[0].cb.output(vf(0));
    made[0].fail();
    await tick();
    assert.strictEqual(p.eof, false);
    await p.onWorker({ type: 'videoReread', gen: 0, rewound: false });
    made[1].flushed.res();
    await tick();
    assert.strictEqual(p.eof, true, 'the end of the file is lost when the picture can not be read again');
    assert.strictEqual(sent(p, 'more').length, 0);

    // A damaged keyframe (nothing comes out of the decoder started on it): on at the next one, not the same again.
    p = start();
    p.onBatch({ gen: 0, eof: false, video: file().slice(2), audio: [] });
    made[0].fail();
    assert.deepStrictEqual(sent(p, 'rereadVideo').map((m) => m.t), [1]);
    await p.onWorker({ type: 'videoReread', gen: 0, rewound: true });
    p.onBatch({ gen: 0, eof: false, video: file(), audio: [] });
    assert.deepStrictEqual(made[1].chunks, [2, 2.5]);

    // A seek meanwhile: the answer to the old read is ignored, and the new read is not held up.
    p = start();
    p.onBatch({ gen: 0, eof: false, video: file(), audio: [] });
    made[0].cb.output(vf(0));
    made[0].fail();
    p.worker.msgs.length = 0;
    p.seekAbs(2);
    await p.onWorker({ type: 'videoReread', gen: 0, rewound: true });
    await p.onWorker({ type: 'seeked', gen: 1 });
    assert.strictEqual(sent(p, 'more').length, 1, 'the read after the seek is held up');
    p.onBatch({ gen: 1, eof: false, video: file().slice(4), audio: [] });
    assert.deepStrictEqual(made[made.length - 1].chunks, [2, 2.5], 'the seek does not start at its own keyframe');
  } finally {
    Object.assign(ctx, { VideoDecoder, EncodedVideoChunk });
  }
});

test('decode speed: bursts of frames read sanely, a stalled decoder decays, the pill never says Infinity', () => {
  ctx.perfNow = 1000;
  const p = player({ playing: false });
  P.resetRate.call(p);
  // A software batch: 5 frames in the same millisecond, then nothing for 6 s (VVC 4K at 0.16 fps).
  for (let i = 0; i < 5; i++) P.addFrame.call(p, frame(i / 30));
  assert.strictEqual(p.decodeRate, null, 'a rate from 0 ms of data');
  ctx.perfNow = 1600;
  assert.ok(p.decodeRate < 10, `burst read as ${p.decodeRate} fps`);
  ctx.perfNow = 7000;
  for (let i = 5; i < 10; i++) P.addFrame.call(p, frame(i / 30));
  const r = p.decodeRate;
  assert.ok(Number.isFinite(r) && r > 0.5 && r < 3, `rate ${r}`);
  p.playing = true;
  p.behindUntil = 1e9;
  assert.match(P.status.call(p).text, /^Decoding 0\.0\d× · every frame$/);
  ctx.perfNow = 20000;
  assert.strictEqual(p.decodeRate, 0, 'a decoder that stopped still reads as decoding');
  assert.match(P.status.call(p).text, /^Decoding <0\.01× · every frame$/);
});

test('the sound is the clock only while it plays; without it the clock waits for the picture', () => {
  ctx.perfNow = 0;
  // TrueHD 5.1 that never produced sound: the AudioContext runs, nothing is scheduled.
  const p = player({ ac: fakeAc(), amode: 'soft', playing: true, shownT: 1, queue: [] });
  P.anchor.call(p, 1);
  P.tick.call(p);
  assert.ok(!P.audioMaster.call(p), 'silent sound is the clock');
  ctx.perfNow = 6000; // 6 s of a frozen picture
  P.tick.call(p);
  assert.ok(P.now.call(p) < 1.1, `clock ran on to ${P.now.call(p)} past the frozen picture`);
  ctx.perfNow = 9000;
  P.tick.call(p);
  assert.ok(P.now.call(p) < 1.1, 'clock ran on while waiting');
  // The next frame comes: shown at once, and the clock runs from there (no jump back).
  p.queue.push(frame(1 + 1 / 30));
  P.tick.call(p);
  assert.ok(Math.abs(p.shownT - (1 + 1 / 30)) < 1e-9, `shown ${p.shownT}`);
  const t0 = P.now.call(p);
  ctx.perfNow = 9100;
  assert.ok(P.now.call(p) > t0, 'clock stopped after the frame came');
  // Sound that covers the playhead makes it the clock again.
  const q = player({ ac: fakeAc(), amode: 'soft' });
  P.addAudio.call(q, 0, 48000, [new Float32Array(48000)]);
  P.updateAudioLive.call(q, 0.2);
  assert.ok(P.audioMaster.call(q));
});

test('WebCodecs sound: no file-long backlog, and the built-in decoder takes over when it lags at 2x', async () => {
  ctx.perfNow = 0;
  const adec = { state: 'configured', decodeQueueSize: 400, decode: noop, close() { this.state = 'closed'; } };
  const p = player({ vmode: 'none', amode: 'webcodecs', adec, ac: fakeAc(), playing: true, rate: 2, info: { audio: { codec: 'aac' } }, audioId: 1 });
  P.anchor.call(p, 0);
  ctx.EncodedAudioChunk = class {};
  p.webCodecs().decodeAudio({ t: 8 }); // 8 s of sound sent to the decoder, 2 s out
  delete ctx.EncodedAudioChunk;
  P.addAudio.call(p, 0, 48000, [new Float32Array(96000)]);
  P.pump.call(p);
  assert.ok(!p.worker.msgs.some((m) => m.type === 'more'), 'read more sound while seconds of it wait in the decoder');
  // It comes out at 1x while playing at 2x.
  for (let t = 0; t <= 1200; t += 100) {
    ctx.perfNow = t;
    if (t && t % 200 === 0) { const l = p.audio[p.audio.length - 1]; P.addAudio.call(p, l.t + l.dur, 48000, [new Float32Array(9600)]); }
    P.checkAudioLag.call(p);
  }
  await new Promise((r) => setTimeout(r, 0)); // the switch runs in the track-change queue
  const sel = p.worker.msgs.find((m) => m.type === 'selectAudio');
  assert.ok(sel && sel.mode === 'soft' && sel.id === 1, `lag not detected: ${JSON.stringify(sel)}`);
  // Sound already decoded keeps playing: the re-read continues at its end.
  assert.ok(p.audio.length > 1, 'decoded sound dropped');
  const end = p.audio[p.audio.length - 1].t + p.audio[p.audio.length - 1].dur;
  assert.ok(Math.abs(sel.t - end) < 1e-9, `re-read from ${sel.t}, sound ends at ${end}`);
  await p.onWorker({ type: 'audioSelected', audio: 'soft', rewound: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(p.amode, 'soft');
  const n = p.audio.length;
  // The re-read repeats sound before the end: only what follows is kept, trimmed to the sample.
  P.onBatch.call(p, { gen: 0, eof: false, video: [], audio: [{ kind: 'pcm', t: end - 0.5, sampleRate: 48000, planes: [new Float32Array(24000 + 4800)] }] });
  assert.strictEqual(p.audio.length, n + 1);
  assert.ok(Math.abs(p.audio[n].t - end) < 1e-9 && Math.abs(p.audio[n].dur - 0.1) < 1e-6, `kept ${p.audio[n].t}+${p.audio[n].dur}`);
});

test('WebCodecs sound: an AudioDecoder error hands the sound to the built-in decoder at once', async () => {
  const saved = ctx.AudioDecoder;
  const made = [];
  ctx.AudioDecoder = class {
    constructor(cb) { this.cb = cb; this.state = 'unconfigured'; this.decodeQueueSize = 0; made.push(this); }
    configure() { this.state = 'configured'; }
    decode() {}
    close() { this.state = 'closed'; }
  };
  try {
    ctx.perfNow = 0;
    const p = player({ vmode: 'none', amode: 'webcodecs', aconf: { codec: 'opus' }, ac: fakeAc(), playing: true, info: { audio: { codec: 'opus' } }, audioId: 2 });
    p.webCodecs().openAudio();
    p.webCodecs().reopenAudio(); // a seek replaces the decoder: the old one's late error is no reason to switch
    made[0].cb.error(new Error('stale'));
    await new Promise((r) => setTimeout(r, 0));
    const selected = () => p.worker.msgs.find((m) => m.type === 'selectAudio');
    assert.ok(!selected(), 'an error from a replaced decoder switched the sound');
    made[1].cb.error(new Error('EncodingError: decoding failed'));
    await new Promise((r) => setTimeout(r, 0));
    const sel = selected();
    assert.ok(sel && sel.mode === 'soft' && sel.id === 2, `the sound stayed on a failed AudioDecoder until the next seek: ${JSON.stringify(sel)}`);
    assert.strictEqual(made[1].state, 'closed', 'the failed decoder was not closed');
  } finally {
    ctx.AudioDecoder = saved;
  }
});

test('WebCodecs sound: a corrupt packet fails this file only; a refused configuration fails the codec for the window', async () => {
  const saved = ctx.AudioDecoder;
  const made = [];
  ctx.AudioDecoder = class {
    static async isConfigSupported() { return { supported: true }; }
    constructor(cb) { this.cb = cb; this.state = 'unconfigured'; this.decodeQueueSize = 0; made.push(this); }
    configure() { this.state = 'configured'; }
    decode() {}
    close() { this.state = 'closed'; }
  };
  const domError = (name) => Object.assign(new Error(`${name}: failed`), { name });
  const reports = () => posted.filter((m) => m.type === 'wcFailed').map((m) => m.codec);
  try {
    for (const [codec, name, poisoned] of [['opus', 'EncodingError', false], ['flac', 'NotSupportedError', true]]) {
      const p = player({ vmode: 'none', amode: 'webcodecs', aconf: { codec }, ac: fakeAc(), playing: true, info: { audio: { codec } }, audioId: 1 });
      p.webCodecs().openAudio();
      made.at(-1).cb.error(domError(name));
      await new Promise((r) => setTimeout(r, 0));
      assert.ok(p.worker.msgs.some((m) => m.type === 'selectAudio' && m.mode === 'soft'), `${name}: no switch to the built-in decoder`);
      assert.strictEqual(reports().includes(`audio-${codec}`), poisoned, `${name}: host told the codec failed`);
      const next = await P.audioConfig.call(player({}), { codec, sampleRate: 48000, channels: 2 });
      assert.strictEqual(next.mode === 'webcodecs', !poisoned, `${name}: the next video's sound ${JSON.stringify(next)}`);
    }
  } finally {
    ctx.AudioDecoder = saved;
  }
});

test('#11 a seek inside the decoded queue stops the old sound; skipTo keeps the clock', () => {
  // a) forward seek within the decoded queue stops the scheduled sound
  const p = player();
  playingAt(p, 1);
  for (let i = 30; i < 90; i++) p.queue.push(frame(i / 30));
  let stopped = 0;
  p.sources.add({ stop: () => { stopped++; } });
  P.seekTime.call(p, 2);
  assert.strictEqual(p.gen, 0, 'expected the in-queue path');
  assert.strictEqual(stopped, 1, 'sound scheduled for the old position kept playing');
  // b) skipTo leaves the clock where it is while the decoder catches up.
  const q = player({ meta: { duration: 100 } });
  playingAt(q, 10);
  ctx.perfNow = 500;
  P.skipTo.call(q, 12);
  assert.ok(Math.abs(P.now.call(q) - 10.5) < 1e-9, 'the clock moved');
});

/** A pool in parallel mode with two extra workers, as after trySwitch. */
function parallelPool() {
  const pool = new ctx.DecoderPool('w.js', { multiRead: true, workers: 2, log: false });
  pool.config = { video: 'soft' };
  pool.info = { video: { width: 1920, height: 1080 } };
  pool.vmode = 'soft';
  pool.amode = 'soft';
  pool.startExtras();
  for (const x of pool.extras) x.state = 'ready';
  pool.extrasSettled = true;
  pool.mode = 'parallel';
  pool.lastSeek = { t: 0, fast: false };
  pool.seekPending = false;
  return pool;
}
const tick0 = () => new Promise((r) => setTimeout(r, 0));

test('#12 pool fallback keeps the sound that was read but not handed out', async () => {
  const pool = parallelPool();
  const out = [];
  pool.onmessage = (e) => out.push(e.data);
  pool.lastVT = 2;
  // Handed out up to 1.0 s; read (not handed out) up to 1.5 s; no engine request waiting.
  pool.delivered([{ t: 1 }]);
  pool.audioItems = [{ t: 1.25 }, { t: 1.5 }];
  pool.lastAT = 1.5;
  pool.primaryBusy = true; // a 'more' to the primary is in flight
  pool.fallback('test');
  assert.strictEqual(pool.dropAUpTo, 1, 'sound read but not handed out is lost');
  const seek = pool.primary.msgs.find((m) => m.type === 'seek');
  assert.ok(seek && seek.iid !== undefined, 'internal seek without an id');
  // The in-flight batch was read before the re-seek: dropped (it is read again).
  pool.fromPrimary({ type: 'batch', gen: 0, eof: false, video: [], audio: [{ t: 1.75 }] });
  await tick0();
  assert.ok(!out.some((m) => m.type === 'batch'), 'pre-seek batch handed out (sound twice)');
  // An engine seek's reply is not taken for the internal seek's.
  pool.onSeek({ type: 'seek', gen: 1, t: 5 });
  pool.fromPrimary({ type: 'seeked', gen: 1 });
  await tick0();
  assert.ok(out.some((m) => m.type === 'seeked' && m.gen === 1), 'engine seek reply swallowed');
  assert.strictEqual(pool.internalSeek, 1);
  pool.fromPrimary({ type: 'seeked', gen: 1, iid: seek.iid });
  assert.strictEqual(pool.internalSeek, 0);
});

test('#12 a fallback right after a fast seek stays fast', () => {
  const pool = parallelPool();
  pool.lastSeek = { t: 3, fast: true };
  pool.lastVT = null;
  pool.fallback('test');
  const seek = pool.primary.msgs.find((m) => m.type === 'seek');
  assert.ok(seek.fast, 'fallback seek after a skip is accurate');
});

test('#14 a hidden tab frees its frames and pool workers', () => {
  const p = player({ shownT: 2 });
  for (let i = 61; i < 200; i++) p.queue.push(frame(i / 30));
  P.setHidden.call(p, true);
  assert.strictEqual(p.queue.length, 0);
  assert.ok(p.worker.msgs.some((m) => m.type === 'hidden' && m.on));
  P.pump.call(p);
  assert.ok(!p.worker.msgs.some((m) => m.type === 'more'), 'decodes on while hidden');
  P.setHidden.call(p, false);
  const seek = p.worker.msgs.find((m) => m.type === 'seek');
  assert.ok(seek && seek.t === 2, 'no re-seek to the shown frame');
  const pool = parallelPool();
  const extras = pool.extras.map((x) => x.w);
  pool.postMessage({ type: 'hidden', on: true });
  assert.strictEqual(pool.mode, 'single');
  assert.ok(extras.every((w) => w.dead), 'extra workers kept while hidden');
  pool.postMessage({ type: 'hidden', on: false });
  assert.strictEqual(pool.extras.length, 2, 'extra workers not restarted');
});

test('#14 hidden before the asked frame shows: shown again, it seeks to that frame, not the one before', () => {
  // An A-B export hidden mid-frame: re-seeking to the frame still on screen skipped the frame asked for.
  const reseek = (p) => {
    P.setHidden.call(p, true);
    p.worker.msgs.length = 0;
    P.setHidden.call(p, false);
    const seek = p.worker.msgs.find((m) => m.type === 'seek');
    return seek && seek.t;
  };
  const seeking = player({ shownT: 2, firstShown: true });
  P.seekTime.call(seeking, 3);
  seeking.queue.push(frame(2.9)); // the seek's first frames arrived
  assert.strictEqual(reseek(seeking), 3, 'a seek under way');
  const stepped = player({ shownT: 2, firstShown: true });
  for (let i = 0; i < 5; i++) stepped.queue.push(frame(2 + i / 30));
  P.seekTime.call(stepped, 2 + 1.5 / 30); // served from the decoded frames: no seek
  assert.strictEqual(reseek(stepped), 2 + 1 / 30, 'a step forward in the decoded frames: the picture covering it');
});

test('a paused step forward takes the next decoded picture only when the shown one is before the target', () => {
  // Scrubbing: the bar's previous target was lower, but the picture on screen (and its read-ahead) is past this one.
  const p = player({ shownT: 39 / 30, firstShown: true });
  for (let i = 40; i < 50; i++) p.queue.push(frame(i / 30));
  P.seekFrame.call(p, 28, false, 1);
  const seek = p.worker.msgs.find((m) => m.type === 'seek');
  assert.ok(seek && Math.abs(seek.t - 28.5 / 30) < 1e-9, `no seek to frame 28 (${seek && seek.t}, pauseT ${p.pauseT})`);
  // Shown before the target, the read-ahead continuing from it: the next picture at once (frames 21-22 missing).
  const q = player({ shownT: 20 / 30, firstShown: true });
  for (const k of [23, 24, 25]) q.queue.push(frame(k / 30));
  P.seekFrame.call(q, 21, false, 1);
  assert.ok(!q.worker.msgs.some((m) => m.type === 'seek') && q.pauseT === 23 / 30, `pauseT ${q.pauseT * 30}`);
});

/** A player with a host of its own (the page makes one per decoder), and what that host was sent. */
function ownHostPlayer(extra, env) {
  const sent = [];
  const host = new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage: (m) => sent.push(m) }, page: undefined });
  const { LibavPlayer: L } = ctx.createEngine({
    host, canvas: {}, log: noop, showMessage: noop, getState: noop, setMuteUi: noop, toast: noop, onMeta: noop, onReady: noop,
    ...env,
  });
  return { p: player(extra, L.prototype), sent, host };
}

test('#18 a block the host fails to read does not hang the reader', async () => {
  const { p, sent: hostSent, host } = ownHostPlayer();
  p.onWorkerRead(100, 1 << 20);
  assert.deepStrictEqual({ ...hostSent[0] }, { type: 'readBlock', page: undefined, pos: 0, len: 1 << 20 });
  host.receive({ type: 'block', pos: 0, data: null, error: 'EIO' });
  await tick0();
  const fail = p.worker.msgs.find((m) => m.type === 'block');
  assert.ok(fail && fail.data.byteLength === 0 && fail.pos === 100, 'reader still waiting after a read error');
});

test('direct reads over a remote link take small blocks, one ahead per tile in a Compare grid', () => {
  const lens = (cfg, tiles) => {
    const { p, sent } = ownHostPlayer({ cfg, meta: { duration: 10, size: 64 << 20 } }, tiles ? { tileCount: () => tiles } : {});
    p.onWorkerRead(0, 1 << 20);
    p.blockCache.dispose();
    return sent.map((m) => m.len);
  };
  const K = 1024;
  assert.deepStrictEqual(lens({ remote: true }), [256 * K, 256 * K, 256 * K, 256 * K], 'one remote tile');
  assert.deepStrictEqual(lens({ remote: true }, 8), [256 * K, 256 * K], 'eight tiles share the link');
  assert.deepStrictEqual(lens({ net: true }), Array(5).fill(4 << 20), 'a URL in a local window');
  assert.deepStrictEqual(lens({}, 8), [1 << 20, 1 << 20], 'a local file');
});

test('#18 keys before the decoder is ready do not throw', () => {
  const p = player({ vmode: undefined, worker: undefined });
  P.seekTime.call(p, 3);
  P.seekFrame.call(p, 10);
  P.stepFrame.call(p, 1);
  P.stepFrame.call(p, -1);
  P.play.call(p);
  P.pause.call(p);
  assert.strictEqual(P.currentFrame.call(p), 0);
});

test('#18 dispose closes the decoders and the held frame', () => {
  const closed = [];
  const dec = (name) => ({ state: 'configured', close() { this.state = 'closed'; closed.push(name); } });
  const p = player({ vdec: dec('vdec'), adec: dec('adec'), worker: { terminate() {}, postMessage() {} } });
  p.hold = { t: 1, vf: { close: () => closed.push('hold') } };
  p.queue.push({ t: 2, vf: { close: () => closed.push('queued') } });
  P.dispose.call(p);
  assert.deepStrictEqual(closed.sort(), ['adec', 'hold', 'queued', 'vdec']);
  return P.onWorker.call(p, { type: 'error', where: 'open', message: 'late' }); // ignored, no throw
});

test('#18 readers of stopped pool workers are forgotten', async () => {
  const pool = parallelPool();
  const { p, host } = ownHostPlayer({ meta: { duration: 10, size: 50e6 }, worker: pool });
  pool.onmessage = (e) => P.onWorker.call(p, e.data);
  const sent = [];
  p.sendBlock = (rid) => sent.push(rid);
  for (const rid of [0, 1, 2]) p.onWorkerRead(rid * (8 << 20), 1 << 20, rid);
  pool.fallback('test');
  await tick0();
  for (const rid of [0, 1, 2]) host.receive({ type: 'block', pos: rid * (8 << 20), data: new Uint8Array(1) });
  await tick0();
  assert.deepStrictEqual(sent, [0], 'stale readers kept');
});

test('#18 the worker runs only the newest of queued seeks', async () => {
  const out = [];
  const w = { TextDecoder, postMessage: (m) => out.push(m), MessageChannel: class { constructor() { this.port1 = {}; this.port2 = { postMessage() {} }; } } };
  w.self = w;
  vm.createContext(w);
  vm.runInContext(`${fs.readFileSync(path.join(media, 'decoder-worker.js'), 'utf8')}
;self.setLibav = (l) => { libav = l; };`, w);
  let seeks = 0;
  w.setLibav({
    f64toi64: () => [0, 0],
    avformat_seek_file_max: async () => { seeks++; await new Promise((r) => setTimeout(r, 5)); return 0; },
    avformat_seek_file_min: async () => { seeks++; return 0; },
    avcodec_flush_buffers: async () => {},
  });
  for (let g = 1; g <= 20; g++) w.onmessage({ data: { type: 'seek', gen: g, t: g } });
  await new Promise((r) => setTimeout(r, 200));
  const replies = out.filter((m) => m.type === 'seeked');
  assert.strictEqual(replies.length, 20, 'every seek is answered');
  assert.ok(seeks <= 2, `${seeks} seeks ran for 20 queued`);
});

test('the worker joins back-to-back PCM frames into ~50 ms chunks before posting them (TrueHD: 1200 a second)', () => {
  const w = { TextDecoder, postMessage() {}, MessageChannel: class { constructor() { this.port1 = {}; this.port2 = { postMessage() {} }; } } };
  w.self = w;
  vm.createContext(w);
  vm.runInContext(fs.readFileSync(path.join(media, 'decoder-worker.js'), 'utf8'), w);
  assert.strictEqual(typeof w.coalescePcm, 'function', 'the worker posts every decoded PCM frame on its own');
  const sr = 48000;
  // Container times rounded to the ms, as in Matroska; sample values say which frame and channel they came from.
  const pcm = (i, o = {}) => ({ kind: 'pcm', t: Math.round((i * 40) / sr * 1000) / 1000, sampleRate: sr, mask: 0x60f, aid: 1,
    planes: Array.from({ length: 6 }, (_, c) => Float32Array.from({ length: 40 }, (_, k) => i * 1e-4 + c * 1e-2 + k * 1e-6)), ...o });
  const frames = Array.from({ length: 5200 }, (_, i) => pcm(i));
  const out = w.coalescePcm(frames);
  assert.ok(out.length >= 85 && out.length <= 88, `${out.length} chunks for 5200 frames`);
  assert.strictEqual(new Set(out.flatMap((it) => it.planes.map((p) => p.buffer))).size, out.length, 'one buffer per chunk');
  assert.strictEqual(out.reduce((n, it) => n + it.planes[0].length, 0), 5200 * 40, 'samples lost or doubled');
  let at = 0;
  for (const it of out) {
    assert.strictEqual(it.t, frames[at / 40].t, 'a chunk starts at the time of its first frame');
    assert.deepStrictEqual([it.kind, it.sampleRate, it.mask, it.aid, it.planes.length], ['pcm', sr, 0x60f, 1, 6]);
    for (let c = 0; c < 6; c++) for (let k = 0; k < it.planes[c].length; k += 13) {
      const s = at + k;
      assert.strictEqual(it.planes[c][k], frames[Math.floor(s / 40)].planes[c][s % 40], `sample ${s} channel ${c}`);
    }
    at += it.planes[0].length;
  }
  // Breaks: rate, channels, layout, track, a gap over 5 ms; a frame without a time stays on its own.
  const at0 = (i) => ({ t: (i * 40) / sr });
  const cases = [
    [pcm(0), pcm(1), pcm(2, { sampleRate: 44100 }), pcm(3, { sampleRate: 44100, t: 2 * 40 / sr + 40 / 44100 })],
    [pcm(0), pcm(1), pcm(2, { planes: [new Float32Array(40), new Float32Array(40)] })],
    [pcm(0), pcm(1), pcm(2, { mask: 0x3f })],
    [pcm(0), pcm(1), pcm(2, { aid: 2 })],
    [pcm(0), pcm(1), pcm(2, { t: 2 * 40 / sr + 0.0051 })],
    [pcm(0), pcm(1, { t: null }), pcm(2)],
  ];
  for (const [n, list] of cases.entries()) {
    list.forEach((it, i) => { if (i < 2 && it.t !== null) Object.assign(it, at0(i)); });
    const got = w.coalescePcm(list);
    const want = n === 5 ? [0, null, list[2].t] : [0, list[2].t];
    assert.deepStrictEqual([...got.map((it) => it.t)], want, `case ${n}`);
    assert.strictEqual(got.reduce((s, it) => s + it.planes[0].length, 0), list.length * 40, `case ${n}: samples`);
  }
  // Within 5 ms (a ms-rounded time) still continues; a long frame passes through untouched.
  assert.strictEqual(w.coalescePcm([pcm(0, at0(0)), pcm(1, { t: 40 / sr + 0.0049 })]).length, 1);
  const long = pcm(0, { planes: [new Float32Array(4800)] });
  assert.strictEqual(w.coalescePcm([long])[0], long);
});

test('sound: tiny TrueHD chunks are joined, layouts WebAudio cannot downmix are mixed to stereo', () => {
  /** An AudioContext whose buffers keep their samples. */
  const realAc = () => ({
    ...fakeAc(),
    createBuffer: (ch, n, sr) => {
      const data = Array.from({ length: ch }, () => new Float32Array(n));
      return { numberOfChannels: ch, length: n, sampleRate: sr, duration: n / sr, copyToChannel: (p, c) => data[c].set(p), getChannelData: (c) => data[c] };
    },
  });
  // TrueHD: 40-sample frames, 5.1(side) (mask 0x60f) stays 6 channels for WebAudio's own downmix.
  const p = player({ ac: realAc() });
  for (let i = 0; i < 1200; i++) P.addAudio.call(p, (i * 40) / 48000, 48000, Array.from({ length: 6 }, () => new Float32Array(40).fill(0.1)), 0x60f);
  const secs = (1200 * 40) / 48000;
  assert.ok(p.audio.length <= Math.ceil(secs / 0.05), `${p.audio.length} chunks for ${secs} s of sound`);
  assert.strictEqual(p.audio[0].buf.numberOfChannels, 6);
  const total = p.audio.reduce((n, a) => n + a.buf.length, 0);
  assert.strictEqual(total, 1200 * 40, 'samples lost or doubled while joining');
  for (let i = 1; i < p.audio.length; i++) assert.ok(Math.abs(p.audio[i].t - (p.audio[i - 1].t + p.audio[i - 1].dur)) < 1e-9, 'joined chunks not back to back');
  // 7.1 (FL FR FC LFE BL BR SL SR, mask 0x63f): stereo, with the centre in both sides at -3 dB, LFE dropped.
  const q = player({ ac: realAc() });
  const ch = (v) => new Float32Array(480).fill(v);
  P.addAudio.call(q, 0, 48000, [ch(0), ch(0), ch(0.5), ch(1), ch(0), ch(0), ch(0.2), ch(0)], 0x63f);
  const b = q.audio[0].buf;
  assert.strictEqual(b.numberOfChannels, 2);
  const l = b.getChannelData(0)[0];
  const r = b.getChannelData(1)[0];
  assert.ok(Math.abs(l - (0.5 + 0.2) * Math.SQRT1_2) < 1e-6 && Math.abs(r - 0.5 * Math.SQRT1_2) < 1e-6, `L ${l} R ${r}`);
  // Unknown layout with 3 channels: FL FR FC.
  P.addAudio.call(q, 1, 48000, [ch(0), ch(0), ch(1)], 0);
  assert.strictEqual(q.audio[1].buf.numberOfChannels, 2);
  assert.ok(q.audio[1].buf.getChannelData(0)[0] > 0.7);
});

test('#1 frame rate from millisecond-rounded times', () => {
  for (const [fps, want] of [[60, 60], [30000 / 1001, 30000 / 1001], [60000 / 1001, 60000 / 1001], [25, 25], [24000 / 1001, 24000 / 1001]]) {
    const p = player({ fps: 0, n: 0, meta: { duration: 10 } });
    for (let i = 0; i < 40; i++) P.trackTs.call(p, Math.round((i / fps) * 1000) / 1000);
    assert.strictEqual(p.fps, want, `${fps.toFixed(3)} fps measured as ${p.fps}`);
  }
  // Frame numbers from rounded times: frame i is i, also just before i/fps.
  const p = player({ fps: 60, n: 600 });
  for (let i = 0; i < 300; i++) {
    p.shownT = Math.round((i / 60) * 1000) / 1000;
    assert.strictEqual(P.currentFrame.call(p), i, `frame ${i} at ${p.shownT}`);
  }
});

test('fast preview: only opted in, HEVC/H.264, while playing behind; pausing decodes exactly again', () => {
  const fastMsgs = (p) => p.worker.msgs.filter((m) => m.type === 'fastDecode').map((m) => m.on);
  const behind = (p) => {
    playingAt(p, 0);
    for (let i = 0; i < 3; i++) p.queue.push(frame(i / 30));
    ctx.perfNow = 1000; // the clock is at 1 s, the frames at 0: behind
    P.tick.call(p);
  };
  // Not opted in, or a codec that ignores skip_loop_filter: nothing.
  for (const [cfg, codec] of [[{}, 'hevc'], [{ fastWhenBehind: true }, 'av1']]) {
    const p = player({ cfg, amode: 'none', info: { video: { codec } } });
    behind(p);
    assert.deepStrictEqual(fastMsgs(p), [], JSON.stringify([cfg, codec]));
  }
  const p = player({ cfg: { fastWhenBehind: true }, amode: 'none', info: { video: { codec: 'hevc' } } });
  behind(p);
  assert.deepStrictEqual(fastMsgs(p), [true], 'on while behind');
  assert.match(P.status.call(p).text, /fast preview/);
  // Pause: exact decoding again, re-decoded from the shown frame.
  const shown = p.shownT;
  P.pause.call(p);
  assert.deepStrictEqual(fastMsgs(p), [true, false]);
  const seek = p.worker.msgs.filter((m) => m.type === 'seek').pop();
  assert.ok(seek && Math.abs(seek.t - shown) < 1e-9, 'paused on an exact re-decode of the shown frame');
  assert.strictEqual(p.fastUsed, false);
  // Caught up for a while while playing: off again (no re-seek needed while playing).
  const q = player({ cfg: { fastWhenBehind: true }, amode: 'none', info: { video: { codec: 'h264' } } });
  behind(q);
  q.behindUntil = 0;
  ctx.perfNow = 10000;
  q.queue = [frame(P.now.call(q) + 0.5)]; // decoded ahead of the clock: caught up
  P.tick.call(q);
  assert.deepStrictEqual(fastMsgs(q), [true, false]);
  assert.strictEqual(q.fastUsed, true, 'frames since then may still be approximate until a seek or pause');
});

test('decode speed samples: sustained slow, real time, native marked; seeks and mixed windows say nothing', () => {
  const samples = () => posted.filter((m) => m.type === 'decodeSpeed').splice(0);
  const run = (p, from, to, behind) => {
    const out = [];
    for (let t = from; t <= to; t += 50) {
      if (behind(t)) p.behindUntil = t + 3000; else if (p.behindUntil && p.behindUntil > t) p.behindUntil = t - 1;
      const s = p.sampleSpeed(t);
      if (s) out.push(s);
    }
    return out;
  };
  const video = { codec: 'hevc', width: 3840, height: 2160, depth: 10 };
  // 4K HEVC 10-bit at 12 decoded fps of 30: behind the whole time -> 0.4x samples every ~3 s after a 1.5 s warm-up.
  let p = player({ info: { video }, playing: true, decodeRate: 12 });
  let got = run(p, 1000, 1000 + 1500 + 6100, () => true);
  assert.strictEqual(got.length, 2, 'two samples in ~7.5 s');
  assert.deepStrictEqual({ ...got[0], type: undefined }, { type: undefined, codec: 'hevc', depth: 10, width: 3840, height: 2160, fps: 30, vmode: 'soft', playing: true, rate: 1, hidden: false, sinceEventMs: 4500, realtime: false, ratio: 0.4 });
  // Keeping up: real-time samples.
  p = player({ info: { video }, playing: true, decodeRate: 30 });
  got = run(p, 1000, 1000 + 1500 + 3100, () => false);
  assert.deepStrictEqual(got.map((s) => s.realtime), [true]);
  // A blip (behind for a moment after a seek-like stall): mixed window, no sample.
  p = player({ info: { video }, playing: true, decodeRate: 20 });
  got = run(p, 1000, 1000 + 1500 + 3100, (t) => t > 3000 && t < 3500);
  assert.strictEqual(got.length, 0, 'mixed window ignored');
  // A seek in progress restarts the warm-up.
  p = player({ info: { video }, playing: true, decodeRate: 12 });
  run(p, 1000, 3500, () => true);
  p.seekTarget = 5;
  assert.strictEqual(p.sampleSpeed(3550), null);
  p.seekTarget = null;
  got = run(p, 3600, 3600 + 1400 + 3000, () => true);
  assert.strictEqual(got.length, 0, 'no sample before warm-up + a full window after the seek');
  // Native ffmpeg behind: samples too, marked native (the GPU test offer, src/notices/gpu-test-offer.js).
  p = player({ info: { video }, playing: true, decodeRate: 12, cfg: { native: true } });
  got = run(p, 1000, 9000, () => true);
  assert.ok(got.length >= 2 && got.every((s) => s.native === true && s.realtime === false && s.ratio === 0.4), JSON.stringify(got));
  // Paused, other rates, no picture: nothing.
  for (const extra of [{ playing: false }, { rate: 2 }, { vmode: 'none' }]) {
    p = player({ info: { video }, playing: true, decodeRate: 12, ...extra });
    assert.strictEqual(run(p, 1000, 9000, () => true).length, 0, JSON.stringify(extra));
  }
  samples();
});

test('invisible: paused read-ahead is ~1 s for native ffmpeg and WebCodecs, the budget for the built-in decoder', () => {
  const ahead = (extra, until) => {
    const p = player({ firstShown: true, shownT: 0, amode: 'none', ...extra }); // (sound reads ~1.5 s ahead on its own)
    for (let t = 1 / 30; t <= until; t += 1 / 30) p.queue.push(frame(t));
    P.pump.call(p);
    return p.worker.msgs.some((m) => m.type === 'more');
  };
  for (const [what, extra] of [['native', { cfg: { native: true } }], ['webcodecs', { vmode: 'webcodecs' }]]) {
    assert.ok(ahead(extra, 0.5), `${what}: reads on at 0.5 s ahead`);
    assert.ok(!ahead(extra, 1.1), `${what}: reads on past 1 s ahead while paused`);
  }
  assert.ok(ahead({ vmode: 'webcodecs', readVT: 3, vdec: { decodeQueueSize: 3 } }, 0.3), 'webcodecs: packets held in the decoder are not read ahead (it may need more to output them)');
  assert.ok(ahead({}, 1.1), 'built-in decoder: paused read-ahead fills the budget');
  assert.ok(ahead({}, 5), 'built-in decoder: paused read-ahead fills the budget (5 s)');
});

// Mouse-wheel steps back on heavy 4K: a step back decodes from the keyframe before; notches that came
// meanwhile counted from the frame still shown, so 10 quick notches moved one frame.
const yuvFrame = (t) => ({ t, yuv: { data: { buffer: new ArrayBuffer(8) } }, bytes: 8 });
const seeksOf = (p) => p.worker.msgs.filter((m) => m.type === 'seek');
const shown = (p) => { const fr = p.queue.shift(); p.shownT = fr.t; p.shownFrame = fr; p.shownCount = (p.shownCount || 0) + 1; return fr; };

test('notches while a step decodes add up to one goal counted from the picture stepped from', () => {
  const p = player({ firstShown: true, shownT: 60 / 30, shownCount: 1, pauseT: 2 });
  const goal = () => [p.seekGoal.goal.from, p.seekGoal.goal.steps];
  P.stepFrame.call(p, -1);
  assert.strictEqual(seeksOf(p).length, 1, 'the first notch seeks at once');
  assert.ok(seeksOf(p)[0].t < 2 && seeksOf(p)[0].t > 2 - 0.25 / 30, `just before the picture stepped from: ${seeksOf(p)[0].t * 30}`);
  assert.deepStrictEqual(goal(), [2, -1]);
  for (let i = 0; i < 9; i++) P.stepFrame.call(p, -1);
  const st = p.stepTo;
  assert.ok(st.origin === 2 && st.count === -10, `the step on its way: ${st.count} from ${st.origin * 30}`);
  assert.strictEqual(p.currentFrame(), 60, 'the shown frame stays available for marks and exports');
  assert.deepStrictEqual(goal(), [2, -10], '10 notches back: ten pictures before the shown one');
  // Forward while it decodes: counted on from the same picture, not from the 60 still shown.
  P.stepFrame.call(p, 1);
  assert.deepStrictEqual(goal(), [2, -9], 'a step forward counts from the pending goal');
  for (let k = 49; k <= 60; k++) P.addFrame.call(p, yuvFrame(k / 30));
  assert.strictEqual(p.seekTarget, null, 'landed');
  assert.ok(Math.abs(p.pauseT - 51 / 30) < 1e-6 && Math.abs(p.queue[0].t - 51 / 30) < 1e-6, `nine back from 60: ${p.pauseT * 30}`);
  shown(p);
  assert.strictEqual(p.pendingStep(), null, 'the step readout clears once the picture is shown');
  const n = seeksOf(p).length;
  P.stepFrame.call(p, 1);
  assert.strictEqual(seeksOf(p).length, n, 'the pictures decoded past the landing serve the next step');
  assert.ok(Math.abs(p.pauseT - 52 / 30) < 1e-6, `from the shown picture: ${p.pauseT * 30}`);
});

/** Paused on frame 60 with nothing kept: the first step back has to decode. */
const pausedAt60 = (extra) => player({ firstShown: true, shownT: 2, shownCount: 1, pauseT: 2, amode: 'none', ...extra });
const decodes = (p, from, to) => { for (let k = from; k <= to; k++) P.addFrame.call(p, yuvFrame(k / 30)); };
const notches = (p, n, d = -1) => { for (let i = 0; i < n; i++) P.stepFrame.call(p, d); };
const nextFrame = (p) => Math.round(p.queue[0].t * 30);

test('five quick notches back on a decode miss cost one seek and land five pictures back', () => {
  // Before the first picture, on the way, and once the decode passed pictures the longer step needs again.
  for (const reached of [49, 52, 58, 59]) {
    const p = pausedAt60();
    notches(p, 1);
    const { gen } = p;
    decodes(p, 50, reached);
    assert.strictEqual(p.portFacts().amendable, true, `after frame ${reached}: the step takes more`);
    notches(p, 4);
    assert.deepStrictEqual([seeksOf(p).length, p.gen], [1, gen], `after frame ${reached}: no second seek`);
    assert.deepStrictEqual([p.stepTo.origin, p.stepTo.count], [2, -5]);
    decodes(p, reached + 1, 60);
    assert.deepStrictEqual([p.seekTarget, nextFrame(p), Math.round(p.pauseT * 30)], [null, 55, 55], `after frame ${reached}`);
    assert.deepStrictEqual([...p.queue].map((f) => Math.round(f.t * 30)), [55, 56, 57, 58, 59, 60], 'and the way forward again, each once');
  }
});

test('quick notches forward on a decode miss cost one seek and land that many pictures on', () => {
  const p = pausedAt60();
  notches(p, 1, 1);
  decodes(p, 50, 60);
  assert.strictEqual(p.portFacts().amendable, true, 'the picture stepped from is no landing yet');
  notches(p, 4, 1);
  decodes(p, 61, 65);
  assert.deepStrictEqual([seeksOf(p).length, p.seekTarget, nextFrame(p)], [1, null, 65]);
});

test('a longer step seeks again only when the pictures it needs again are gone', () => {
  const p = pausedAt60();
  notches(p, 1);
  decodes(p, 50, 58);
  p.stepHistory().clear();
  assert.strictEqual(p.portFacts().amendable, false, 'the next one waits for the landing instead');
  notches(p, 1);
  assert.strictEqual(seeksOf(p).length, 2, 'asked all the same, it decodes them again');
  decodes(p, 50, 60);
  assert.deepStrictEqual([p.seekTarget, nextFrame(p)], [null, 58]);
});

test('native ffmpeg: five quick notches start it once, with pictures enough before the first target', () => {
  const p = pausedAt60({ cfg: { native: true } });
  p.shownFrame = yuvFrame(2);
  notches(p, 5);
  const seeks = seeksOf(p);
  assert.strictEqual(seeks.length, 1, 'one ffmpeg start');
  assert.ok(seeks[0].back >= 5, `it decodes ${seeks[0].back} pictures before its target`);
  decodes(p, 60 - seeks[0].back, 60);
  assert.deepStrictEqual([p.seekTarget, nextFrame(p), seeksOf(p).length], [null, 55, 1]);
});

test('a step takes more only while that cannot keep a slow decoder from landing', () => {
  const amendable = (p) => p.portFacts().amendable;
  const p = pausedAt60();
  assert.strictEqual(amendable(p), false, 'nothing on its way');
  notches(p, 1, 1);
  decodes(p, 55, 60);
  assert.strictEqual(amendable(p), true);
  notches(p, 1, 1);
  decodes(p, 61, 61);
  assert.strictEqual(amendable(p), false, 'past the picture stepped from: a held key would move the target on forever');
  decodes(p, 62, 62);
  assert.deepStrictEqual([p.seekTarget, amendable(p)], [null, false], 'landed, not drawn: it is drawn first');
  shown(p);
  decodes(p, 63, 66);
  notches(p, 1, 1);
  assert.deepStrictEqual([p.seekTarget, amendable(p)], [null, true], 'from memory: until it is drawn');
  shown(p);
  assert.strictEqual(amendable(p), false, 'drawn');
  // Served from packets the page holds, which end at the picture that decided the first step.
  const local = pausedAt60();
  notches(local, 1, 1);
  local.epochs().mark('local');
  assert.strictEqual(amendable(local), false, 'no producer reads on');
  notches(local, 1, 1);
  assert.strictEqual(seeksOf(local).length, 2, 'asked all the same, it seeks');
});

test('notches past the last picture rest on it without another decode', () => {
  const p = pausedAt60({ eof: true });
  p.shownFrame = yuvFrame(2);
  decodes(p, 61, 62);
  for (let i = 0; i < 2; i++) assert.strictEqual(p.stepFrame(1), true);
  assert.strictEqual(p.stepFrame(1), false, 'no picture that way');
  assert.deepStrictEqual([seeksOf(p).length, Math.round(p.pauseT * 30)], [0, 62]);
});

test('a kept picture a grown step waits with is not handed back to the decoder', () => {
  const p = pausedAt60();
  notches(p, 1);
  decodes(p, 50, 58);
  notches(p, 2);
  assert.deepStrictEqual([...p.holdRun].map((f) => Math.round(f.t * 30)), [56, 57, 58], 'two of them from memory');
  p.stepHistory().clear();
  assert.ok(p.holdRun.every((f) => p.holdsBuffer(f.yuv.data.buffer)), 'its planes stay the player\'s');
});

test('a buffered seek clears a pending step even without a generation change', () => {
  const p = player({ shownT: 1, shownCount: 1, queue: [frame(2), frame(3)] });
  p.stepTo = { t: 2, gen: p.gen, shown: p.shownCount, at: 0 };
  assert.ok(p.pendingStep());
  p.seekTime(2.5);
  assert.strictEqual(p.gen, 0);
  assert.strictEqual(p.pendingStep(), null);
});

test('a paused live step uses retained pictures and rejects a step that needs a seek', () => {
  const p = player({ meta: { live: true }, shownT: 1, pauseT: 1, shownCount: 1 });
  p.stepFrame(-1);
  p.stepFrame(-1);
  assert.strictEqual(p.pendingStep(), null, 'an unreachable goal never appears on the bar');
  assert.strictEqual(p.currentTime(), 1, 'the picture stays frozen');
  assert.strictEqual(seeksOf(p).length, 0);

  p.queue.push(yuvFrame(1 + 1 / 30));
  p.stepFrame(1);
  assert.strictEqual(p.pendingStep().t, 1 + 1 / 30, 'a buffered live step still works');
});

test('steps back are served from the frames decoded on the way to the target', () => {
  const p = player({ firstShown: true, shownT: 61 / 30, shownCount: 1, pauseT: 61 / 30, amode: 'none' });
  P.stepFrame.call(p, -1); // to frame 60 ... decoded from the keyframe at 50
  const n0 = seeksOf(p).length;
  for (let k = 50; k <= 62; k++) P.addFrame.call(p, yuvFrame(k / 30));
  assert.strictEqual(p.seekTarget, null, 'landed');
  assert.ok(Math.abs(p.queue[0].t - 60 / 30) < 1e-6, `landed on ${p.queue[0].t * 30}`);
  shown(p);
  for (let k = 59; k >= 55; k--) {
    P.stepFrame.call(p, -1);
    assert.strictEqual(seeksOf(p).length, n0, `step back to ${k} without a seek`);
    assert.ok(Math.abs(p.queue[0].t - k / 30) < 1e-6 && Math.abs(p.pauseT - k / 30) < 1e-6, `frame ${k} next: ${p.queue[0].t * 30}`);
    shown(p);
  }
  // Forward again: the frames stepped back over are in the queue, in order.
  for (let k = 56; k <= 62; k++) {
    P.stepFrame.call(p, 1);
    assert.strictEqual(seeksOf(p).length, n0, `step forward to ${k} without a seek`);
    assert.ok(Math.abs(p.queue[0].t - k / 30) < 1e-6, `frame ${k} next: ${p.queue[0].t * 30}`);
    shown(p);
  }
  // ...and back over them again, from memory (the frames passed forward are kept).
  for (let k = 61; k >= 57; k--) {
    P.stepFrame.call(p, -1);
    assert.strictEqual(seeksOf(p).length, n0, `again back to ${k} without a seek`);
    assert.ok(Math.abs(p.queue[0].t - k / 30) < 1e-6, `again frame ${k} next: ${p.queue[0].t * 30}`);
    shown(p);
  }
  // Rapid notches before the frame is drawn: they add up in memory too.
  P.stepFrame.call(p, -1);
  P.stepFrame.call(p, -1);
  assert.ok(Math.abs(p.queue[0].t - 55 / 30) < 1e-6, `two quick notches from 57: ${p.queue[0].t * 30}`);
  // Play keeps them (a playing tail, ADR 0011): back on pause, a step back from the shown frame is still from memory.
  shown(p);
  P.play.call(p);
  P.pause.call(p);
  const n1 = seeksOf(p).length;
  P.stepFrame.call(p, -1);
  assert.strictEqual(seeksOf(p).length, n1, 'play keeps the kept frames');
});

/** The host's native decoder behind `p`: its replies reach the player as the real one's do. */
function openNative(p) {
  let reply;
  p.nativeRoute().connect({ onReply: (listener) => { reply = listener; return noop; }, post: noop });
  return { reply };
}

/** Sound the decoder read from `t` for `s` seconds, through the route the player's decoder answers on. */
function readSound(p, t, s = 0.2) {
  if (p.cfg.native) {
    const n = Math.round(48000 * s);
    openNative(p).reply({ type: 'audio', audio: { gen: p.gen, t, n, rate: 48000, data: new Uint8Array(n * 8) } });
  } else P.onBatch.call(p, { gen: p.gen, eof: false, video: [], audio: [pcmItem(t, s)] });
}

/**
 * Paused at frame 61 with frames 50-62 decoded and the sound read from 1.9 s (to 2.1 s); steps back to 55. `read`
 * false: no sound read at all.
 */
function stepBackPastTheSound(extra, { read = true, loopCache = false } = {}) {
  const p = player({ firstShown: true, shownT: 61 / 30, shownCount: 1, pauseT: 61 / 30, ac: fakeAc(), ...extra });
  P.stepFrame.call(p, -1);
  // The cache a loop keeps from its start, here from the pictures and sound read after this seek.
  if (loopCache) { p.meta.duration = 3; P.beginLoopCache.call(p); }
  for (let k = 50; k <= 62; k++) P.addFrame.call(p, yuvFrame(k / 30));
  shown(p);
  if (read) readSound(p, 1.9);
  for (let k = 59; k >= 55; k--) { P.stepFrame.call(p, -1); shown(p); }
  return p;
}
const rereadsOf = (p) => p.worker.msgs.filter((m) => m.type === 'rereadAudio');
const pcmItem = (t, s = 0.2) => ({ kind: 'pcm', t, sampleRate: 48000, planes: [new Float32Array(Math.round(48000 * s)), new Float32Array(Math.round(48000 * s))] });
/** Each chunk starts where the one before ended (5 ms snap), none twice. */
const assertInOrder = (chunks, what) => {
  for (let i = 1; i < chunks.length; i++) {
    const end = chunks[i - 1].t + chunks[i - 1].dur;
    assert.ok(chunks[i].t >= end - 0.005, `${what}: chunk ${i} at ${chunks[i].t.toFixed(3)} s starts before the one before ends (${end.toFixed(3)} s)`);
  }
};

test('playing from pictures kept in memory reads their sound again, and only the sound', () => {
  const p = stepBackPastTheSound();
  const seeks = seeksOf(p).length;
  assert.strictEqual(rereadsOf(p).length, 0, 'paused steps back read nothing again');
  P.play.call(p);
  const asked = rereadsOf(p);
  assert.strictEqual(asked.length, 1, 'play asks once for the sound');
  assert.ok(Math.abs(asked[0].t - 55 / 30) < 1e-9 && asked[0].gen === p.gen, `from the picture played: ${asked[0].t * 30}`);
  assert.strictEqual(seeksOf(p).length, seeks, 'the pictures stay in memory: no seek');
  // A batch read before the worker rewound carries sound from where it was: not queued.
  P.onBatch.call(p, { gen: p.gen, eof: true, video: [], audio: [pcmItem(2.1)] });
  assert.ok(p.pcm.chunks.every((c) => c.t < 2.1), 'sound read before the rewind is dropped');
  P.onWorker.call(p, { type: 'audioReread', gen: p.gen + 1, rewound: true });
  assert.ok(p.pcm.length > 0, 'an answer to an older request changes nothing');
  P.onWorker.call(p, { type: 'audioReread', gen: p.gen, rewound: true });
  assert.strictEqual(p.pcm.length, 0, 'the sound held from 1.9 s goes: the re-read brings it again in order');
  assert.ok(!p.eof, 'the end is not reached any more');
  readSound(p, 55 / 30);
  assert.ok(p.pcm.contiguousEnd(55 / 30) > 55 / 30 + 0.1, 'the sound is there again where the pictures play');
  P.pause.call(p);
  P.play.call(p);
  assert.strictEqual(rereadsOf(p).length, 1, 'sound held: nothing read again');
});

test('no sound read again without sound, before it was read, or when it is still held', () => {
  for (const [what, extra, opts, prep] of [
    ['no sound', { amode: 'none' }],
    ['nothing read yet', {}, { read: false }],
    ['held', {}, {}, (p) => readSound(p, 1.8, 0.2)],
  ]) {
    const p = stepBackPastTheSound(extra, opts);
    if (prep) { p.pcm.clear(); prep(p); }
    const seeks = seeksOf(p).length;
    P.play.call(p);
    assert.strictEqual(rereadsOf(p).length, 0, `${what}: no re-read`);
    assert.strictEqual(seeksOf(p).length, seeks, `${what}: no seek`);
  }
});

test('a Compare tile that is not the sound tile reads its sound again too: it can become the sound tile while playing', () => {
  const p = stepBackPastTheSound({ wantsAudio: false });
  P.play.call(p);
  assert.strictEqual(rereadsOf(p).length, 1, 'the built-in decoder reads its sound for every tile');
  P.onWorker.call(p, { type: 'audioReread', gen: p.gen, rewound: true });
  P.setWantsAudio.call(p, true);
  readSound(p, 55 / 30);
  assert.ok(p.pcm.contiguousEnd(55 / 30) > 55 / 30 + 0.1, 'chosen as the sound tile, its sound is there where its pictures play');
});

test('replies to re-reads asked for one after the other: only the last one finishes the re-read', () => {
  for (const lastRewound of [true, false]) {
    const p = stepBackPastTheSound();
    P.play.call(p);
    P.pause.call(p);
    P.stepFrame.call(p, -1);
    shown(p);
    P.play.call(p);
    assert.strictEqual(rereadsOf(p).length, 2, 'two re-reads in one presentation');
    const held = p.pcm.length;
    P.onWorker.call(p, { type: 'audioReread', gen: p.gen, rewound: true });
    assert.strictEqual(p.pcm.length, held, 'the answer to the first one does not finish the re-read');
    P.onBatch.call(p, { gen: p.gen, eof: false, video: [], audio: [pcmItem(55 / 30)] });
    assert.strictEqual(p.pcm.length, held, 'sound read from the first re-read is not queued while the second is pending');
    P.onWorker.call(p, { type: 'audioReread', gen: p.gen, rewound: lastRewound });
    assert.strictEqual(p.pcm.length, 0, `the last answer (${lastRewound ? 'rewound' : 'failed after the first rewound'}) finishes it`);
    readSound(p, 54 / 30);
    assert.ok(p.pcm.contiguousEnd(54 / 30) > 54 / 30 + 0.1, 'the sound is queued again from the picture played');
  }
});

test('a loop cache keeps each piece of sound once and in order when a re-read brings it again', () => {
  const p = stepBackPastTheSound({}, { loopCache: true });
  assert.ok(p.loopCache && p.loopCache.audio.length === 1, 'the loop cache holds the sound read');
  P.play.call(p);
  P.onWorker.call(p, { type: 'audioReread', gen: p.gen, rewound: true });
  readSound(p, 55 / 30, 0.4);
  readSound(p, 55 / 30 + 0.4, 0.4);
  assert.ok(p.loopCache, 'the loop cache stays');
  assertInOrder(p.loopCache.audio, 'the loop cache');
  const end = p.loopCache.audio.at(-1);
  assert.ok(Math.abs(end.t + end.dur - (55 / 30 + 0.8)) < 1e-3, `the loop cache reaches the sound read last: ${end.t + end.dur}`);
  P.restartLoop.call(p, 3, 3);
  assertInOrder(p.pcm.chunks, 'the loop replayed from memory');
});

test('a loop cache charges its memory budget only for the sound it keeps', () => {
  const p = stepBackPastTheSound({}, { loopCache: true });
  P.play.call(p);
  P.onWorker.call(p, { type: 'audioReread', gen: p.gen, rewound: true });
  const bytes = p.loopCache.bytes;
  readSound(p, 1.9, 0.2);
  assert.strictEqual(p.loopCache.audio.length, 1, 'the sound read again is held once');
  assert.strictEqual(p.loopCache.bytes, bytes, 'sound the loop cache already holds costs nothing again');
  readSound(p, 2.1, 0.2);
  assert.strictEqual(p.loopCache.bytes, bytes + 2 * 9600 * 4, 'new sound costs what it holds');
});

test('the worker failing to read the sound again leaves the sound held, the read asked for and the loop cache alone', () => {
  const p = stepBackPastTheSound({}, { loopCache: true });
  P.play.call(p);
  P.pump.call(p);
  assert.ok(p.requesting, 'a read is outstanding');
  const held = p.pcm.length;
  const cache = p.loopCache;
  const reads = p.worker.msgs.filter((m) => m.type === 'more').length;
  P.onWorker.call(p, { type: 'error', where: 'rereadAudio', gen: p.gen, message: 'x' });
  assert.ok(!p.soundIn().rereading(p.gen), 'no re-read pending');
  assert.ok(p.requesting, 'the outstanding read is not taken as answered');
  assert.strictEqual(p.worker.msgs.filter((m) => m.type === 'more').length, reads, 'no second read while one is outstanding');
  assert.strictEqual(p.loopCache, cache, 'the loop cache stays');
  assert.strictEqual(p.pcm.length, held, 'the sound held stays');
  P.onBatch.call(p, { gen: p.gen, eof: false, video: [], audio: [pcmItem(2.2)] });
  assert.ok(p.pcm.chunks.some((c) => c.t >= 2.2), 'reads on are queued again');
});

test('a re-read failing after a seek changes nothing of the presentation sought to', () => {
  const p = stepBackPastTheSound({}, { loopCache: true });
  P.play.call(p);
  const old = p.gen;
  P.seekAbs.call(p, 0, true);
  assert.ok(p.gen !== old && p.requesting, 'the seek is outstanding');
  const cache = p.loopCache;
  assert.ok(cache, 'a seek to the start begins a loop cache');
  const reads = p.worker.msgs.filter((m) => m.type === 'more').length;
  P.onWorker.call(p, { type: 'error', where: 'rereadAudio', gen: old, message: 'x' });
  assert.ok(p.requesting, 'the seek is not taken as answered');
  assert.strictEqual(p.worker.msgs.filter((m) => m.type === 'more').length, reads, 'no read before the seek is answered');
  assert.strictEqual(p.loopCache, cache, 'the loop cache of the new presentation stays');
});

test('native ffmpeg cannot read the sound alone again: playing starts it over at the picture, once', () => {
  const p = stepBackPastTheSound({ cfg: { native: true } });
  const seeks = seeksOf(p).length;
  P.play.call(p);
  assert.strictEqual(rereadsOf(p).length, 0);
  const all = seeksOf(p);
  assert.strictEqual(all.length, seeks + 1, 'one seek');
  assert.ok(Math.abs(all[all.length - 1].t - 55 / 30) < 1e-6 && p.playing, `playing from frame 55: ${all[all.length - 1].t * 30}`);
  // The restarted ffmpeg sends the sound from there: playing on after a pause restarts nothing.
  readSound(p, 55 / 30, 0.4);
  P.pause.call(p);
  P.play.call(p);
  assert.strictEqual(seeksOf(p).length, seeks + 1, 'exactly one restart');
  const quiet = stepBackPastTheSound({ cfg: { native: true }, wantsAudio: false });
  const n = seeksOf(quiet).length;
  P.play.call(quiet);
  assert.strictEqual(seeksOf(quiet).length, n, 'a Compare tile that asked ffmpeg for no sound plays on from memory');
});

test('pool: a re-read of the sound after the end starts the sound over and drops what was read before it', async () => {
  const pool = parallelPool();
  const out = [];
  pool.onmessage = (e) => out.push(e.data);
  // At the end: the sound read to 2.95 s, 2.9 s not handed out yet, a read of the primary in flight.
  pool.videoEnd = true;
  pool.audioEof = true;
  pool.eofSent = true;
  pool.lastAT = 2.95;
  pool.dropAUpTo = 2.5;
  pool.audioItems = [{ t: 2.9 }];
  pool.primaryBusy = true;
  pool.postMessage({ type: 'rereadAudio', gen: 0, t: 1 });
  assert.ok(pool.primary.msgs.some((m) => m.type === 'rereadAudio'), 'the primary reads the sound');
  pool.fromPrimary({ type: 'batch', gen: 0, eof: true, video: [], audio: [{ t: 2.95 }] });
  pool.fromPrimary({ type: 'audioReread', gen: 0, rewound: true });
  pool.onMore({ type: 'more', gen: 0, limit: 8 });
  const more = pool.primary.msgs.filter((m) => m.type === 'more');
  assert.strictEqual(more.length, 1, 'the sound is read on from the re-read');
  pool.fromPrimary({ type: 'batch', gen: 0, eof: false, video: [], audio: [{ t: 1 }] });
  await tick0();
  assert.ok(out.some((m) => m.type === 'audioReread'), 'the answer reaches the engine');
  const sound = out.filter((m) => m.type === 'batch').flatMap((m) => m.audio.map((a) => a.t));
  assert.deepStrictEqual(sound, [1], 'only the sound read again is handed out');
  assert.ok(!out.some((m) => m.type === 'batch' && m.eof), 'no end before the sound read again ends');
});

test('pool: a batch read before a re-read of the sound at the end reports no end while the re-read is pending', async () => {
  const pool = parallelPool();
  const out = [];
  pool.onmessage = (e) => out.push(e.data);
  pool.videoEnd = true;
  pool.audioEof = true;
  pool.eofSent = true;
  pool.lastAT = 2.95;
  pool.primaryBusy = true;
  pool.postMessage({ type: 'rereadAudio', gen: 0, t: 1 });
  pool.onMore({ type: 'more', gen: 0, limit: 8 });
  pool.fromPrimary({ type: 'batch', gen: 0, eof: true, video: [], audio: [{ t: 2.95 }] });
  await tick0();
  assert.ok(!out.some((m) => m.type === 'batch' && m.eof), 'no end while the sound is read again');
  pool.fromPrimary({ type: 'audioReread', gen: 0, rewound: true });
  pool.fromPrimary({ type: 'batch', gen: 0, eof: true, video: [], audio: [{ t: 1 }] });
  await tick0();
  const batches = out.filter((m) => m.type === 'batch');
  assert.deepStrictEqual(batches.flatMap((m) => m.audio.map((a) => a.t)), [1], 'only the sound read again is handed out');
  assert.ok(batches.at(-1).eof, 'the end once the sound read again ends');
});

test('native ffmpeg: 30 paused steps back ask for a lead before each miss, need few seeks and land on every frame', () => {
  const fps = 30;
  const from = 300;
  const p = player({ cfg: { native: true }, firstShown: true, shownT: from / fps, shownCount: 1, pauseT: from / fps, amode: 'none' });
  const first = ctx.VpeEngine.DEFAULT_BACK_LEAD_POLICY.first;
  let answered = 0;
  // The host (src/native.js): a seek with `back: n` decodes from n frames before its target, labelled (start + i) / fps.
  const host = () => {
    const seeks = seeksOf(p);
    for (; answered < seeks.length; answered++) {
      const m = seeks[answered];
      const idx = Math.floor(m.t * fps + 1e-6);
      const start = Math.max(0, idx - (m.back || 0));
      for (let k = start; k <= idx + 2; k++) P.addFrame.call(p, yuvFrame(k / fps));
    }
  };
  for (let k = from - 1; k >= from - 30; k--) {
    ctx.perfNow += 1000;
    P.stepFrame.call(p, -1);
    host();
    assert.strictEqual(p.seekTarget, null, `landed on ${k}`);
    assert.ok(Math.abs(p.queue[0].t - k / fps) < 1e-9, `frame ${k} next, not ${p.queue[0].t * fps}`);
    shown(p);
  }
  const seeks = seeksOf(p);
  assert.ok(seeks.length <= Math.ceil(30 / first), `${seeks.length} seeks for 30 steps back (lead ${seeks.map((m) => m.back)})`);
  assert.strictEqual(seeks[0].back, first, 'a small lead on the first miss');
  assert.ok(seeks.every((m, i) => !i || m.back === 2 * seeks[i - 1].back), `doubling: ${seeks.map((m) => m.back)}`);

  // No lead on a forward seek, a playing seek or a scrub, and the next miss starts small again.
  const plain = () => seeksOf(p).pop().back;
  p.seekAbs(p.shownT + 1);
  assert.strictEqual(plain(), undefined, 'forward seek');
  p.seekTarget = null;
  p.seekAbs(p.shownT - 2 / fps, true);
  assert.strictEqual(plain(), undefined, 'playing seek');
  p.playing = false;
  p.seekTarget = null;
  p.scrubHeldT = p.shownT;
  p.seekAbs(p.shownT - 2 / fps);
  assert.strictEqual(plain(), undefined, 'scrub');
  p.scrubHeldT = undefined;
  p.seekTarget = null;
  p.seekAbs(p.shownT - 1.5 / fps);
  assert.strictEqual(plain(), first, 'a new streak');
  const built = player({ shownT: 1, shownCount: 1, pauseT: 1 });
  built.seekAbs(1 - 1.5 / fps);
  assert.strictEqual(seeksOf(built).pop().back, undefined, 'the built-in decoder takes no lead');
});

test('invisible: settled() lets the page rest only when nothing is under way', () => {
  const p = player({ firstShown: true, shownT: 0, pauseT: 0 });
  p.queue.push(frame(0.5));
  assert.ok(P.settled.call(p), 'paused, nothing due');
  for (const [k, v] of [['playing', true], ['seekTarget', 3], ['requesting', true], ['catchUp', true], ['firstShown', false]]) {
    const q = player({ firstShown: true, shownT: 0, pauseT: 0, [k]: v });
    assert.ok(!P.settled.call(q), `settled with ${k}=${v}`);
  }
  const due = player({ firstShown: true, shownT: 0, pauseT: 1 });
  due.queue.push(frame(1));
  assert.ok(!P.settled.call(due), 'a frame due to be shown');
  const dec = player({ firstShown: true, vdec: { decodeQueueSize: 39 } });
  assert.ok(P.settled.call(dec), 'packets held by a paused hardware decoder keep the page awake (its outputs wake it)');
  const hid = player({ hidden: true, playing: true, requesting: true });
  assert.ok(P.settled.call(hid), 'hidden: nothing to draw');
  // The page is woken by the engine's async inputs.
  let woke = 0;
  const { LibavPlayer: L2 } = ctx.createEngine({
    host: new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage: noop }, page: undefined }), canvas: {}, log: noop, showMessage: noop, getState: noop, setMuteUi: noop, toast: noop,
    onMeta: noop, onReady: noop, wake: () => woke++,
  });
  const w = Object.assign(Object.create(L2.prototype), player());
  L2.prototype.onBatch.call(w, { gen: 99, video: [], audio: [] });
  L2.prototype.seekAbs.call(w, 1);
  assert.ok(woke >= 2, `wake() called ${woke} times`);
});

test('invisible: a hidden tab tells native ffmpeg and re-seeks when shown', () => {
  const p = player({ cfg: { native: true }, shownT: 2, firstShown: true });
  P.setHidden.call(p, true);
  assert.ok(p.worker.msgs.some((m) => m.type === 'hidden' && m.on), 'native not told');
  p.queue.push(frame(2.1)); // in flight when hidden
  P.setHidden.call(p, false);
  const seek = p.worker.msgs.find((m) => m.type === 'seek');
  assert.ok(seek && seek.t === 2, `no re-seek to the shown frame (${JSON.stringify(p.worker.msgs)})`);
  // A live stream can't seek back: its ffmpeg keeps running.
  const live = player({ cfg: { native: true }, meta: { duration: 0, live: true }, shownT: 2 });
  P.setHidden.call(live, true);
  assert.ok(!live.worker.msgs.some((m) => m.type === 'hidden'), 'live stream stopped');
});

test('invisible: the AudioContext rests when paused and the clock waits for it on play', async () => {
  ctx.perfNow = 0;
  const calls = [];
  let resolveResume;
  const ac = Object.assign(fakeAc(), {
    suspend() { calls.push('suspend'); this.state = 'suspended'; return Promise.resolve(); },
    resume() { calls.push('resume'); return new Promise((r) => { resolveResume = () => { this.state = 'running'; r(); }; }); },
  });
  const p = player({ ac, amode: 'soft', playing: true, firstShown: true, shownT: 1 });
  P.anchor.call(p, 1);
  P.pause.call(p);
  p.audioOutput.restLater(0);
  await tick0();
  assert.deepStrictEqual(calls, ['suspend']);
  const t0 = p.pauseT;
  P.play.call(p);
  assert.deepStrictEqual(calls, ['suspend', 'resume']);
  ctx.perfNow = 200; // the context takes 200 ms to run again: the clock holds the paused frame
  assert.strictEqual(P.now.call(p), t0, 'the clock ran before the sound');
  assert.ok(!P.audioMaster.call(p), 'sound is the clock before it runs');
  ac.currentTime = 5;
  resolveResume();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(!p.acWaking, 'still waiting for the sound');
  P.addAudio.call(p, t0, 48000, [new Float32Array(48000)]);
  P.updateAudioLive.call(p, t0);
  assert.ok(P.audioMaster.call(p), 'the sound drives the clock again');
  ac.currentTime = 5.1;
  assert.ok(Math.abs(P.now.call(p) - (t0 + 0.1)) < 1e-6, `clock ${P.now.call(p)} not from the paused frame`);
  // Hidden while paused: at once. An AudioContext that autoplay left suspended is not ours to manage.
  P.pause.call(p);
  P.setHidden.call(p, true);
  await tick0();
  assert.deepStrictEqual(calls, ['suspend', 'resume', 'suspend'], 'hidden: context rests immediately');
  const q = player({ ac: Object.assign(fakeAc(), { state: 'suspended', suspend() { assert.fail('autoplay-blocked context was suspended again'); } }) });
  q.audioOutput.restLater(0);
  await tick0();
  assert.ok(q.audioBlocked(), 'still held by autoplay');
});

test('unmuting after playing on a suspended AudioContext hands the clock to audio without jumping back', async () => {
  ctx.perfNow = 0;
  let resolveResume;
  const ac = Object.assign(fakeAc(), {
    state: 'suspended',
    currentTime: 0,
    resume() { return new Promise((r) => { resolveResume = () => { this.state = 'running'; r(); }; }); },
    createBufferSource() {
      const node = {
        buffer: null, onended: null, connect() {}, disconnect() {},
        start(when, offset = 0) { this.started = { when, offset }; },
        stop() {},
      };
      nodes.push(node);
      return node;
    },
  });
  /** Every AudioBufferSourceNode in start order: a chunk is scheduled once, in order, so the last is the newest chunk's. */
  const nodes = [];
  const muteUiCalls = [];
  const { LibavPlayer: L } = ctx.createEngine({
    host: new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage: noop }, page: undefined }), canvas: {}, log: noop, showMessage: noop, getState: noop,
    setMuteUi: (m) => muteUiCalls.push(m), toast: noop, onMeta: noop, onReady: noop,
  });
  const p = player({
    ac, gain: { gain: { value: 1 } }, amode: 'soft', firstShown: true, shownT: 0,
    queue: [frame(5.0), frame(5.033)],
  }, L.prototype);
  // Decoded sound covering 0..6 s while AudioContext is suspended by autoplay policy.
  for (let i = 0; i < 6; i++) L.prototype.addAudio.call(p, i, 48000, [new Float32Array(48000)]);
  L.prototype.play.call(p);
  assert.deepStrictEqual(muteUiCalls, [true], 'autoplay on a suspended AudioContext mutes the UI');
  assert.strictEqual(p.anchoredOnAudio, false, 'anchored on the timer clock while suspended');

  // Play for 5 seconds on the timer clock while audio is decoded ahead.
  ctx.perfNow = 5000;
  L.prototype.tick.call(p);
  assert.strictEqual(p.shownT, 5.0);
  assert.strictEqual(p.anchoredOnAudio, false);

  // User clicks Unmute: setVolume resumes the AudioContext, which flips state to running with currentTime still near 0.
  L.prototype.setVolume.call(p, 0.8, false);
  ac.currentTime = 0.02;
  resolveResume();
  await new Promise((r) => setTimeout(r, 0));

  // Before the next tick, now() must still read from the outgoing timer clock (5.0 s), never the stale anchor (0 s).
  assert.strictEqual(L.prototype.audioMaster.call(p), true);
  assert.strictEqual(p.anchoredOnAudio, false);
  assert.ok(Math.abs(L.prototype.now.call(p) - 5.0) < 1e-6, `now() jumped to ${L.prototype.now.call(p)} instead of staying at 5.0`);

  // The next tick hands the clock cleanly to audio at 5.033 s and schedules audio from there.
  ctx.perfNow = 5033;
  L.prototype.tick.call(p);
  assert.strictEqual(p.anchoredOnAudio, true, 'clock handed off to audio');
  assert.strictEqual(p.shownT, 5.033, 'video picture continues advancing without freezing');
  assert.ok(Math.abs(p.now() - 5.033) < 1e-6);
  assert.strictEqual(p.sources.size, 1, 'current audio chunk scheduled immediately at playhead');
  const src = nodes.at(-1);
  assert.ok(Math.abs(src.started.offset - 0.033) < 1e-6, `audio started at offset ${src.started.offset} within chunk [5, 6]`);

  // Audio clock advances from the handoff point.
  ac.currentTime = 0.52;
  assert.ok(Math.abs(L.prototype.now.call(p) - 5.533) < 1e-6, `audio clock at ${L.prototype.now.call(p)}`);
  assert.deepStrictEqual(muteUiCalls, [true, false], 'resuming the AudioContext clears the transient autoplay mute UI');

  // Compare the timestamp actually issued to Web Audio with the picture actually drawn.
  const picture = (t) => { p.addFrame(frame(t)); p.tick(); };
  const drift = (chunk, label) => {
    const { when, offset } = nodes.at(-1).started;
    const audioClock = chunk.t + offset + ac.currentTime - when;
    assert.ok(Math.abs(audioClock - p.shownT) <= 1 / 30, `${label}: audio ${audioClock}, video ${p.shownT}`);
  };
  for (let i = 0; i <= 12; i++) {
    ac.currentTime = 0.52 + i / 30;
    ctx.perfNow = 5533 + i * 1000 / 30;
    picture(5.533 + i / 30);
    drift(p.audio.at(-1), 'steady playback after unmute');
  }
  src.onended();
  ac.currentTime += 1.5;
  ctx.perfNow += 1500;
  const beforeDry = p.now();
  picture(beforeDry);
  assert.strictEqual(p.anchoredOnAudio, false, 'dry audio hands off to the timer');
  assert.ok(Math.abs(p.shownT - beforeDry) <= 1 / 30, 'picture follows the handoff');
  ctx.perfNow += 100;
  ac.currentTime += 0.1;
  const recoveredAt = p.now();
  p.addAudio(recoveredAt - 0.02, 48000, [new Float32Array(48000)]);
  picture(recoveredAt);
  assert.strictEqual(p.anchoredOnAudio, true, 'recovered audio becomes master again');
  drift(p.audio.at(-1), 'recovery');
});

test('pausing while wakeAudio is still resuming keeps acRest so the next play does not self-mute', async () => {
  let resolveResume;
  const ac = Object.assign(fakeAc(), {
    state: 'running',
    suspend() { this.state = 'suspended'; return Promise.resolve(); },
    resume() { return new Promise((r) => { resolveResume = () => { this.state = 'running'; r(); }; }); },
  });
  const muteUiCalls = [];
  const { LibavPlayer: L } = ctx.createEngine({
    host: new ctx.VpePlatform.VsCodeEngineHost({ channel: { postMessage: noop }, page: undefined }), canvas: {}, log: noop, showMessage: noop, getState: noop,
    setMuteUi: (m) => muteUiCalls.push(m), toast: noop, onMeta: noop, onReady: noop,
  });
  const p = player({
    ac, gain: { gain: { value: 1 } }, amode: 'soft', firstShown: true, shownT: 1,
  }, L.prototype);
  // Pause rests the running AudioContext.
  p.audioOutput.restLater(0);
  await tick0();
  assert.strictEqual(ac.state, 'suspended');

  // Play begins waking the rested AudioContext, then pause/restAudio happens before resume() resolves.
  L.prototype.play.call(p);
  assert.strictEqual(p.acWaking, true);
  L.prototype.pause.call(p);
  p.audioOutput.restLater(0);
  await tick0();
  assert.strictEqual(ac.state, 'suspended');
  assert.strictEqual(p.acWaking, false);

  // Playing again must wake the AudioContext without treating it as autoplay-blocked (never calling setMuteUi(true)).
  L.prototype.play.call(p);
  assert.deepStrictEqual(muteUiCalls, [], 'unlocked rested AudioContext must never self-mute on play');
  resolveResume();
  await new Promise((r) => setTimeout(r, 0));
});

test('Compare A-B wraps before EOF can pause playback', () => {
  const p = player({ eof: true, shownT: 3, lastT: 3, loop: false });
  playingAt(p, 3.2);
  p.tick(0, { start: 1, end: 3 });
  assert.ok(p.playing, 'a delayed tick at the end stopped the clock');
  assert.strictEqual(p.seekTarget, 1);
});

test('Compare A-B shows B but never shows the following close VFR picture', () => {
  const p = player({ shownT: 1.96, queue: [frame(2), frame(2.004), frame(2.04)], loop: false });
  playingAt(p, 2.002);
  const range = { start: 1, end: 2 };
  p.tick(0, range);
  assert.strictEqual(p.shownT, 2, 'early presentation must stop at B');
  assert.strictEqual(p.seekTarget, null, 'the next picture time has not arrived');
  playingAt(p, 2.005);
  p.tick(0, range);
  assert.strictEqual(p.seekTarget, 1, 'wrapped at the actual next picture');
  assert.strictEqual(p.shownT, 2);
});

test('WebCodecs keeps only visible packets in a generated two-edit MP4', async () => {
  const os = require('os');
  const { spawnSync, execFileSync } = require('child_process');
  const { Session, shutdownWorkers } = require('../tracks/driver');
  const ffmpeg = process.env.VPE_FFMPEG || 'ffmpeg';
  if (spawnSync(ffmpeg, ['-version'], { windowsHide: true }).status !== 0) {
    console.log('    ffmpeg unavailable, skipping generated two-edit media');
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-two-edits-'));
  let session;
  const { VideoDecoder, EncodedVideoChunk } = ctx;
  try {
    const file = path.join(dir, 'two-edits.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x64:r=25:d=4',
      '-c:v', 'libx264', '-g', '25', '-bf', '0', '-sc_threshold', '0', '-movie_timescale', '1000', file],
    { windowsHide: true });
    // The default muxer writes moov last. Growing its edit list keeps media offsets intact.
    const movie = fs.readFileSync(file);
    const typeAt = (type) => {
      const at = movie.indexOf(type, movie.lastIndexOf('moov'));
      assert(at > 0, `missing ${type} box`);
      return at;
    };
    const elst = typeAt('elst');
    const count = elst + 8;
    assert.equal(movie.readUInt32BE(count), 1);
    assert.equal(movie[elst + 4], 0, 'expected 32-bit edit entries');
    const entries = Buffer.alloc(28);
    entries.writeUInt32BE(2, 0);
    entries.writeUInt32BE(1000, 4);
    entries.writeUInt32BE(0x00010000, 12);
    entries.writeUInt32BE(1000, 16);
    const timescale = movie.readUInt32BE(typeAt('mdhd') + 16);
    entries.writeUInt32BE(Math.round(2.6 * timescale), 20);
    entries.writeUInt32BE(0x00010000, 24);
    for (const name of ['moov', 'trak', 'edts', 'elst']) {
      const size = typeAt(name) - 4;
      movie.writeUInt32BE(movie.readUInt32BE(size) + 12, size);
    }
    fs.writeFileSync(file, Buffer.concat([movie.subarray(0, count), entries, movie.subarray(count + 16)]));

    session = await new Session(file, { video: 'webcodecs' }).open();
    const packets = [];
    let eof;
    do {
      const batch = await session.more();
      packets.push(...batch.video);
      eof = batch.eof;
    } while (!eof);
    const visible = packets.filter((p) => !p.discard);
    assert.equal(visible.length, 50, 'two seconds of visible video');
    const discardedTimes = new Set(packets.filter((p) => p.discard).map((p) => p.t));
    assert(visible.some((p) => discardedTimes.has(p.t)), 'fixture must contain a visible and a discard packet with the same PTS');

    const decoded = [];
    ctx.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
    ctx.VideoDecoder = class {
      constructor({ output }) { this.output = output; }
      configure() { this.state = 'configured'; }
      decode(chunk) { decoded.push(chunk); }
    };
    const shown = [];
    const p = player({ vmode: 'webcodecs', noSpill: true, addFrame: (f) => shown.push([f.t, f.vf.data]), pump: noop });
    p.webCodecs().openVideo();
    p.onBatch({ gen: 0, audio: [], video: packets });
    for (const chunk of decoded) p.vdec.output({ ...chunk, close: noop });
    assert.equal(shown.length, visible.length);
    visible.forEach((it, i) => {
      assert.equal(shown[i][1], it.data, `wrong packet at visible picture ${i}`);
      assert.equal(shown[i][0], Math.round(it.t * 1e6) / 1e6, 'original presentation time');
    });
  } finally {
    Object.assign(ctx, { VideoDecoder, EncodedVideoChunk });
    session?.close();
    await shutdownWorkers();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dispose settles pending track waits, cancels queued track ops, guards audioConfig, and drops step-back/lastShown', async () => {
  // Case A: disposed while waiting on worker reply, with a second track op queued behind it.
  let terminated = 0;
  let vfClosed = 0;
  const p = player({
    audioId: 0,
    subId: null,
    info: { tracks: { audio: [{ id: 0, codec: 'aac' }, { id: 1, codec: 'opus' }], sub: [{ id: 2, codec: 'subrip', kind: 'text' }] } },
    lastShown: { vf: { close() { vfClosed++; } }, yuv: new Uint8Array(16) },
    worker: { msgs: [], postMessage(m) { this.msgs.push(m); }, terminate() { terminated++; } },
  });
  const keptClosed = [];
  p.stepHistory().keep(gpuFrame(0.5, [], keptClosed)); // a picture kept for steps back, its copy never finishing
  const subP = P.selectSub.call(p, 2);
  const audioP = P.selectAudio.call(p, 1);
  await tick0();
  assert.strictEqual(p.worker.msgs.length, 1);
  assert.strictEqual(p.worker.msgs[0].type, 'selectSub');
  P.dispose.call(p);
  P.dispose.call(p); // idempotent
  const [r1, r2] = await Promise.allSettled([subP, audioP]);
  assert.strictEqual(r1.status, 'rejected');
  assert.strictEqual(r1.reason && r1.reason.disposed, true);
  assert.strictEqual(r2.status, 'rejected');
  assert.strictEqual(r2.reason && r2.reason.disposed, true);
  assert.strictEqual(p.worker.msgs.length, 1, 'queued selectAudio must not post after dispose');
  assert.strictEqual(terminated, 1);
  assert.strictEqual(p.workerWaits().pending, 0);
  await tick0();
  assert.deepStrictEqual(keptClosed, [0.5], 'the kept VideoFrame is closed once');
  assert.strictEqual(vfClosed, 1);
  assert.strictEqual(p.lastShown, null);

  // Case B: disposed while selectAudio is awaiting audioConfig().
  let resolveConf;
  const q = player({
    audioId: 0,
    info: { tracks: { audio: [{ id: 0, codec: 'aac' }, { id: 1, codec: 'opus' }], sub: [] } },
    audioConfig: () => new Promise((r) => { resolveConf = r; }),
    worker: { msgs: [], postMessage(m) { this.msgs.push(m); }, terminate() {} },
  });
  const aP = P.selectAudio.call(q, 1);
  await tick0();
  assert.ok(resolveConf, 'audioConfig should be in flight');
  P.dispose.call(q);
  resolveConf({ mode: 'soft', conf: null });
  const [ra] = await Promise.allSettled([aP]);
  assert.strictEqual(ra.status, 'rejected');
  assert.strictEqual(ra.reason && ra.reason.disposed, true);
  assert.strictEqual(q.worker.msgs.length, 0, 'no worker message after dispose during audioConfig');
  assert.strictEqual(q.workerWaits().pending, 0, 'no waiter registered after dispose');
});

test('dispose, hide, play and pause make no step history that was never needed', () => {
  const p = player({ playing: true, amode: 'none' });
  P.pause.call(p);
  P.play.call(p);
  P.setHidden.call(p, true);
  P.setBudget.call(p, 1000);
  assert.strictEqual(p.keptBytes(), 0);
  P.dispose.call(p);
  assert.strictEqual(p.ownStepHistory, undefined);
  assert.strictEqual(p.frames, null, 'reading the kept pictures makes none');
});

test('playback, a seek, a skip, the end and dispose make no WebCodecs stage that was never needed', () => {
  const p = player({ playing: true, amode: 'none' });
  P.onBatch.call(p, { gen: 0, eof: true, video: [{ kind: 'yuv', t: 0, data: new Uint8Array(1) }], audio: [] });
  P.tick.call(p, 0);
  P.status.call(p);
  P.seekAbs.call(p, 1);
  P.skipTo.call(p, 2);
  P.dispose.call(p);
  assert.strictEqual(p.ownWebCodecs, undefined);
  assert.deepStrictEqual([p.vdec, p.vconf, p.wcInfo], [null, null, null], 'the read views make none either');
});

test('stepBack from a GPU VideoFrame preserves frame N so step-back then step-forward shows N -> N-1 -> N', () => {
  const f = 1 / 30;
  const tPrev = 1 - f;
  const tCur = 1;
  const tNext = 1 + f;
  let closed = 0;
  function makeVf(id) {
    return {
      id, format: 'NV12', codedWidth: 64, codedHeight: 64,
      clone() { return makeVf(id); },
      close() { closed++; },
    };
  }
  const p = player({ playing: false, fps: 30, startT: 0, meta: { duration: 10 }, firstShown: true, shownCount: 1,
    noSpill: true, amode: 'none', pauseT: tPrev });
  // One decode run: N-1 in memory, N and N+1 on the GPU.
  P.addFrame.call(p, { t: tPrev, yuv: { data: new Uint8Array(16) }, bytes: 16 });
  P.addFrame.call(p, { t: tCur, vf: makeVf('N') });
  P.addFrame.call(p, { t: tNext, vf: makeVf('N+1') });
  P.tick.call(p);
  assert.ok(Math.abs(p.shownT - tPrev) < 1e-6, `starts on N-1, got ${p.shownT}`);
  P.stepFrame.call(p, 1);
  P.tick.call(p);
  assert.ok(Math.abs(p.shownT - tCur) < 1e-6, `then N, got ${p.shownT}`);
  assert.strictEqual(p.shownFrame, null, 'GPU frame clears shownFrame');
  assert.ok(p.lastShown && p.lastShown.vf, 'lastShown holds GPU clone');

  // Step back: N -> N-1 (served from memory; N cloned into forward queue).
  const seeks = seeksOf(p).length;
  P.stepFrame.call(p, -1);
  P.tick.call(p);
  assert.strictEqual(seeksOf(p).length, seeks, 'no seek');
  assert.ok(Math.abs(p.shownT - tPrev) < 1e-6, `expected N-1 (${tPrev}), got ${p.shownT}`);
  assert.ok(p.queue.some((x) => Math.abs(x.t - tCur) < 1e-6), 'frame N restored into forward queue');
  assert.ok(p.queuedBytes() > 0 && Number.isFinite(p.queuedBytes()), 'the restored frame has a size (no NaN)');
  p.requesting = false; // the last read answered
  const reads = p.worker.msgs.filter((m) => m.type === 'more').length;
  P.pump.call(p);
  assert.strictEqual(p.worker.msgs.filter((m) => m.type === 'more').length, reads + 1, 'pump() reads on after the step back');
  p.requesting = false;

  // Step forward: N-1 -> N (must NOT skip to N+1).
  P.stepFrame.call(p, 1);
  P.tick.call(p);
  assert.ok(Math.abs(p.shownT - tCur) < 1e-6, `expected N (${tCur}), got ${p.shownT}`);
  assert.strictEqual(p.lastShown.vf.id, 'N', 'displayed frame N, not N+1');
  assert.ok(closed >= 1, 'released VideoFrame clones are closed');
});

test('VFR backward stepping lands on the exact adjacent picture in dense and sparse cadences', () => {
  /** Decodes `ts` as one run, shows the first and steps forward through the rest (each passed picture is kept). */
  const through = (p, ts) => {
    for (const t of ts) P.addFrame.call(p, yuvFrame(t));
    shown(p);
    for (let i = 1; i < ts.length; i++) { P.stepFrame.call(p, 1); shown(p); }
  };
  // Dense 60 fps section inside a 30 fps-nominal VFR stream (cache hit).
  const dense = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, pauseT: 2, amode: 'none' });
  through(dense, [0, 1, 2, 3, 4, 5].map((i) => 2 + i / 60));
  const seeks0 = seeksOf(dense).length;
  P.stepFrame.call(dense, -1);
  assert.strictEqual(seeksOf(dense).length, seeks0, 'dense VFR step back uses cache');
  assert.ok(Math.abs(dense.queue[0].t - (2 + 4 / 60)) < 1e-6, `landed on ${dense.queue[0].t}, expected ${2 + 4 / 60}`);
  // Rapid second step back before tick() counts from the actual previous picture, not nominal 1/fps.
  P.stepFrame.call(dense, -1);
  assert.strictEqual(seeksOf(dense).length, seeks0, 'rapid dense VFR step back uses cache');
  assert.ok(Math.abs(dense.queue[0].t - (2 + 3 / 60)) < 1e-6, `landed on ${dense.queue[0].t}, expected ${2 + 3 / 60}`);

  // Sparse 15 fps section inside a 30 fps-nominal VFR stream (66.7 ms > 1.5/30): the kept pictures still link.
  const sparse = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, amode: 'none' });
  through(sparse, [0, 1, 2, 3].map((i) => i / 15));
  P.stepFrame.call(sparse, -1);
  assert.strictEqual(seeksOf(sparse).length, 0, 'sparse VFR step back uses cache');
  assert.ok(Math.abs(sparse.queue[0].t - 2 / 15) < 1e-6, `landed on ${sparse.queue[0].t}, expected ${2 / 15}`);

  // Cache-miss seek in dense 60 fps VFR (e.g. stepping back from a keyframe): lands on N-1, not N-2.
  const miss = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, shownT: 3.0, pauseT: 3.0, shownCount: 1, amode: 'none' });
  P.stepFrame.call(miss, -1);
  assert.strictEqual(seeksOf(miss).length, 1, 'cache miss triggers seek');
  for (let i = 55; i <= 60; i++) P.addFrame.call(miss, yuvFrame(2 + i / 60));
  assert.strictEqual(miss.seekTarget, null, 'seek landed');
  assert.ok(Math.abs(miss.queue[0].t - (2 + 59 / 60)) < 1e-6, `landed on ${miss.queue[0].t}, expected ${2 + 59 / 60}`);
  assert.ok(Math.abs(miss.pauseT - (2 + 59 / 60)) < 1e-6, 'pauseT matches exact previous picture');
  shown(miss);
  ctx.perfNow += 1000;
  P.stepFrame.call(miss, -1);
  assert.strictEqual(seeksOf(miss).length, 1, 'the pictures decoded on the way are kept: the next step back is from memory');
  assert.ok(Math.abs(miss.queue[0].t - (2 + 58 / 60)) < 1e-6, `then ${miss.queue[0].t}`);

  // Forward in-queue seekTime keeps the pictures it passes; a picture of another run is never bridged to.
  const jump = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, shownT: 0, pauseT: 0, shownCount: 1, amode: 'none' });
  jump.shownFrame = yuvFrame(0);
  P.seekTime.call(jump, 1 / 30, false, true);
  for (let i = 1; i <= 4; i++) P.addFrame.call(jump, yuvFrame(i / 30));
  shown(jump);
  P.seekTime.call(jump, 4 / 30);
  shown(jump);
  const n0 = seeksOf(jump).length;
  for (let k = 3; k >= 1; k--) {
    ctx.perfNow += 1000;
    P.stepFrame.call(jump, -1);
    assert.strictEqual(seeksOf(jump).length, n0, `in-queue jump kept frame ${k}`);
    assert.ok(Math.abs(jump.queue[0].t - k / 30) < 1e-6, `frame ${k}: ${jump.queue[0].t * 30}`);
    shown(jump);
  }
  ctx.perfNow += 1000;
  P.stepFrame.call(jump, -1);
  assert.strictEqual(seeksOf(jump).length, n0 + 1, 'frame 0 was shown before the seek, not decoded in this run: seek');
});

test('canServe says cached for a picture kept for steps back, and asks for a decode otherwise', () => {
  const p = player({ firstShown: true, fps: 30, startT: 0, amode: 'none' });
  for (let i = 0; i <= 3; i++) P.addFrame.call(p, yuvFrame(i / 30));
  shown(p);
  for (let i = 1; i <= 3; i++) { P.stepFrame.call(p, 1); shown(p); }
  assert.strictEqual(p.canServe({ frame: 1 }).cost, 'cached', 'frame 1 was passed and kept');
  assert.notStrictEqual(p.canServe({ frame: 20 }).cost, 'cached');
});

test('canServe says cached only for a kept picture the steps back reach without a seek', () => {
  const jump = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, shownT: 0, pauseT: 0, shownCount: 1, amode: 'none' });
  jump.shownFrame = yuvFrame(0);
  P.seekTime.call(jump, 1 / 30, false, true);
  for (let i = 1; i <= 4; i++) P.addFrame.call(jump, yuvFrame(i / 30));
  shown(jump);
  P.seekTime.call(jump, 4 / 30);
  shown(jump);
  if (!jump.frames.has(0)) jump.frames.put(yuvFrame(0)); // kept from before the seek, in no run of this one
  assert.ok(jump.frames.has(0));
  assert.strictEqual(jump.canServe({ frame: 2 }).cost, 'cached', 'frame 2 is linked back from 4');
  const said = jump.canServe({ frame: 0 }).cost;
  const n0 = seeksOf(jump).length;
  P.seekFrame.call(jump, 0);
  assert.strictEqual(seeksOf(jump).length, n0 + 1, 'frame 0 is not linked to this run: the host seeks');
  assert.notStrictEqual(said, 'cached', 'canServe advertised a cache hit the seek did not get');
});

test('a native refresh (new output size) drops the kept pictures: a step back never shows the old resolution', () => {
  const p = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, amode: 'none' });
  for (let i = 0; i <= 3; i++) P.addFrame.call(p, yuvFrame(i / 30));
  shown(p);
  for (let i = 1; i <= 3; i++) { P.stepFrame.call(p, 1); shown(p); }
  assert.ok(p.frames.has(2 / 30), 'frame 2 kept before the resize');
  p.seekAbs = noop;
  P.refreshNativeFrame.call(p, false);
  assert.ok(!p.frames.has(2 / 30) && !p.frames.has(1 / 30), 'pictures of the old size still kept after the refresh');
  assert.notStrictEqual(p.canServe({ frame: 2 }).cost, 'cached');
});

test('non-reference skipping turned off mid-batch: the skipped batch still in flight links to nothing', () => {
  ctx.perfNow = 0;
  const p = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, amode: 'none', playing: true });
  for (let i = 10; i <= 11; i++) P.addFrame.call(p, yuvFrame(i / 30));
  p.setNonRef(true);
  const twelve = yuvFrame(12 / 30);
  P.addFrame.call(p, twelve);
  assert.strictEqual(twelve.prevT, undefined, 'a picture decoded while skipping links to nothing');
  p.setNonRef(false); // the worker gets this after the batch it is decoding (13 and 14 skipped)
  const fifteen = yuvFrame(15 / 30);
  P.addFrame.call(p, fifteen);
  assert.strictEqual(fifteen.prevT, undefined, `15 claims ${fifteen.prevT * 30} as its 1-step predecessor`);
  const sixteen = yuvFrame(16 / 30);
  P.addFrame.call(p, sixteen);
  assert.strictEqual(sixteen.prevT, undefined, 'still the generation that skipped: no picture in it is proven adjacent');
});

test('pause after a finished non-reference interval re-decodes the shown picture (no unproven history kept)', () => {
  ctx.perfNow = 0;
  const p = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, amode: 'none', playing: true, shownT: 15 / 30 });
  const seeks = [];
  p.seekAbs = (t, keep) => seeks.push([t, keep]);
  p.setNonRef(true);
  ctx.perfNow += 500;
  p.setNonRef(false);
  p.pause();
  assert.deepStrictEqual(seeks, [[15 / 30, false]], 'pause kept the pictures of a generation that skipped');
});

test('a decoder recovery starts a new run: the keyframe after it links to nothing decoded before the failure', () => {
  const p = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, amode: 'none', vmode: 'webcodecs',
    vconf: {}, cfg: {} });
  for (let i = 0; i <= 74; i++) P.addFrame.call(p, yuvFrame(i / 30));
  const decs = fakeVideoDecoders();
  try {
    p.webCodecs().openVideo();
    P.addFrame.call(p, yuvFrame(74 / 30));
    decs.made[0].cb.error(new Error('damaged packet'));
  } finally { decs.restore(); }
  const k = yuvFrame(90 / 30);
  P.addFrame.call(p, k);
  assert.strictEqual(k.prevT, undefined, `the keyframe after the failure claims ${k.prevT * 30} as its predecessor`);
  // 74 kept, 90 on screen: a step back from 90 must seek (75..89 were never decoded), not jump to 74 from memory.
  p.queue.length = 0;
  p.stepHistory().keep({ ...yuvFrame(74 / 30), prevT: 73 / 30 });
  p.queue.push(k);
  shown(p);
  ctx.perfNow += 1000;
  const n0 = seeksOf(p).length;
  P.stepFrame.call(p, -1);
  assert.strictEqual(seeksOf(p).length, n0 + 1, 'the step back from the recovered keyframe seeks');
});

test('rapid VFR notches count pictures; paused tick takes only its step', () => {
  // 2. Two rapid notches before the first decode lands: N-2 in a 60 fps section of a 30 fps-nominal stream.
  const m = player({ firstShown: true, fps: 30, startT: 0, meta: { duration: 10 }, shownT: 3.0, pauseT: 3.0, shownCount: 1,
    amode: 'none' });
  P.stepFrame.call(m, -1);
  P.stepFrame.call(m, -1);
  assert.strictEqual(m.seekGoal.goal.from, 3.0, 'counts from the picture stepped from');
  assert.strictEqual(m.seekGoal.goal.steps, -2);
  for (let i = 52; i <= 60; i++) P.addFrame.call(m, yuvFrame(2 + i / 60));
  assert.strictEqual(m.seekTarget, null, 'seek landed');
  assert.ok(Math.abs(m.pauseT - (2 + 58 / 60)) < 1e-6, `landed on ${m.pauseT}, expected N-2 ${2 + 58 / 60}`);
  assert.ok(Math.abs(m.queue[0].t - (2 + 58 / 60)) < 1e-6 && Math.abs(m.queue[1].t - (2 + 59 / 60)) < 1e-6, 'N-1 stays queued');
  assert.strictEqual(m.hold, null);

  // 3. Paused at N-1 in 120 fps VFR (nominal 24 fps, rounded-ms stamps): tick() does not move on to N.
  const ms = (i) => Math.round(i * 1000 / 120) / 1000;
  const t = player({ firstShown: true, fps: 24, startT: 0, shownT: ms(100), pauseT: ms(100), shownCount: 1, amode: 'none',
    queue: [yuvFrame(ms(101)), yuvFrame(ms(102))] });
  t.stepTo = { t: ms(101), gen: t.gen, shown: 1, at: 0 };
  t.pauseT = ms(101);
  P.tick.call(t);
  assert.strictEqual(t.shownT, ms(101), `shown ${t.shownT}, expected ${ms(101)}`);
});

test('opening: the clock holds until the first picture, then runs from there (no count-up and snap back)', () => {
  ctx.perfNow = 0;
  const p = player({ playing: true, amode: 'none' });
  P.anchor.call(p, 0);
  ctx.perfNow = 3000; // the first frame takes 3 s over a slow link
  assert.strictEqual(P.now.call(p), 0, 'the timer ran before a picture was shown');
  assert.strictEqual(P.currentTime.call(p), 0);
  P.tick.call(p); // nothing decoded yet
  assert.strictEqual(P.now.call(p), 0);
  p.queue.push(frame(0), frame(1 / 30));
  P.tick.call(p);
  assert.strictEqual(p.shownT, 0, 'the first frame shows at once');
  assert.ok(!p.behindUntil, 'the wait for the first picture counted as decoding behind');
  assert.strictEqual(P.now.call(p), 0, 'the clock starts at the first picture');
  ctx.perfNow = 3500;
  assert.ok(Math.abs(P.now.call(p) - 0.5) < 1e-9, `then runs normally (${P.now.call(p)})`);
  // A file that starts later (TS at 1.4 s): the clock holds at the start time once it is known.
  ctx.perfNow = 0;
  const ts = player({ playing: true, amode: 'none', startT: null });
  P.anchor.call(ts, 0);
  P.addFrame.call(ts, frame(1.4));
  ctx.perfNow = 2000;
  assert.strictEqual(P.now.call(ts), 1.4);
  P.tick.call(ts);
  assert.strictEqual(ts.shownT, 1.4);
  // Sound only: no picture to wait for, the clock runs.
  ctx.perfNow = 0;
  const a = player({ playing: true, vmode: 'none' });
  P.anchor.call(a, 0);
  ctx.perfNow = 1000;
  assert.ok(Math.abs(P.now.call(a) - 1) < 1e-9, 'a sound-only file waited for a picture');
});

/** A WebCodecs frame stub whose copyTo() finishes when the test says so (copies.shift()()). */
/** A GPU picture whose copy finishes when the test calls copies.shift()(); clones close into `clones`. */
function gpuFrame(t, copies, closed, clones = []) {
  const make = (into) => ({
    format: 'I420', codedWidth: 4, codedHeight: 4, displayWidth: 4, displayHeight: 4, visibleRect: { width: 4, height: 4 },
    colorSpace: {}, allocationSize: () => 24,
    copyTo: () => new Promise((res) => copies.push(() => res([{ offset: 0, stride: 4 }, { offset: 16, stride: 2 }, { offset: 20, stride: 2 }]))),
    clone() { assert.notStrictEqual(this.format, null, 'clone of a closed frame'); return make(clones); },
    close() { assert.notStrictEqual(this.format, null, `frame ${t} closed twice`); into.push(t); this.format = null; },
  });
  return { t, vf: make(closed), bytes: 0 };
}
const settle = () => new Promise((r) => setImmediate(r));
/** Finishes copies one by one, also those the store starts after earlier ones (on its timer). */
async function finishCopies(copies) {
  for (;;) {
    await tick0();
    if (!copies.length) return;
    copies.shift()();
    await settle();
  }
}

/** Decodes frames `from`..`to` on a decoder that stops while `surfaces` of its pictures are held, as hardware ones do. */
async function decodesOnSurfaces(p, from, to, { surfaces, copyable = true }) {
  const copies = [];
  const closed = [];
  for (let k = from; k <= to; k++) {
    for (let i = 0; i < 20 && k - from - closed.length >= surfaces; i++) await finishCopies(copies);
    if (k - from - closed.length >= surfaces) return k;
    const fr = gpuFrame(k / 30, copies, closed);
    if (!copyable) fr.vf.format = 'RGBA';
    P.addFrame.call(p, fr);
  }
  await finishCopies(copies);
  return null;
}

test('over a slow link the subtitles from before a seek are read after its picture, while paused with nothing else to read', () => {
  const leads = (p) => p.worker.msgs.filter((m) => m.type === 'subLead').map((m) => m.t);
  const seekThere = (cfg, playing = false) => {
    const p = pausedAt60({ vmode: 'webcodecs', cfg, playing });
    p.seekAbs(4, playing);
    return p;
  };
  assert.strictEqual(seeksOf(seekThere({})).at(-1).subsLater, undefined, 'a local file: before the picture, as it costs nothing');
  const p = seekThere({ remote: true });
  assert.strictEqual(seeksOf(p).at(-1).subsLater, true);
  P.leadSubs.call(p);
  assert.deepStrictEqual(leads(p), [], 'the picture is still on its way');
  p.seekTarget = null;
  p.shownT = 4;
  p.shownStale = false;
  P.leadSubs.call(p);
  P.leadSubs.call(p);
  assert.deepStrictEqual(leads(p), [4], 'asked once');
  P.onWorker.call(p, { type: 'subLead', gen: p.gen - 1, done: false });
  assert.strictEqual(p.subsOwed, false, 'an answer to an older seek');
  p.pump = noop;
  P.onWorker.call(p, { type: 'subLead', gen: p.gen, done: false });
  P.leadSubs.call(p);
  assert.deepStrictEqual(leads(p), [4, 4], 'it gave way to another read: asked again');
  const playing = seekThere({ remote: true }, true);
  Object.assign(playing, { seekTarget: null, shownT: 4, shownStale: false, playing: true });
  P.leadSubs.call(playing);
  assert.deepStrictEqual(leads(playing), [], 'playing on goes first');
});

test('a long step back lands on a decoder with few output surfaces', async () => {
  const p = pausedAt60({ vmode: 'webcodecs' });
  notches(p, 25);
  const stuck = await decodesOnSurfaces(p, 1, 60, { surfaces: 12 });
  assert.strictEqual(stuck, null, `the decoder stopped at frame ${stuck}: the step holds its surfaces`);
  assert.deepStrictEqual([p.seekTarget, nextFrame(p), seeksOf(p).length], [null, 35, 1]);
});

test('a long step back lands when its pictures cannot leave the GPU', async () => {
  const p = pausedAt60({ vmode: 'webcodecs' });
  notches(p, 25);
  let stuck = await decodesOnSurfaces(p, 1, 60, { surfaces: 12, copyable: false });
  assert.strictEqual(stuck, null, `the decoder stopped at frame ${stuck}`);
  await settle();
  assert.strictEqual(seeksOf(p).length, 2, 'its picture is known now: decoded again, alone');
  stuck = await decodesOnSurfaces(p, 1, 40, { surfaces: 12, copyable: false });
  assert.deepStrictEqual([stuck, p.seekTarget, nextFrame(p)], [null, null, 35]);
  shown(p);
  assert.strictEqual(p.pendingStep(), null);
});

test('decoder burst, seek, hide and dispose close every created VideoFrame', async () => {
  const copies = [];
  const closed = [];
  const created = [];
  const oldDecoder = ctx.VideoDecoder;
  ctx.VideoDecoder = class {
    constructor({ output }) { this.output = output; }
    configure() {}
    close() { this.state = 'closed'; }
  };
  const p = player({ remoteStream: true, vmode: 'webcodecs', amode: 'none', noSpill: true, pump: noop });
  function output(decoder, timestamp) {
    const { vf } = gpuFrame(timestamp, copies, closed);
    vf.timestamp = timestamp;
    const close = vf.close.bind(vf);
    vf.close = () => {
      assert.notStrictEqual(vf.format, null, 'each frame closes exactly once');
      close();
    };
    created.push(timestamp);
    decoder.output(vf);
  }
  try {
    p.webCodecs().openVideo();
    const first = p.vdec;
    for (let i = 0; i < 40; i++) output(first, i * 80_000);
    p.seekAbs(4);
    output(first, 7_999_998); // A decode callback already queued before the seek.
    assert.strictEqual(closed.length, created.length, 'seek drains old frames and late callbacks');

    const second = p.vdec;
    for (let i = 0; i < 5; i++) output(second, 8_000_000 + i * 80_000);
    p.setHidden(true);
    await finishCopies(copies);
    assert.strictEqual(closed.length, created.length, 'hide drains the queued frames');

    p.setHidden(false);
    const last = p.vdec;
    for (let i = 0; i < 5; i++) output(last, 8_000_002 + i * 80_000);
    p.dispose();
    output(last, 9_000_000);
    await finishCopies(copies);
    assert.deepStrictEqual(closed.sort(), created.sort(), 'disposal leaves no live frames');
  } finally {
    ctx.VideoDecoder = oldDecoder;
  }
});

test('remote batch reassembles one large access unit across reads and drops stale fragments', async () => {
  let pulls = 0;
  const batches = [];
  const p = player({ remoteStream: true, pump() { pulls++; }, onBatch(batch) { batches.push(batch); } });
  const part = (gen, offset, data) => ({
    type: 'batch', gen, video: [{ t: 4, data: Uint8Array.from(data) }], audio: [], fragment: { offset, total: 4 },
  });
  await p.onWorker(part(0, 0, [1, 2]));
  assert.strictEqual(pulls, 1);
  assert.strictEqual(batches.length, 0, 'partial access units never reach the decoder');
  p.seekAbs(4);
  await p.onWorker(part(0, 2, [3, 4]));
  assert.strictEqual(batches.length, 0);
  await p.onWorker(part(1, 0, [5, 6]));
  await p.onWorker(part(1, 2, [7, 8]));
  assert.deepStrictEqual(Array.from(batches[0].video[0].data), [5, 6, 7, 8]);
});

test('remote Live transcode reads further ahead within the existing frame budget', () => {
  const p = player({
    remoteStream: true, info: { remoteStream: { linkAdaptive: true } },
    vmode: 'webcodecs', amode: 'none', now: () => 0,
    queue: Array.from({ length: 60 }, (_, i) => ({ t: (i + 1) / 30, bytes: 1000 })),
    frameBudget: 62000,
  });
  for (const t of [-2 / 30, -1 / 30]) p.stepHistory().keep({ t, yuv: { data: new Uint8Array(1000) } });
  p.playing = true;
  p.pump();
  assert.strictEqual(p.worker.msgs.length, 0, 'frames kept for stepping count against the budget');
  p.endSteps();
  p.pump();
  assert.strictEqual(p.worker.msgs.at(-1).type, 'more', 'keeps reading at two seconds buffered');
  p.frameBudget = 120000;
  p.requesting = false;
  p.queue.at(-1).t = 3.25;
  p.pump();
  assert.strictEqual(p.worker.msgs.length, 1, 'stops at the remote playback target');
});

test('remote Live transcode: a quick picture of another frame than the seek target is dropped', () => {
  withStubDecoder((decoders) => {
    const p = player({ remoteStream: true, vmode: 'webcodecs', gen: 2, seekTarget: 4, vconf: {}, hidden: false, fps: 25 });
    const decoded = (gen, t) => {
      p.onWorker({ type: 'quickFrame', gen, t, w: 4, h: 2, data: new Uint8Array(4) });
      return decoders.flatMap((d) => d.chunks).length;
    };
    assert.strictEqual(decoded(2, 1.5), 0, 'the early start of a step back, 2.5 s before the target');
    assert.strictEqual(decoded(1, 4), 0, 'an older seek');
    assert.strictEqual(decoded(2, 4), 1, 'the target itself');
  });
});

test('remote Live transcode: a GOP decoded faster than it copies holds few VideoFrames, keeps the newest, leaks none', async () => {
  const copies = [];
  const closed = [];
  const p = player({ remoteStream: true, vmode: 'webcodecs', seekTarget: 3, pump: noop });
  const gop = Array.from({ length: 60 }, (_, i) => gpuFrame(1 + i / 30, copies, closed));
  for (const fr of gop) p.stepHistory().keep(fr);
  await tick0();
  assert.ok(copies.length <= 3, `${copies.length} copies at once`);
  assert.ok(60 - closed.length <= 6, `${60 - closed.length} VideoFrames held (decoders stall when all are held)`);
  await finishCopies(copies);
  assert.strictEqual(closed.length, 60, 'each GPU frame closed once: copied or evicted');
  assert.strictEqual(p.keptBytes(), 6 * 24, 'the newest six are kept in memory');

  // Another seek's invalidation (or play, hide, dispose) while frames wait or copy: all closed, none kept.
  const closed2 = [];
  const q = player({ remoteStream: true, vmode: 'webcodecs', seekTarget: 3, pump: noop });
  for (let i = 0; i < 6; i++) q.stepHistory().keep(gpuFrame(1 + i / 30, copies, closed2));
  await tick0();
  assert.strictEqual(copies.length, 3);
  P.endSteps.call(q);
  assert.strictEqual(closed2.length, 3, 'waiting frames closed at once');
  await finishCopies(copies);
  assert.strictEqual(closed2.length, 6, 'frames that were copying closed when done');
  assert.strictEqual(q.keptBytes(), 0, 'nothing of the old run kept');

  // Over the budget: the farthest from the target go.
  const closed3 = [];
  const b = player({ remoteStream: true, vmode: 'webcodecs', seekTarget: 3, pump: noop, frameBudget: 24 * 3 / 0.65 });
  b.stepHistory().lookAt(3, -1);
  for (let i = 0; i < 6; i++) b.stepHistory().keep(gpuFrame(1 + i / 30, copies, closed3));
  await tick0();
  await finishCopies(copies);
  assert.ok(b.keptBytes() <= 24 * 3, `kept ${b.keptBytes()} bytes`);
  assert.strictEqual(closed3.length, 6, 'frames over the budget closed too');
});

test('a step back while the pictures before it still copy is served at once, without a seek or a wait', async () => {
  const copies = [];
  const closed = [];
  const clones = [];
  const p = player({ remoteStream: true, vmode: 'webcodecs', amode: 'none', pump: noop, firstShown: true, shownCount: 1,
    shownT: 3, pauseT: 3 });
  P.stepFrame.call(p, -1); // a seek to the previous picture: the decoder runs from the keyframe at 1 s
  const target = p.seekTarget;
  assert.ok(target !== null);
  for (let i = 0; i <= 60; i++) P.addFrame.call(p, gpuFrame(1 + i / 30, copies, closed, clones));
  assert.strictEqual(p.seekTarget, null, 'landed');
  const land = p.queue[0];
  await tick0();
  const inStore = p.frames.stats().copiesInFlight;
  assert.ok(inStore > 0 && inStore <= 3, `${inStore} store copies under way`);
  // Shown: the draw path closes its frame.
  p.queue.shift();
  P.noteShown.call(p, land);
  p.shownT = land.t;
  p.shownCount++;
  land.vf.close();
  ctx.perfNow += 1000;
  P.stepFrame.call(p, -1);
  P.stepFrame.call(p, -1);
  assert.strictEqual(seeksOf(p).length, 1, 'no second seek while the copies run');
  assert.ok(Math.abs(p.pauseT - (land.t - 2 / 30)) < 1e-6, `two pictures back at once: ${p.pauseT}`);
  for (const fr of p.queue.splice(0)) P.release.call(p, fr); // the draw path closes what it was handed
  await finishCopies(copies);
  P.dispose.call(p);
  assert.strictEqual(new Set(closed).size, closed.length, 'each decoded frame closed once');
  assert.strictEqual(closed.length, 61, 'every decoded frame closed');
});

test('playbackPhase(): one source of truth for a held or running clock', () => {
  ctx.perfNow = 0;
  const phase = (extra) => { const p = player({ playing: true, shownT: 0, ...extra }); return [p, P.playbackPhase.call(p)]; };
  assert.strictEqual(P.playbackPhase.call(player({ scrubHeldT: 3, playing: true })), 'scrubbing', 'scrub beats everything');
  assert.strictEqual(P.playbackPhase.call(player({ playing: false })), 'paused');
  assert.strictEqual(phase({ shownT: null })[1], 'loading', 'playing, no picture yet');
  assert.strictEqual(phase({ shownT: null, vmode: 'none' })[1], 'playing', 'sound-only files never load a picture');
  assert.strictEqual(phase({ seekTarget: 5 })[1], 'seeking');
  assert.strictEqual(phase({ seekTarget: 5, vmode: 'none' })[1], 'playing', 'sound-only files never wait for a frame');
  assert.strictEqual(phase({ acWaking: true })[1], 'waking');
  assert.strictEqual(phase({ shownT: null, seekTarget: 5, acWaking: true })[1], 'loading', 'loading wins over seeking and waking');
  assert.strictEqual(phase({ seekTarget: 5, acWaking: true })[1], 'seeking');
  assert.strictEqual(phase({ followerClock: () => 7, seekTarget: 5, shownT: null })[1], 'playing', 'a follower runs on its leader');
  // clockRunning() and now() agree: only 'playing' advances.
  const [run] = phase({});
  P.anchor.call(run, 1);
  ctx.perfNow = 500;
  assert.strictEqual(P.clockRunning.call(run), true);
  assert.ok(Math.abs(P.now.call(run) - 1.5) < 1e-9, 'running clock advances');
  for (const extra of [{ seekTarget: 5, pauseT: 2 }, { acWaking: true, pauseT: 2 }, { shownT: null, pauseT: 2 }]) {
    const [held] = phase(extra);
    P.anchor.call(held, 1);
    assert.strictEqual(P.clockRunning.call(held), false);
    assert.strictEqual(P.now.call(held), 2, 'a held clock stays at pauseT');
  }
  assert.strictEqual(P.now.call(player({ scrubHeldT: 3 })), 3);
  assert.strictEqual(P.now.call(player({ pauseT: 4 })), 4);
  assert.strictEqual(P.now.call(player({ playing: true, shownT: 0, followerClock: () => 7, seekTarget: 5 })), 7);
  // Sound may be queued while running or while only the audio context wakes; never while loading or seeking.
  assert.strictEqual(P.audioMayRun.call(phase({})[0]), true);
  assert.strictEqual(P.audioMayRun.call(phase({ acWaking: true })[0]), true);
  assert.strictEqual(P.audioMayRun.call(phase({ seekTarget: 5 })[0]), false);
  assert.strictEqual(P.audioMayRun.call(phase({ shownT: null })[0]), false);
  assert.strictEqual(P.audioMayRun.call(player({ playing: false })), false);
  assert.strictEqual(P.audioMayRun.call(player({ scrubHeldT: 1, playing: true, shownT: 0 })), false);
});

// ---- Live transcode / Remote-SSH ------------------------------------------------------------------------------------

test('remote Live transcode: play from the page\'s packets asks the host once for what follows', async () => {
  // The host's reply to a seek that offered the held GOP (seeked.have): the held packets and sound feed in, and one
  // request goes out for what follows. Two in flight could arrive out of order.
  const { PacketCache } = require('../../media/dist/engine-core');
  for (const sound of [[], [{ kind: 'opus', t: 2, sampleRate: 48000, head: new Uint8Array(1), packets: [new Uint8Array(1)], skip: 0, samples: 960 }]]) {
    const cache = new PacketCache({ order: 'monotonic' });
    cache.add(1, { t: 2, key: true, idr: true, data: new Uint8Array(4) });
    for (const it of sound) cache.addSound(it);
    const p = player({
      remoteStream: true, vmode: 'webcodecs', amode: sound.length ? 'soft' : 'none', playing: true, pauseT: 2, firstShown: true, packetCache: cache,
    });
    p.remoteRoute().opus.decode = async () => [];
    p.seekAbs(2, true);
    assert.strictEqual(seeksOf(p)[0].have.audioUntil, sound.length ? 2.02 : undefined, 'the sound held is offered too');
    P.onWorker.call(p, { type: 'seeked', gen: p.gen, t: 2, have: true });
    await settle();
    await settle();
    const mores = p.worker.msgs.filter((m) => m.type === 'more');
    assert.strictEqual(mores.length, 1, `${sound.length ? 'Opus' : 'no'} sound held: ${mores.length} requests in flight`);
  }
});

test('a paused seek whose first frame is just after an exact target shows that frame before it counts as landed', () => {
  ctx.perfNow = 100;
  const f = 1 / 30;
  const p = player({ remoteStream: true, vmode: 'webcodecs', amode: 'none', gen: 1, seekTarget: 2, pauseT: 2, shownT: 1,
    shownStale: true, seekStartMs: 0, firstShown: true, pump: noop });
  P.addFrame.call(p, frame(2 + 0.6 * f)); // nothing earlier decoded: the source's next frame sits 0.6 frame after
  assert.strictEqual(p.lastSeekMs, undefined, 'not landed until its picture is shown');
  P.tick.call(p);
  assert.strictEqual(p.shownT, 2 + 0.6 * f, 'the frame is drawn');
  assert.strictEqual(p.shownStale, false, 'no ring left up');
  assert.strictEqual(p.lastSeekMs, 100, 'landed once shown');
  assert.strictEqual(p.syncState().current, true, 'the picture shown is current');
});

test('a quick still commits a receipt of its own picture (its frame, its time in the source) and leaves the shown time alone', () => {
  withStubDecoder((decoders) => {
    ctx.perfNow = 100;
    const startT = 1 / 60;
    const target = startT + 10;
    const p = player({ remoteStream: true, vmode: 'webcodecs', vconf: {}, amode: 'none', gen: 1, n: 600, startT,
      seekTarget: target, pauseT: target, shownT: startT, shownStale: true, seekStartMs: 0, firstShown: true, pump: noop });
    showQuick(p, decoders, target);
    const c = p.committedPicture();
    assert.deepStrictEqual([c.quality, c.frame, c.pts], ['quick', 300, target]);
    assert.ok(Math.abs(c.sourceTime - 10) < 1e-9, `the still is 10 s into the source, not ${c.sourceTime}`);
    assert.deepStrictEqual([p.shownT, p.currentFrame(), p.seekTarget], [startT, 0, target],
      'the decoder still shows the picture before the seek: a capture reads the receipt, not this');
    P.addFrame.call(p, frame(target));
    P.tick.call(p);
    const full = p.committedPicture();
    assert.deepStrictEqual([full.quality, full.frame, full.pts, full.sourceTime, p.shownT], ['full', 300, target, c.sourceTime, target]);
    const srcT = 20;
    P.addFrame.call(p, { ...frame(target + 1 / 30), srcT });
    p.pauseT = target + 1 / 30;
    P.tick.call(p);
    const native = p.committedPicture();
    assert.deepStrictEqual([native.srcPts, native.sourceTime], [srcT, srcT - startT], 'a picture with the source\'s own timestamp is asked for by it');
  });
});

test('previewReady: on only while a quick picture of the pending seek target is on stage', () => {
  withStubDecoder((decoders) => {
    ctx.perfNow = 100;
    const p = player({ remoteStream: true, vmode: 'webcodecs', vconf: {}, amode: 'none', gen: 1, seekTarget: 2, pauseT: 2,
      shownT: 1, shownStale: true, seekStartMs: 0, firstShown: true, pump: noop, present: noop });
    const quick = (t) => {
      const before = p.quickStats?.shown ?? 0;
      showQuick(p, decoders, t);
      return p.quickStats.shown === before + 1;
    };
    assert.strictEqual(p.portFacts().previewReady, false, 'a stale picture far from the target: no preview');
    assert.ok(quick(2), 'the quick picture is shown');
    let f = p.portFacts();
    assert.strictEqual(f.previewReady, true, 'the quick picture of the target is on stage');
    assert.ok(f.owesFrame && f.pendingSeek && f.stale, 'the exact frame is still owed');
    p.playing = true;
    assert.strictEqual(p.portFacts().previewReady, false, 'playing: a preview never stands in for a stall');
    p.playing = false;
    p.seekTarget = 3;
    assert.strictEqual(p.portFacts().previewReady, false, 'a preview of another target does not count');
    p.seekTarget = 2;
    P.addFrame.call(p, frame(2));
    P.tick.call(p);
    f = p.portFacts();
    assert.ok(f.previewReady === false && !f.owesFrame, 'the full frame landed: the flag is cleared');
    p.seekTarget = 2;
    assert.strictEqual(p.portFacts().previewReady, false, 'a full picture shown since the quick one replaces it');

    p.remoteStream = false;
    p.seekAbs(4);
    p.remoteStream = true;
    assert.ok(quick(4) && p.portFacts().previewReady, 'a quick picture for the new seek');
    p.remoteStream = false;
    p.seekAbs(4);
    assert.strictEqual(p.portFacts().previewReady, false, 'a new seek, even to the same time, clears it');
  });
});

test('remote Live transcode: a fill that stops short is held only as far as its packets reach', () => {
  const cache = new (require('../../media/dist/engine-core').PacketCache)({ order: 'monotonic' });
  const fps = 30;
  const pk = (i) => ({ t: i / fps, key: i % 15 === 0, idr: i % 15 === 0, data: new Uint8Array(10) });
  const timers = fakeTimers();
  try {
    for (const done of [{ error: 'ffmpeg exit 1' }, {}]) {
      cache.clear();
      const p = player({ remoteStream: true, vmode: 'webcodecs', packetCache: cache, shownT: 3 });
      p.remoteRoute().fill.schedule();
      timers.run();
      assert.deepStrictEqual({ ...p.worker.msgs.at(-1) }, { type: 'fill', id: 1, from: 1, to: 3 });
      p.onWorker({ type: 'fillBatch', id: 1, video: Array.from({ length: 20 }, (_, i) => pk(30 + i)), done: false }); // 1.000-1.633 s
      p.onWorker({ type: 'fillBatch', id: 1, video: [], done: true, ...done });
      assert.ok(cache.find(1.5), 'what arrived is held');
      assert.strictEqual(cache.find(2.5), null, `${done.error || 'no error'}: the missing tail is not claimed as held`);
    }
  } finally { timers.restore(); }
});

test('remote Live transcode: a play seek offers the held GOP with the encode it came from', () => {
  const cache = new (require('../../media/dist/engine-core').PacketCache)({ order: 'monotonic' });
  for (let i = 0; i < 20; i++) cache.add(5, { t: 2 + i / 30, key: i === 0, idr: i === 0, data: new Uint8Array(10), enc: 7 });
  const p = player({ remoteStream: true, vmode: 'webcodecs', amode: 'none', packetCache: cache, playing: true, soundCacheOff: true });
  P.seekAbs.call(p, 2.2, true);
  const seek = seeksOf(p).at(-1);
  assert.ok(seek.have, 'the held GOP is offered');
  assert.strictEqual(seek.have.enc, 7, 'with its encode');
});

test('remote Live transcode: an old sharp-frame result neither cancels nor stands in for the current request', () => {
  const drawn = [];
  const vf = (t) => ({ timestamp: Math.round(t * 1e6), closed: false, close() { this.closed = true; } });
  withStubDecoder((decoders) => {
    for (const t2 of [3, 2]) { // a newer request for another frame, and for the same frame again
      const p = player({ remoteStream: true, nativeLossy: true, vmode: 'webcodecs', vconf: {}, shownT: 2, shownCount: 1,
        pendingStep: () => false, gl: { drawFrame: (f) => drawn.push(f.timestamp), drawYuv: noop } });
      drawn.length = 0;
      askSharp(p);
      p.onWorker({ type: 'sharpFrame', id: p.sharp.id, t: 2, data: new Uint8Array(4), done: true });
      // Another picture is shown (or the same frame again after a seek away and back): a new request goes out.
      p.cancelSharp();
      p.gen++;
      p.shownT = t2;
      p.shownCount = 2;
      askSharp(p);
      const current = p.sharp;
      p.onWorker({ type: 'sharpFrame', id: current.id, t: t2, data: new Uint8Array(4), done: true });
      const dec = decoders.at(-1);
      dec.output(vf(2)); // the first request's picture comes out now
      assert.strictEqual(p.sharp, current, `t ${t2}: the old result leaves the current request alone`);
      assert.deepStrictEqual(drawn, [], `t ${t2}: the old result is not drawn`);
      dec.output(vf(t2));
      assert.deepStrictEqual(drawn, [Math.round(t2 * 1e6)], `t ${t2}: the current one is`);
      assert.strictEqual(p.sharp, null);
      assert.strictEqual(p.sharpStats.shown, 1);
    }
  });
});

/** A stub WebCodecs decoder in the engine's context for fn; returns the decoders made. */
function withStubDecoder(fn) {
  const oldDecoder = ctx.VideoDecoder;
  const oldChunk = ctx.EncodedVideoChunk;
  const decoders = [];
  ctx.VideoDecoder = class {
    constructor({ output }) { this.output = output; this.state = 'unconfigured'; this.chunks = []; decoders.push(this); }
    configure(c) { this.config = c; this.state = 'configured'; }
    decode(c) { this.chunks.push(c); }
    flush() { return Promise.resolve(); }
    close() { this.state = 'closed'; }
  };
  ctx.EncodedVideoChunk = class { constructor(o) { Object.assign(this, o); } };
  try { fn(decoders); } finally {
    ctx.VideoDecoder = oldDecoder;
    ctx.EncodedVideoChunk = oldChunk;
  }
}

/** Asks for the sharp still of the picture `p` rests on, without the wait before it. */
function askSharp(p) {
  const timers = fakeTimers();
  try {
    p.route.notify('shown');
    timers.run();
  } finally { timers.restore(); }
}

/** The host's quick still of `t` for the seek on its way, decoded at once. */
function showQuick(p, decoders, t) {
  p.onWorker({ type: 'quickFrame', gen: p.gen, t, w: 0, h: 0, data: new Uint8Array(4) });
  decoders.at(-1).output({ timestamp: Math.round(t * 1e6), displayWidth: 4, displayHeight: 2, close: noop });
}

test('remote Live transcode: pausing on a lossy playing frame asks for its sharp still', () => {
  withStubDecoder(() => {
    const p = player({ remoteStream: true, nativeLossy: true, vmode: 'webcodecs', vconf: {}, playing: true, shownT: 2, shownCount: 5,
      pendingStep: () => false });
    P.pause.call(p);
    assert.ok(p.epochs().timer('sharp').pending, 'Space during degraded playback sharpens the paused frame without a new picture');
    P.cancelSharp.call(p);
    const local = player({ vmode: 'webcodecs', vconf: {}, playing: true, shownT: 2 });
    P.pause.call(local);
    assert.ok(!local.epochs().timer('sharp').pending, 'a local decode is already exact');
  });
});

test('remote Live transcode: a late sharp still cannot complete a cached backward step', () => {
  const timers = fakeTimers();
  try {
    withStubDecoder((decoders) => {
      const p = player({ remoteStream: true, nativeLossy: true, vmode: 'webcodecs', amode: 'none', vconf: {}, loop: false });
      const acks = [];
      p.wantPort = new ctx.VpePlayback.EnginePortAdapter(p, (a) => acks.push(a));
      const want = (gen, pos) => ({ gen, playing: false, rate: 1, loop: false, hidden: false, follow: null, pos });
      const position = (gen) => acks.find((a) => a.operation === 'position' && a.gen === gen);
      for (let k = 50; k <= 62; k++) P.addFrame.call(p, yuvFrame(k / 30));
      p.wantPort.setWant(want(1, { gen: 1, frame: 61 }));
      p.wantPort.reconcile(true, true);
      P.tick.call(p, 0);
      P.tick.call(p, 0);
      assert.strictEqual(position(1)?.frame, 61, 'paused on 61');
      timers.run();
      const asked = p.worker.msgs.find((m) => m.type === 'sharp');
      assert.ok(asked, 'the lossy 61 asks for its sharp still');
      p.onWorker({ type: 'sharpFrame', id: asked.id, t: asked.t, data: new Uint8Array(4), done: true });
      p.setWant(want(2, { gen: 2, frame: 60, land: -1 }));
      assert.strictEqual(p.seekTarget, null, 'no decoder seek');
      assert.ok(p.queue.some((x) => x.t === 60 / 30), '60 is queued from memory');
      decoders.at(-1).output({ timestamp: Math.round(asked.t * 1e6), displayWidth: 2, displayHeight: 2, close() {} });
      assert.strictEqual(position(2), undefined, 'the still of 61 settles nothing for the step to 60');
      P.tick.call(p, 0);
      P.tick.call(p, 0);
      assert.strictEqual(p.currentFrame(), 60);
      assert.strictEqual(position(2)?.frame, 60, 'the step settles on 60');
    });
  } finally { timers.restore(); }
});

test('remote Live transcode: the sharp decoder takes the level of a still larger than the playing size', () => {
  withStubDecoder((decoders) => {
    const p = player({ remoteStream: true, nativeLossy: true, vmode: 'webcodecs', shownT: 2, shownCount: 1, pendingStep: () => false,
      vconf: { codec: 'avc1.640028', codedWidth: 640, codedHeight: 360 } });
    const sharpAt = (w, h, level) => {
      askSharp(p);
      p.onWorker({ type: 'sharpFrame', id: p.sharp.id, t: 2, w, h, level, data: new Uint8Array(4), done: true });
    };
    sharpAt(3840, 2160, 51); // 480p playing, a 4K still
    assert.deepStrictEqual([decoders.length, decoders[0].config.codec, decoders[0].config.codedWidth, decoders[0].config.codedHeight],
      [1, 'avc1.640033', 3840, 2160]);
    sharpAt(1920, 1080, 40);
    assert.strictEqual(decoders.length, 1, 'a smaller still reuses it');
    sharpAt(7680, 4320, 61);
    assert.deepStrictEqual([decoders.length, decoders[0].state, decoders[1].config.codec], [2, 'closed', 'avc1.64003d'], 'a larger one replaces it');
    assert.strictEqual(p.vconf.codec, 'avc1.640028', 'the playing decoder config is untouched');
  });
});

test('DecoderPort: a picture size sent now replaces one waiting for the next seek', () => {
  const p = player({ meta: { duration: 10, size: 1e6, native: true } });
  assert.strictEqual(p.setOutputSize(640, 360, { when: 'next-seek' }), true);
  assert.strictEqual(p.setOutputSize(1280, 720, { when: 'now' }), true);
  p.seekAbs(2);
  const views = p.worker.msgs.filter((m) => m.type === 'view').map((m) => [m.w, m.h]);
  assert.deepStrictEqual(views, [[1280, 720]], 'the older next-seek size is never sent');
  const q = player({ meta: { duration: 10, size: 1e6, native: true } });
  q.setOutputSize(640, 360, { when: 'next-seek' });
  q.seekAbs(2);
  q.seekAbs(3);
  assert.deepStrictEqual(q.worker.msgs.filter((m) => m.type === 'view').map((m) => [m.w, m.h]), [[640, 360]], 'sent once, with the next seek');
});

test('DecoderPort: portInfo().lossy follows the Live transcode the host chose', async () => {
  const info = { video: { width: 1280, height: 720 } };
  const p = player({ remoteStream: true, vmode: 'webcodecs', nativeLossy: false, info, meta: { duration: 10, size: 1e6, native: true } });
  assert.strictEqual(p.portInfo().lossy, false, 'visually lossless transcode');
  await p.onWorker({ type: 'transcodeInfo', transcode: { lossy: true } });
  assert.strictEqual(p.portInfo().lossy, true, 'lossy transcode');
  await p.onWorker({ type: 'transcodeInfo', transcode: { lossy: false } });
  assert.strictEqual(p.portInfo().lossy, false);
});

test('DecoderPort: a failed open is a fatal port error; a stale decode error is dropped', async () => {
  const p = player({ gen: 5 });
  const errors = [];
  p.onPort('error', (e) => errors.push(e));
  await p.onWorker({ type: 'error', where: 'open', message: 'not a video' });
  assert.deepStrictEqual(errors.map((e) => [e.where, e.fatal, e.gen]), [['open', true, 5]]);
  errors.length = 0;
  // Three replies to an older request (gen 4) must not count against the newest one's three tries.
  for (let i = 0; i < 3; i++) await p.onWorker({ type: 'error', gen: 4, where: 'more', message: 'damaged' });
  assert.deepStrictEqual(errors, [], 'stale errors emit nothing');
  await p.onWorker({ type: 'error', gen: 5, where: 'more', message: 'damaged' });
  assert.deepStrictEqual(errors.map((e) => [e.gen, e.fatal]), [[5, false]], 'the first try of the current request');
});

test('DecoderPort: a stale decode error keeps the loop cache', async () => {
  const cache = { video: [], audio: [], buffers: new Set(), bytes: 0 };
  const p = player({ gen: 5, loopCache: cache });
  await p.onWorker({ type: 'error', gen: 4, where: 'more', message: 'damaged' });
  assert.strictEqual(p.loopCache, cache);
});

test('DecoderPort: a throwing listener neither stops the others nor the end of playback', () => {
  const p = player({ shownT: 9, pauseT: 9, playing: true, loop: false });
  const seen = [];
  p.onPort('end', () => { throw new Error('listener bug'); });
  p.onPort('end', (e) => seen.push(e.reason));
  p.finishPlayback(9.9, 'natural', true, 'end');
  assert.deepStrictEqual(seen, ['natural']);
  assert.strictEqual(p.playing, false, 'paused at the end');
  const q = player({ shownT: 9, pauseT: 9, playing: true, loop: false });
  const later = [];
  q.onPort('end', () => q.close());
  q.onPort('end', () => later.push('called'));
  q.finishPlayback(9.9, 'natural', true, 'end');
  assert.deepStrictEqual(later, [], 'nothing is delivered after close()');
});

test('Compare: a tile that is not the sound tile pulls no sound and tells its Live transcode host; the sound tile does', () => {
  const p = player({ remoteStream: true, cfg: { native: true }, vmode: 'webcodecs', amode: 'opus', playing: true, startT: 0,
    openSent: true, queue: Array.from({ length: 60 }, (_, i) => frame(i / 30)), now: () => 0.5, budget: () => 1e9 });
  const mores = () => p.worker.msgs.filter((m) => m.type === 'more').length;
  p.pump();
  assert.strictEqual(mores(), 1, 'the sound tile asks for more: its sound runs out');
  p.requesting = false;
  p.setWantsAudio(false);
  assert.strictEqual(JSON.stringify(p.worker.msgs.filter((m) => m.type === 'wantsAudio').pop()), '{"type":"wantsAudio","on":false,"t":0.5}');
  p.pump();
  assert.strictEqual(mores(), 1, 'a muted tile with picture enough does not pull for sound');
  p.setWantsAudio(false);
  assert.strictEqual(p.worker.msgs.filter((m) => m.type === 'wantsAudio').length, 1, 'no change, no message');
  p.setWantsAudio(true);
  assert.strictEqual(JSON.stringify(p.worker.msgs.filter((m) => m.type === 'wantsAudio').pop()), '{"type":"wantsAudio","on":true,"t":0.5}');
  assert.strictEqual(mores(), 2, 'the new sound tile pulls its sound at once');

  // Quick A/B toggle while contiguous audio is already queued asks the host from the end of that queue (no overlap).
  const q = player({ remoteStream: true, cfg: { native: true }, vmode: 'webcodecs', amode: 'soft', playing: true, startT: 0,
    openSent: true, now: () => 1.3, pump: noop });
  q.audio.push({ t: 1, dur: 1 }, { t: 2, dur: 1 });
  q.setWantsAudio(false);
  q.setWantsAudio(true);
  assert.strictEqual(JSON.stringify(q.worker.msgs.filter((m) => m.type === 'wantsAudio').pop()), '{"type":"wantsAudio","on":true,"t":3}');

  const early = player({ remoteStream: true, cfg: { native: true }, vmode: 'webcodecs', amode: 'opus', pump: noop });
  early.setWantsAudio(false);
  assert.strictEqual(early.worker.msgs.length, 0, 'before the host opened the file: its open message tells it');
});

test('Compare: a follower behind its clock never fast-forwards: a gap is never shown, within LATE_S it catches up at a bounded rate', () => {
  ctx.perfNow = 0;
  let clockT = 0;
  const p = player({ playing: true, fps: 30, n: 60000, startT: 0, shownT: null, pauseT: 0, firstShown: true, amode: 'none',
    meta: { duration: 2000, size: 1e6 }, followerClock: () => clockT, pump: noop });
  p.addFrame(frame(0));
  p.tick();
  assert.strictEqual(p.shownT, 0, 'in step at 0');
  // Late join or a clock jump: the clock is 1000 s on; the decoder goes on from 0 at twice real time.
  clockT = 1000;
  let decoded = 0;
  const shown = new Set();
  for (let ms = 16; ms <= 2000; ms += 16) {
    ctx.perfNow = ms;
    clockT = 1000 + ms / 1000;
    while (decoded < (ms / 1000) * 60) { decoded++; p.addFrame(frame(decoded / 30)); }
    p.tick();
    shown.add(p.shownT);
  }
  assert.deepStrictEqual([...shown], [0], 'no picture of the 1000 s gap is shown: it waits to be sought');
  // 10 s behind mid-playback: the same.
  p.addFrame(frame(990.0));
  p.queue.sort((a, b) => a.t - b.t);
  ctx.perfNow += 16;
  p.tick();
  assert.strictEqual(p.shownT, 0, '10 s behind: still not played through');

  // Within LATE_S (0.3 s behind, everything decoded): it catches up at most NUDGE_RATE_MAX times real time.
  const q = player({ playing: true, fps: 30, n: 60000, startT: 0, shownT: null, pauseT: 0, firstShown: true, amode: 'none',
    meta: { duration: 2000, size: 1e6 }, followerClock: () => clockT, pump: noop });
  ctx.perfNow = 0;
  clockT = 10;
  q.addFrame(frame(10));
  q.tick();
  assert.strictEqual(q.shownT, 10);
  for (let k = 1; k <= 120; k++) q.addFrame(frame(+(10 + k / 30).toFixed(6)));
  clockT = 10.3;
  let last = q.shownT;
  for (let ms = 16; ms <= 1500; ms += 16) {
    ctx.perfNow = ms;
    clockT = 10.3 + ms / 1000;
    q.tick();
    assert.ok(q.shownT - last <= 1.5 * 0.016 + 0.25 / 30 + 1 / 30 + 1e-6, `a bounded step at ${ms} ms: ${last} -> ${q.shownT}`);
    last = q.shownT;
  }
  assert.ok(Math.abs(q.shownT - clockT) <= 1 / 30 + 1e-6, `caught up (${q.shownT} vs ${clockT})`);
});

test('Live transcode: a stream whose host turned its sound off for a slow link stops pulling for sound', () => {
  const p = player({ remoteStream: true, cfg: { native: true }, vmode: 'webcodecs', amode: 'opus', playing: true, startT: 0,
    queue: Array.from({ length: 60 }, (_, i) => frame(i / 30)), now: () => 0.5, budget: () => 1e9,
    info: { transcode: { audioMuted: true } } });
  const mores = () => p.worker.msgs.filter((m) => m.type === 'more').length;
  p.pump();
  assert.strictEqual(mores(), 0, 'picture enough, and no sound will come');
  p.info.transcode = { audioMuted: false };
  p.pump();
  assert.strictEqual(mores(), 1, 'back on: it pulls its sound again');
});

test('Compare: follower sound stays running across a short back-seek or < 0.5 s A-B loop', () => {
  ctx.perfNow = 0;
  const p = player({ playing: true, fps: 30, holdAt: () => { p.heldCount = (p.heldCount || 0) + 1; } });
  p.heldCount = 0;
  // Advance to 2.0 s, then wrap back 0.3 s (1.7 s) and keep playing forward.
  for (let i = 0; i < 20; i++) { ctx.perfNow += 16; assert.strictEqual(P.followLeader.call(p, 1.7 + i * 0.016), false); }
  for (let loop = 0; loop < 3; loop++) {
    for (let i = 0; i < 18; i++) { ctx.perfNow += 16; assert.strictEqual(P.followLeader.call(p, 1.7 + i * 0.016), false); }
  }
  assert.strictEqual(p.heldCount, 0, 'short backward wraps never trip the standstill hold');
});

test('Compare: a follower sound tile stops its sound while the clock tile holds, and resumes in step with it', () => {
  ctx.perfNow = 0;
  const started = [];
  const ac = Object.assign(fakeAc(), {
    createBufferSource() {
      const src = { buffer: null, onended: null, connect() {}, disconnect() {}, start(when, offset = 0) { this.started = { when, offset }; started.push(this); }, stop() { this.stopped = true; } };
      return src;
    },
  });
  let leader = 1;
  const p = player({ ac, gain: { gain: { value: 1 }, connect() {} }, amode: 'soft', vmode: 'webcodecs', playing: true, startT: 0,
    shownT: 1, pauseT: 1, firstShown: true, followerClock: () => leader, queue: [] });
  for (let i = 0; i < 6; i++) P.addAudio.call(p, i, 48000, [new Float32Array(48000)]);
  p.anchor(1, 'play');
  const at = (ms, t) => { ctx.perfNow = ms; leader = t; ac.currentTime = ms / 1000; p.tick(); };
  at(0, 1);
  at(16, 1.016);
  assert.ok(p.sources.size > 0, 'the follower plays its sound');
  const playingSrc = [...started];
  // The clock tile holds (rebuffering): its time stands still for well over the hold threshold.
  for (let ms = 32; ms <= 600; ms += 16) at(ms, 1.03);
  assert.ok(playingSrc.every((s) => s.stopped), 'the sound that ran on stops');
  assert.strictEqual(p.sources.size, 0, 'nothing plays while the clock tile holds');
  // The clock tile goes on: the follower's sound starts again where the picture is, not ahead by the hold.
  const before = started.length;
  at(616, 1.046);
  at(632, 1.062);
  const chunk = p.audio.find((c) => c.t === 1);
  const src = started[before];
  assert.ok(chunk && src && !src.stopped && p.sources.size > 0, 'sound again');
  const heard = chunk.t + src.started.offset + ac.currentTime - src.started.when;
  assert.ok(Math.abs(heard - 1.062) < 0.02, `sound at ${heard.toFixed(3)} s, picture at 1.062 s`);
});

test('remote rebuffer: the hold lasts until a watermark of picture is queued; the end, a full queue or a time limit end it', () => {
  const starved = (extra = {}) => {
    ctx.perfNow = 0;
    const p = player({ remoteStream: true, amode: 'none', pump: noop, ...extra });
    p.play();
    for (let i = 0; i <= 30; i++) { p.addFrame(frame(i / 30)); ctx.perfNow = i * 1000 / 30; p.tick(); }
    for (ctx.perfNow = 1100; ctx.perfNow <= 1600; ctx.perfNow += 10) p.tick();
    assert.ok(p.waitPic, 'the stream ran dry');
    return p;
  };
  const step = (p, ms = 10) => { ctx.perfNow += ms; p.tick(); };

  const p = starved();
  const held = p.now();
  for (let i = 1; i <= 8; i++) { p.addFrame(frame(1 + i / 30)); step(p); }
  assert.ok(p.waitPic, 'the first frames back do not end the hold (no bounce)');
  assert.strictEqual(p.now(), held, 'the clock stays while it holds');
  for (let i = 9; i <= 20; i++) p.addFrame(frame(1 + i / 30));
  step(p);
  assert.ok(!p.waitPic, 'a watermark of queued picture ends the hold');
  step(p, 100);
  assert.ok(p.now() > held, 'and the clock runs again');

  const e = starved();
  e.addFrame(frame(1 + 5 / 30));
  e.eof = true;
  step(e);
  assert.ok(!e.waitPic, 'the end of the file: plays what there is');
  const v = starved();
  v.addFrame(frame(1 + 5 / 30));
  v.videoEnd = true;
  step(v);
  assert.ok(!v.waitPic, 'the end of the picture: plays what there is');

  const f = starved({ frameBudget: 3 });
  for (let i = 5; i <= 8; i++) f.addFrame(frame(1 + i / 30));
  step(f);
  assert.ok(!f.waitPic, 'a queue that cannot hold the watermark does not wait for it');

  const t = starved();
  t.addFrame(frame(1 + 6 / 30));
  for (let ms = 0; ms < 5000 && t.waitPic; ms += 50) step(t, 50);
  assert.ok(!t.waitPic, 'a hold never lasts forever');
});

test('remote rebuffer: a stream that keeps running dry waits longer each time, at most 8 s; a local clip without sound does not', () => {
  const holds = (extra) => {
    ctx.perfNow = 0;
    const p = player({ amode: 'none', pump: noop, ...extra });
    p.play();
    for (let i = 0; i <= 30; i++) { p.addFrame(frame(i / 30)); ctx.perfNow = i * 1000 / 30; p.tick(); }
    const waits = [];
    const targets = [];
    let since = null;
    for (ctx.perfNow = 1100; ctx.perfNow <= 40000 && waits.length < 5; ctx.perfNow += 10) {
      p.tick();
      if (p.waitPic && since === null) {
        since = ctx.perfNow;
        targets.push(p.pipeline().rebufferTarget);
        p.addFrame(frame(p.now() + 1 / 30)); // one frame back: never the watermark
      } else if (!p.waitPic && since !== null) {
        waits.push(ctx.perfNow - since);
        since = null;
      }
    }
    return { waits, targets };
  };
  const remote = holds({ remoteStream: true });
  assert.deepStrictEqual(remote.targets, [0.4, 0.8, 1.6, 3.2, 3.2], 'the watermark doubles within a streak, up to 3.2 s');
  const caps = [2500, 5000, 8000, 8000, 8000];
  remote.waits.forEach((ms, i) => assert.ok(Math.abs(ms - caps[i]) <= 20, `wait ${i + 1}: ${ms} ms, cap ${caps[i]} ms`));
  const local = holds({ remoteStream: false, whenSlow: 'every' });
  assert.strictEqual(local.waits.length, 5, 'a local clip without sound waits on its picture too');
  assert.ok(local.waits.every((ms) => ms <= 20), `and goes on with its next frame, no watermark: ${local.waits}`);
});

/** Timers on the engine's global, held until run(): what is still pending after a dispose leaked. */
function fakeTimers() {
  const saved = { setTimeout: ctx.setTimeout, clearTimeout: ctx.clearTimeout };
  const pending = new Map();
  let next = 1;
  ctx.setTimeout = (fn) => { const id = next++; pending.set(id, fn); return id; };
  ctx.clearTimeout = (id) => { pending.delete(id); };
  return {
    pending,
    run() { const due = [...pending.values()]; pending.clear(); for (const fn of due) fn(); },
    restore() { Object.assign(ctx, saved); },
  };
}

/** A WebCodecs VideoDecoder stand-in that keeps its callbacks, so a test can fire late outputs and errors. */
function fakeVideoDecoders() {
  const saved = ctx.VideoDecoder;
  const made = [];
  ctx.VideoDecoder = class {
    constructor(cb) { this.cb = cb; this.state = 'unconfigured'; this.decodeQueueSize = 0; made.push(this); }
    configure() { this.state = 'configured'; }
    decode() {}
    flush() { return Promise.resolve(); }
    close() { this.state = 'closed'; }
  };
  return { made, restore() { ctx.VideoDecoder = saved; } };
}
const videoFrame = (t) => ({ timestamp: Math.round(t * 2e6), closed: false, close() { this.closed = true; } });

test('a stream without presentation times: a picture gets the same time whichever keyframe its decode started at', () => {
  const decs = fakeVideoDecoders();
  try {
    for (const fps of [30, 25, 24000 / 1001]) {
      const seen = [];
      const p = player({ vmode: 'webcodecs', fps, noSpill: true, pump: noop, addFrame(fr) { seen.push(fr.t); } });
      p.webCodecs().openVideo();
      /** The times of pictures `from`..`to` in a decode that starts at keyframe `key` (its DTS on the frame grid). */
      const decode = (key, from, to) => {
        seen.length = 0;
        p.webCodecs().restart();
        p.onBatch({ gen: 0, audio: [], video: [{ kind: 'packet', key: true, t: null, dts: key / fps }] });
        for (let n = key; n <= to; n++) decs.made.at(-1).cb.output(videoFrame(0));
        return seen.slice(from - key);
      };
      const played = decode(0, 290, 300);
      for (const key of [12, 90, 250, 290]) {
        assert.deepStrictEqual(decode(key, 290, 300), played, `${fps} fps: pictures 290-300 decoded from keyframe ${key} and from the start`);
      }
    }
  } finally { decs.restore(); }
});

test('epoch: restartLoop bumps the presentation gen for followers without restarting the idle worker or the loop cache', () => {
  const p = player({ eof: true, playing: true, shownT: 9.9, pauseT: 0, amode: 'none' });
  const cache = { video: [frame(0.1), frame(0)], audio: [{ t: 0, dur: 0.5, src: 'played' }], ready: false };
  p.loopCache = cache;
  const request = p.epochs?.().request;
  const gen = p.gen;
  for (let wrap = 1; wrap <= 2; wrap++) {
    p.queue = [];
    p.restartLoop(10.02, 10);
    assert.strictEqual(p.gen, gen + wrap, 'a new presentation generation each wrap (Compare followers resync on it)');
    assert.deepStrictEqual(p.worker.msgs, [], 'the worker idle at EOF is not asked to seek');
    assert.strictEqual(p.loopCache, cache, 'the loop cache survives the wrap');
    assert.deepStrictEqual(p.queue.map((f) => f.t), [0, 0.1], 'the cached pictures replay in order');
    assert.deepStrictEqual(p.audio.map((a) => [a.t, a.src]), [[0, null]], 'the cached sound replays from the start');
    if (request !== undefined) assert.strictEqual(p.epochs().request, request, 'the worker request epoch outlives the wrap');
  }
  p.onBatch({ gen, eof: false, video: [{ kind: 'yuv', t: 5, data: new Uint8Array(1) }], audio: [] });
  assert.strictEqual(p.queue.length, 2, 'a late batch from before the wrap is dropped');
});

test('epoch: a decoder replaced in place (WebCodecs recovery) keeps the gen and retires the old decoder\'s callbacks', () => {
  const decs = fakeVideoDecoders();
  try {
    const added = [];
    const p = player({ vmode: 'webcodecs', vconf: {}, noSpill: true, addFrame: (fr) => added.push(fr), gl: { norm16: null } });
    p.webCodecs().openVideo();
    const old = decs.made[0];
    p.decodeRun = { gen: p.gen, t: 1 };
    const gen = p.gen;
    old.cb.error(new Error('damaged packet'));
    assert.strictEqual(p.gen, gen, 'no new presentation generation');
    assert.strictEqual(p.vdec, decs.made[1]);
    assert.strictEqual(p.decodeRun, null, 'the adjacency chain restarts with the new decoder');
    const late = videoFrame(1);
    old.cb.output(late);
    assert.ok(late.closed, 'a late picture of the old decoder is closed');
    assert.deepStrictEqual(added, [], 'and not shown');
    old.cb.error(new Error('late'));
    assert.strictEqual(decs.made.length, 2, 'a late error of the old decoder makes no other');
    const fresh = videoFrame(1);
    decs.made[1].cb.output(fresh);
    assert.ok(!fresh.closed && added.length === 1, 'the new decoder\'s pictures are taken');
  } finally { decs.restore(); }
});

test('epoch: late replies to a superseded seek are dropped and their VideoFrames closed', async () => {
  const timers = fakeTimers();
  const decs = fakeVideoDecoders();
  try {
    const added = [];
    const fills = [];
    const p = player({
      vmode: 'webcodecs', vconf: {}, noSpill: true, addFrame: (fr) => added.push(fr), gl: { norm16: null, drawFrame: noop, drawYuv: noop },
      packetCache: { add: (g, it) => fills.push(it), close: noop, find: () => null }, remoteStream: false,
    });
    p.webCodecs().openVideo();
    const old = decs.made[0];
    const gen = p.gen;
    p.seekAbs(2);
    assert.strictEqual(p.gen, gen + 1);
    assert.strictEqual(old.state, 'closed', 'the superseded decoder is closed');
    const late = videoFrame(1);
    old.cb.output(late);
    assert.ok(late.closed && !added.length, 'its late picture is closed, not shown');
    p.worker.msgs.length = 0;
    const queued = p.queue.length;
    await p.onWorker({ type: 'batch', gen, eof: true, video: [{ kind: 'yuv', t: 1, data: new Uint8Array(1) }], audio: [] });
    assert.strictEqual(p.queue.length, queued, 'a late batch adds nothing');
    assert.strictEqual(p.eof, false, 'nor ends the file');
    assert.ok(p.requesting, 'nor answers the request in flight');
    await p.onWorker({ type: 'seeked', gen });
    assert.ok(p.requesting && !p.worker.msgs.length, 'a late seeked neither settles the seek nor asks for more');
    p.pipeline().beginReread();
    await p.onWorker({ type: 'videoReread', gen, rewound: true });
    assert.strictEqual(p.vReread, gen + 1, 'a late videoReread leaves the current re-read waiting');
    Object.assign(p, { remoteStream: true, seekTarget: null, shownT: 3 });
    for (let asked = 0; asked < 2; asked++) {
      p.remoteRoute().fill.reset();
      p.remoteRoute().fill.schedule();
      timers.run();
    }
    assert.deepStrictEqual(p.worker.msgs.filter((m) => m.type === 'fill').map((m) => m.id), [1, 2]);
    p.worker.msgs.length = 0;
    await p.onWorker({ type: 'fillBatch', id: 1, video: [{ t: 0.5 }], done: true });
    assert.ok(!fills.length && !p.worker.msgs.length, 'a late fill batch is not kept');
    await p.onWorker({ type: 'fillBatch', id: 2, video: [{ t: 1 }], done: false });
    assert.deepStrictEqual([fills.length, p.worker.msgs.map((m) => m.type)], [1, ['fillMore']], 'the current fill still runs');
    p.worker.msgs.length = 0;
    Object.assign(p, { nativeLossy: true, shownStale: false });
    for (let asked = 0; asked < 2; asked++) { p.route.notify('shown'); timers.run(); }
    assert.deepStrictEqual(p.worker.msgs.map((m) => [m.type, m.id]), [['sharp', 1], ['sharpStop', undefined], ['sharp', 2]]);
    p.worker.msgs.length = 0;
    await p.onWorker({ type: 'sharpFrame', id: 1, t: 3, data: new Uint8Array(4), done: false });
    assert.strictEqual(p.sharp.id, 2, 'a late sharp frame leaves the current request alone');
    assert.ok(!p.worker.msgs.length, 'and asks for nothing');
    await p.onWorker({ type: 'quickFrame', gen, t: 2, w: 4, h: 2, data: new Uint8Array(4) });
    assert.strictEqual(p.quickStats, undefined, 'a late quick picture is not even counted');
    withStubDecoder((decoders) => {
      p.seekTarget = 2;
      p.onWorker({ type: 'quickFrame', gen: p.gen, t: 2, w: 4, h: 2, data: new Uint8Array(4) });
      p.seekAbs(2);
      const quickVf = { ...videoFrame(1), timestamp: 2e6 };
      decoders.find((d) => d.chunks.length).output(quickVf);
      assert.ok(quickVf.closed && p.quickStats.dropped === 1 && p.quickStats.shown === 0, 'a quick picture decoded for an older gen is closed');
    });
  } finally { timers.restore(); decs.restore(); }
});

test('epoch: dispose mid-flight cancels pending fill and sharp timers, local seeks and worker waits', async () => {
  const timers = fakeTimers();
  const decs = fakeVideoDecoders();
  try {
    const batches = [];
    const p = player({
      remoteStream: true, nativeLossy: true, vmode: 'webcodecs', vconf: {}, shownT: 3, shownCount: 1, pendingStep: () => false,
      onBatch: (m) => batches.push(m),
      packetCache: { add: noop, close: noop, find: () => ({ frameT: 1, keyT: 1, prefix: [{ t: 1, key: true, data: new Uint8Array(2) }], continuation: [] }) },
    });
    p.remoteRoute().fill.schedule();
    p.remoteRoute().fill.schedule();
    assert.strictEqual(timers.pending.size, 1, 'a fill check already due is not pushed back');
    p.route.notify('shown');
    assert.strictEqual(timers.pending.size, 2, 'the sharp-frame wait');
    p.route.notify('shown');
    assert.strictEqual(timers.pending.size, 2, 'a new sharp wait replaces the old one');
    p.webCodecs().openVideo();
    p.seekAbs(1);
    assert.ok(p.epochs().marked('local'), 'a paused seek served from the page\'s packets');
    const wait = p.workerWaits().wait('audioSelected', 'selectAudio');
    P.dispose.call(p);
    assert.strictEqual(timers.pending.size, 0, 'no timer outlives dispose');
    await assert.rejects(wait, (e) => e && e.disposed === true, 'the worker wait is rejected');
    await tick0();
    assert.deepStrictEqual(batches, [], 'the queued local seek never feeds the disposed player');
    assert.deepStrictEqual(p.worker.msgs.filter((m) => m.type === 'fill' || m.type === 'sharp'), [], 'nothing asked after dispose');
  } finally { timers.restore(); decs.restore(); }
});

test('a seek drops the fill in flight without telling the host; Play and hiding stop it there', () => {
  const timers = fakeTimers();
  try {
    const stops = (end) => {
      const p = player({ remoteStream: true, vmode: 'webcodecs', shownT: 3, hidden: false,
        packetCache: { add: noop, close: noop, find: () => null } });
      p.remoteRoute().fill.schedule();
      timers.run();
      assert.strictEqual(p.worker.msgs.at(-1).type, 'fill');
      end(p);
      return p.worker.msgs.filter((m) => m.type === 'fillStop').length;
    };
    assert.strictEqual(stops((p) => p.seekAbs(1)), 0, 'the seek itself ends it on the host');
    assert.strictEqual(stops((p) => p.play()), 1);
    assert.strictEqual(stops((p) => p.setHidden(true)), 1);
  } finally { timers.restore(); }
});

test('the paused fill uses the packet cache the player has now, not the one it began with', () => {
  const timers = fakeTimers();
  try {
    const cache = (kept) => ({ add: (_, it) => kept.push(it.t), close: noop, find: () => null });
    const first = [];
    const second = [];
    const p = player({ remoteStream: true, vmode: 'webcodecs', shownT: 3, packetCache: cache(first) });
    p.remoteRoute().fill.schedule();
    timers.run();
    p.packetCache = cache(second);
    p.onWorker({ type: 'fillBatch', id: 1, video: [{ t: 1 }], done: false });
    assert.deepStrictEqual([first, second], [[], [1]]);
  } finally { timers.restore(); }
});

test('dispose makes no collaborator that was never used', () => {
  const p = player();
  const made = [];
  for (const name of ['workerWaits', 'subtitleCues', 'thumbFeed', 'pageRoute', 'nativeRoute', 'remoteRoute', 'webCodecs', 'stepHistory', 'frameCopier']) p[name] = () => { made.push(name); return {}; };
  p.dispose();
  assert.deepStrictEqual(made, []);
});

(async () => {
  // A pending promise alone doesn't keep Node alive. Require the suite to finish.
  process.exitCode = 1;
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e && e.stack || e}`); }
  }
  finish(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`);
  process.exitCode = failed ? 1 : 0;
})();
