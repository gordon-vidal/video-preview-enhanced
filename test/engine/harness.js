'use strict';
// media/engine.js (LibavPlayer, the player's WebAssembly path) in Node, without a browser: the real
// decoder worker and pool (worker_threads, media/libav-vpe), stub WebGL that keeps the luma plane of
// every uploaded frame as a 64x36 picture, and a silent AudioContext. Layer 2 of docs/TESTING.md.
//
//   const { open } = require('./harness');
//   const P = await open(file);               // ready, first frame shown
//   P.seekFrame(45); await P.expectFrame(45);  // the engine says 45 and the picture is ffmpeg's frame 45
//   P.close();
//
// Node uses WebAssembly by default. Suites can install a fake WebCodecs decoder at the browser boundary.
const { finish } = require('../lib/finish');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const frames = require('../lib/frames');
const AB = require('../../media/abloop');

const ROOT = path.resolve(__dirname, '..', '..');
const MEDIA = path.join(ROOT, 'media');
const { shutdownWorkers } = require('../tracks/driver'); // installs the Worker shim (worker_threads) and DecoderPool (media/pool.js)

let createFakeWebCodecs;
function installWebCodecs(options) {
  if (!createFakeWebCodecs) {
    const sourcefile = path.join(__dirname, 'fake-webcodecs.ts');
    const { code } = require('esbuild').transformSync(fs.readFileSync(sourcefile, 'utf8'), {
      sourcefile, loader: 'ts', format: 'cjs', target: 'es2022', sourcemap: 'inline',
    });
    const compiled = { exports: {} };
    vm.compileFunction(code, ['module', 'exports'], { filename: sourcefile })(compiled, compiled.exports);
    ({ createFakeWebCodecs } = compiled.exports);
  }
  const fake = createFakeWebCodecs(options);
  const keys = ['VideoDecoder', 'EncodedVideoChunk', 'VideoFrame'];
  const previous = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  for (const key of keys) Object.defineProperty(globalThis, key, { value: fake[key], configurable: true, writable: true });
  fake.restore = () => keys.forEach((key, i) => {
    if (previous[i]) Object.defineProperty(globalThis, key, previous[i]);
    else delete globalThis[key];
  });
  return fake;
}

// ---- browser stubs (once per process) --------------------------------------------------------
globalThis.self = globalThis;
const t0 = performance.now();
class SilentAudioContext {
  constructor() { this.state = 'running'; this.destination = {}; this.sampleRate = 48000; }
  get currentTime() { return (performance.now() - t0) / 1000; }
  createGain() { return { gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} }, connect() {}, disconnect() {} }; }
  createBuffer(ch, n, sr) {
    const planes = Array.from({ length: ch }, () => new Float32Array(n));
    return { numberOfChannels: ch, length: n, sampleRate: sr, duration: n / sr, copyToChannel: (p, c) => planes[c].set(p), getChannelData: (c) => planes[c] };
  }
  createBufferSource() { return { connect() {}, disconnect() {}, start() {}, stop() {}, playbackRate: { value: 1 }, set onended(f) { this.f = f; } }; }
  resume() { this.state = 'running'; return Promise.resolve(); }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
}
globalThis.AudioContext = SilentAudioContext;
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) });
const libdir = path.join(MEDIA, 'libav-vpe');
const lib = fs.readdirSync(libdir);
const pick = (re) => path.join(libdir, lib.find((f) => re.test(f)));
const realInit = { loader: pick(/^libav-[\d.]+-vpe\.js$/), toImport: pick(/^libav-[\d.]+-vpe\.wasm\.js$/), wasmurl: pick(/^libav-[\d.]+-vpe\.wasm\.wasm$/), variant: 'vpe' };
const withInit = (m) => (m && m.type === 'init' ? { ...m, ...realInit } : m);
const BaseWorker = globalThis.Worker;
globalThis.Worker = class extends BaseWorker { postMessage(m, tr) { super.postMessage(withInit(m), tr); } };
const BasePool = globalThis.DecoderPool;
globalThis.DecoderPool = class extends BasePool { postMessage(m, tr) { super.postMessage(withInit(m), tr); } };

// The page's scripts the engine uses, in the page's order (src/extension.js): HDR helpers, then the engine.
for (const f of ['membudget.js', 'hdr.js']) vm.runInThisContext(fs.readFileSync(path.join(MEDIA, f), 'utf8'), { filename: path.join(MEDIA, f) });
globalThis.VpePlatform = require('../../media/dist/platform-core');
globalThis.VpeGlRenderer = require('../../media/gl-renderer');
globalThis.VpePlayback = require('../../media/dist/playback-core');
globalThis.VpeCodecUtils = require('../../media/codec-utils');
globalThis.VpeDecoderBoot = require('../../media/decoder-boot');
globalThis.VpeEngine = require('../../media/dist/engine-core');
const src = fs.readFileSync(path.join(MEDIA, 'engine.js'), 'utf8');
vm.runInThisContext(`${src}\nglobalThis.createEngine = createEngine;`, { filename: path.join(MEDIA, 'engine.js') });

const GL = { TEXTURE0: 0x84c0, TEXTURE_2D: 0x0de1, RED: 0x1903, R8: 0x8229, UNSIGNED_BYTE: 0x1401, UNSIGNED_SHORT: 0x1403, UNPACK_ROW_LENGTH: 0x0cf2, RGBA: 0x1908 };

/** WebGL2 stand-in: everything succeeds; texture unit 0 uploads (the luma plane) become `onLuma(thumb, w, h)`. */
function fakeGl(onLuma) {
  let unit = 0;
  let row = 0;
  const fns = {
    getExtension: (n) => (/norm16/i.test(n) ? { R16_EXT: 0x822a } : null),
    activeTexture: (u) => { unit = u - GL.TEXTURE0; },
    pixelStorei: (k, v) => { if (k === GL.UNPACK_ROW_LENGTH) row = v; },
    texSubImage2D: (target, level, x, y, w, h, format, type, data, offset) => {
      if (unit !== 0 || !data || !data.length) return;
      const stride = row || w;
      const deep = type === GL.UNSIGNED_SHORT;
      const view = offset ? data.subarray(offset) : data;
      onLuma(frames.thumbOfPlane(view, w, h, stride, deep ? 10 : 0), w, h, deep);
    },
    // A WebCodecs texture upload has no luma plane to compare.
    texImage2D: (...a) => {
      const src = a[a.length - 1];
      if (src && typeof src === 'object' && 'timestamp' in src) onLuma(null, src.displayWidth, src.displayHeight, false);
    },
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: () => ({}),
    getAttribLocation: () => 0,
    isContextLost: () => false,
    getParameter: () => 16384,
  };
  return new Proxy({}, { get: (t, k) => (k in GL ? GL[k] : k in fns ? fns[k] : typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? 1 : () => 1) });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Opens `file` in a fresh LibavPlayer. Resolves when the first frame is on the (stub) canvas.
 * o: { ffmpeg, pool = true, loop = false, timeout = 30000, waitRate = true, log, virtualClock = false, onRead, videoSink }
 * virtualClock: after the open, performance.now(), the AudioContext clock and player.tick() follow P.clock only
 * (P.clock.advance(ms)), so playback runs on deterministic time instead of the wall clock (continuity_fuzz.js).
 * clock: another player's virtual clock, shared: whoever drives that player (a playback core) ticks this one too, and
 * open resolves as soon as the decoder exists, before its first picture (a replacement decoder still opening).
 */
async function open(file, o = {}) {
  file = path.resolve(file);
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  const logs = [];
  const messages = [];
  let queue = null;
  const P = { file, name: path.basename(file), logs, messages, hostMessages: [], shown: null, uploads: 0, ab: AB.create() };
  // The page's A–B range for the clock decoder (media/playback/tab-time.ts abRangeOf): the decoder wraps itself.
  P.range = () => { const { a, b } = P.ab; return b !== null && b > (a ?? 0) ? { start: a ?? 0, end: b } : null; };
  const gl = fakeGl((y, w, h, deep) => { P.shown = { y, w, h, deep }; P.uploads++; });
  const canvas = { getContext: () => gl, width: 0, height: 0, hidden: false, style: {}, getBoundingClientRect: () => ({ width: 640, height: 360 }) };
  if (o.pool === false) delete globalThis.DecoderPool; // eslint-disable-line no-param-reassign
  let ready = false;
  const host = new globalThis.VpePlatform.VsCodeEngineHost({ page: undefined, channel: {
      postMessage: (m) => {
        if (m.type !== 'readBlock') { P.hostMessages.push(m); o.onHostMessage?.(m); return; }
        // P.stallReads: reads go unanswered from then on (a stalled feed: no data and no end of file).
        if (!P.player || P.stallReads) return;
        setImmediate(() => {
          if (P.closed) return;
          const n = Math.max(0, Math.min(m.len, size - m.pos));
          o.onRead?.(m.pos, n);
          const buf = Buffer.alloc(n);
          if (n) fs.readSync(fd, buf, 0, n, m.pos);
          host.receive({ type: 'block', pos: m.pos, data: new Uint8Array(buf.buffer, buf.byteOffset, n) });
        });
      },
    } });
  P.host = host;
  const engine = globalThis.createEngine({
    host,
    canvas,
    log: (x) => { logs.push(String(x)); if (o.log) console.log(`    [${P.name}] ${x}`); },
    showMessage: (a, b) => { if (a) messages.push(`${a}${b ? ` (${b})` : ''}`); },
    toast: (x) => logs.push(`TOAST ${x}`),
    getState: () => ({}),
    setMuteUi: () => {},
    onReady: () => { ready = true; },
    onMeta: () => {},
    onTracks: () => {},
    onEnded: (p, info) => { queue?.noteStopped(); if (P.onEnded) P.onEnded(info); },
  });
  P.player = new engine.LibavPlayer({ size }, { workerUrl: 'decoder-worker.js', loader: 'libav.js', variant: 'vpe', whenSlow: 'every', mem: o.mem || globalThis.MemBudget.budgets(32) },
    o.videoSink ? { videoSink: o.videoSink } : undefined);
  P.player.setLoop && P.player.setLoop(!!o.loop);
  if ('loop' in P.player) P.player.loop = !!o.loop;
  const tick = setInterval(() => {
    try { P.player.tick(performance.now() / 1000, P.range()); } catch (e) { logs.push(`tick error: ${e && e.stack || e}`); }
    P.afterTick?.();
    P.onTick?.();
  }, 8);
  P.close = () => { if (P.closed) return; P.closed = true; clearInterval(tick); if (P.clock && !o.clock) P.clock.release(); try { P.player.dispose(); } catch { /* gone */ } host.dispose(); fs.closeSync(fd); };

  const fail = () => {
    const m = messages.find((x) => /could not|failed|damaged|incomplete|cannot|unsupported/i.test(x));
    const e = logs.find((x) => /tick error|engine start failed|worker error/.test(x));
    return m || e || null;
  };
  /** Polls cond() every few ms (virtual: `stepMs` apart); throws at once on a page error, else after timeout. */
  P.until = async (cond, what, timeout = 20000, stepMs = 16) => {
    const start = Date.now();
    for (;;) {
      const v = cond();
      if (v) return v;
      const f = fail();
      if (f) throw new Error(`${P.name}: ${what}: the player failed: ${f}`);
      if (Date.now() - start > timeout) return null;
      if (P.clock) await P.clock.advance(stepMs, stepMs); else await sleep(10); // virtual time: waiting = ticking
    }
  };
  const p = P.player;
  const timeout = o.timeout || 30000;
  o.onCreate?.(p);
  if (o.clock) {
    clearInterval(tick);
    P.clock = o.clock;
  } else try {
    if (!(await P.until(() => ready, 'open', timeout))) {
      throw new Error(`${P.name}: not ready in ${timeout / 1000} s`);
    }
    // An injected sink gets the pictures instead of the (stub) canvas.
    if (!(await P.until(() => p.shownT !== null && (P.shown || o.videoSink), 'first frame', timeout))) {
      throw new Error(`${P.name}: no first frame`);
    }
    // Files whose container states no rate get it from the first 24-40 timestamps (engine.js trackTs).
    // Wait for the stable rate before frame-index checks unless the test specifically needs a cold open.
    if (o.waitRate !== false) {
      await P.until(() => p.eof || (p.fps > 0 && (!p.tsSeen || p.tsSeen.length >= 40)), 'the frame rate', timeout);
    }
  } catch (err) {
    P.close();
    throw err;
  }
  // Live: the engine refines the rate and frame count from the timestamps it sees after the first frame.
  Object.defineProperty(P, 'fps', { get: () => p.fps || 30 });
  Object.defineProperty(P, 'n', { get: () => p.n });
  Object.defineProperty(P, 'duration', { get: () => p.meta.duration });
  Object.defineProperty(P, 'vmode', { get: () => p.vmode });

  if (o.virtualClock && !o.clock) P.clock = virtualClock(P, tick, logs, o.realMs);

  const seekPending = () => p.seekTarget != null;
  let lastFrame = p.currentFrame();

  // The page's positions and controls (media/playback/tile-playback.ts): every move through the queue and the port.
  const VP = globalThis.VpePlayback;
  let gen = 0;
  queue = new VP.OperationQueue({ nextGen: () => ++gen });
  const send = (want) => { if (want) p.setWant(want); };
  let page = { hidden: false };
  const controls = (playing) => ({
    playing, rate: page.rate ?? (p.rate || 1), loop: !!p.loopEnabled, follow: null, hidden: page.hidden,
  });
  /** Play or pause as asked, until the decoder has it: Play held behind a step is not yet the decoder's. */
  let asked = null;
  const playingNow = () => asked ?? p.isPlaying();
  const ask = (pos, playing = playingNow()) => {
    asked = playing;
    send(queue.enqueue({ pos, ...controls(playing) }, performance.now(), seekPending()));
  };
  const held = () => queue.hasPendingPos;

  // The page's decoderFrame/restartAt (media/page/WorkspaceBridge.ts).
  P.afterTick = () => {
    if (!seekPending() && !held()) {
      const frame = p.currentFrame();
      if (frame !== lastFrame) {
        if (p.isPlaying() && frame < lastFrame) P.onWrap?.();
        lastFrame = frame;
      }
    }
    send(queue.poll(p.portHave(), performance.now()).dispatch);
    if (!held() && queue.controlsAcked) asked = null;
  };

  P.frame = () => p.currentFrame();
  P.time = () => p.currentTime();
  // A seek by time has no position op: it supersedes the queue's, as a page seek supersedes a step.
  P.seek = (t) => {
    queue.cancel();
    send({ ...controls(playingNow()), gen: ++gen, pos: null });
    p.seekTime(t);
  };
  P.seekFrame = (k) => ask({ kind: 'seek', frame: k, now: true });
  /** As the page steps (media/session/TransportCoordinator.ts step): paused, from the slot still asked for. */
  P.step = (steps) => {
    const d = Math.trunc(steps);
    const frame = Math.max(0, Math.min(P.n - 1, (queue.maskedTarget() ?? p.currentFrame()) + d));
    ask(d ? { kind: 'step', delta: d, frame } : null, false);
  };
  P.home = () => P.seekFrame(0);
  P.end = () => { P.pause(); P.seekFrame(p.n - 1); };
  P.play = () => ask(null, true);
  P.pause = () => ask(null, false);
  P.playing = () => p.isPlaying();
  /** A control the page changes alone (Play, speed, hide and show): only a want through the queue and the port. */
  P.control = ({ playing, ...change }) => {
    page = { ...page, ...change };
    ask(null, playing ?? playingNow());
  };
  P.held = held;
  P.landed = () => queue.landedFrame;
  // player.js: the mute button and the speed menu call setVolume(volume, muted) and setRate(rate).
  P.setMuted = (m) => p.setVolume(p.volume === undefined ? 1 : p.volume, !!m);
  P.setRate = (r) => p.setRate(r);
  /**
   * The decoder worker throws on every 'more' (read and decode) for which `when(m)` is true: it answers as the real
   * worker does then (decoder-worker.js: { type: 'error', where: 'more' }) instead of decoding. A fault at the
   * worker boundary that no small file reproduces on demand (a decoder that fails at one spot every time).
   */
  P.failMore = (when) => {
    const w = p.worker;
    const real = w.postMessage.bind(w);
    w.postMessage = (m, tr) => {
      if (!m || m.type !== 'more' || !when(m)) { real(m, tr); return; }
      setImmediate(() => { if (!P.closed && w.onmessage) w.onmessage({ data: { type: 'error', where: 'more', message: 'injected: the decoder failed here' } }); });
    };
  };

  /**
   * Holds the decoder worker's `type` replies until release() hands them on in order: a reply that is slow on a busy
   * machine (the software decoder's 'configured' after WebCodecs failed) arrives exactly when the test says.
   */
  P.holdReplies = (type) => {
    const w = p.worker;
    const deliver = w.onmessage;
    const held = [];
    w.onmessage = (e) => { if (e?.data?.type === type) held.push(e); else deliver.call(w, e); };
    return {
      held,
      release() {
        w.onmessage = deliver;
        for (const e of held.splice(0)) if (!P.closed) deliver.call(w, e);
      },
    };
  };

  /**
   * The worker's next `type` reply becomes the error it posts when its `where` handler throws after doing its work
   * (decoder-worker.js: { type: 'error', where }): the worker's state is the real one, only the answer is lost.
   */
  P.failReply = (type, where) => {
    const w = p.worker;
    const deliver = w.onmessage;
    w.onmessage = (e) => {
      if (e?.data?.type !== type) { deliver.call(w, e); return; }
      w.onmessage = deliver;
      deliver.call(w, { data: { type: 'error', where, message: `injected: ${where} failed` } });
    };
  };

  /** ffmpeg's pictures of this file and their slots (frame numbers at the file's rate). */
  P.refs = async () => {
    if (!P.refList) P.refList = await frames.refFrames(file, o.ffmpeg, { raw: true }); // the luma plane before the GPU turns it
    if (!P.refList) throw new Error(`${P.name}: no reference frames (ffmpeg missing?)`);
    return P.refList;
  };
  P.slots = async () => frames.refSlots(await P.refs(), P.fps);

  /** Waits until the engine says frame k and the picture is ffmpeg's frame k (settled: no seek pending). */
  P.expectFrame = async (k, what, timeout = 20000) => {
    const refs = await P.refs();
    let last = '';
    const got = await P.until(() => {
      if (seekPending() || held()) return null;
      if (!P.shown) return null;
      const m = frames.match(P.shown.y, refs, k, P.fps);
      last = `engine says ${p.currentFrame()}, picture matches ${m.slot} (ncc ${m.score.toFixed(4)})`;
      return p.currentFrame() === k && m.slot === k ? m : null;
    }, what, timeout);
    if (!got) throw new Error(`${P.name}: ${what}: expected frame ${k}; ${last}`);
    return got;
  };
  /** As expectFrame, but also waits `ms` first and requires the frame to stay (nothing pending moved it). */
  P.expectStays = async (k, what, ms = 300) => { await sleep(ms); return P.expectFrame(k, what); };
  return P;
}

/**
 * Virtual time for one player: replaces performance.now (which the engine and SilentAudioContext read) with a
 * clock that only P.clock.advance() moves, and takes over from the wall-clock tick interval. Starts where the
 * real clock is, so values taken during the open stay valid. close() puts the real clock back.
 */
function virtualClock(P, wallTick, logs, realMs = 2) {
  const realNow = performance.now.bind(performance);
  let now = realNow();
  clearInterval(wallTick);
  performance.now = () => now;
  const clock = {
    now: () => now,
    /** Moves virtual time by `ms` in `stepMs` steps; each step ticks the player, then lets worker messages in. */
    async advance(ms, stepMs = 16) {
      const end = now + ms;
      while (now < end && !P.closed) {
        now = Math.min(end, now + stepMs);
        // P.drive(now): a page's playback core ticks the player instead (media/playback/player.ts tick).
        try {
          if (P.drive) P.drive(now);
          else P.player.tick(now / 1000, P.range());
        } catch (e) { logs.push(`tick error: ${e && e.stack || e}`); }
        if (!P.drive) P.afterTick?.();
        if (P.onTick) P.onTick();
        await new Promise((r) => setImmediate(r));
        if (realMs) await sleep(realMs); // the decoder runs in real time: give it a slice per virtual step
      }
    },
    release() { delete performance.now; },
  };
  return clock;
}

/**
 * A tiny check recorder: `run(name, fn, known?)` catches throws; `done()` prints and exits.
 * `known` is a { reason, matches(error) } quarantine for a specific failure.
 */
function checks(title) {
  let failed = 0; let passed = 0; let known = 0;
  console.log(title);
  const run = async (name, fn, issue) => {
    const t1 = Date.now();
    try {
      await fn(); passed++;
      console.log(`ok   ${name} (${((Date.now() - t1) / 1000).toFixed(1)} s)${issue ? ` -- passes now: remove the known issue "${issue.reason}"` : ''}`);
    } catch (e) {
      if (issue?.matches(e)) { known++; console.log(`KNOWN ${name}: ${issue.reason}: ${e && e.message || e}`); } else { failed++; console.log(`FAIL ${name}: ${e && e.message || e}`); }
    }
  };
  const done = async () => {
    await shutdownWorkers(); // join the decoder threads first: exiting under a worker still tearing down has hung
    finish(`${passed} passed, ${failed} failed${known ? `, ${known} known issues` : ''}`);
    process.exit(failed ? 1 : 0);
  };
  return { run, done };
}

module.exports = { open, checks, sleep, installWebCodecs, ROOT };
