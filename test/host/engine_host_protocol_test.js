'use strict';
// node test/run.js unit --grep engine_host_protocol: the messages media/engine.js sends the VS Code extension host
// (docs/adr/0008-engine-host-and-byte-source.md), pinned as JSON so the host seam cannot change the wire protocol to src/.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MEDIA = path.join(__dirname, '..', '..', 'media');
const { deliverToDecoder } = require('../../media/dist/page-entry');
const MiB = 1 << 20;
const PAGE = 7;
const flush = () => new Promise((r) => setImmediate(r));
const json = (v) => JSON.parse(JSON.stringify(v, (k, x) => (ArrayBuffer.isView(x) ? Array.from(x) : x)));

function loadEngine() {
  const ctx = { performance, setTimeout, clearTimeout, console, AbortController };
  ctx.self = ctx;
  vm.createContext(ctx);
  for (const f of ['dist/platform-core.js']) {
    const file = path.join(MEDIA, f);
    if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  }
  ctx.VpeGlRenderer = require('../../media/gl-renderer');
  ctx.VpePlayback = require('../../media/dist/playback-core');
  ctx.VpeCodecUtils = require('../../media/dist/playback-core').codecUtils;
  ctx.VpeDecoderBoot = require('../../media/decoder-boot');
  ctx.VpeEngine = require('../../media/dist/engine-core');
  vm.runInContext(`${fs.readFileSync(path.join(MEDIA, 'engine.js'), 'utf8')}\nglobalThis.createEngine = createEngine;`, ctx);
  return ctx;
}

/** One engine over a fake webview channel; the host the page gives it (media/page/DecoderFactory.ts). */
function setup(fields = {}) {
  const ctx = loadEngine();
  const posted = [];
  const channel = { postMessage: (m) => posted.push(json(m)) };
  const host = ctx.VpePlatform ? new ctx.VpePlatform.VsCodeEngineHost({ channel, page: PAGE }) : undefined;
  const metas = [];
  const env = { ...(host ? { host } : { vscode: channel }), log() {}, showMessage() {}, toast() {}, onReady() {},
    onMeta: (p) => metas.push(p), wake() {} };
  const engine = ctx.createEngine(env);
  const toWorker = [];
  const own = { meta: { size: 20 * MiB }, cfg: {}, mem: { blocks: 64 * MiB }, gen: 0, disposed: false,
    worker: { postMessage: (m) => toWorker.push(json(m)) }, engineHost: host, ...fields };
  // Own data properties also shadow the prototype's getters (decodeRate, catchUpPolicy).
  const player = Object.create(engine.LibavPlayer.prototype);
  for (const [k, value] of Object.entries(own)) Object.defineProperty(player, k, { value, writable: true, configurable: true });
  return { ctx, player, posted, toWorker, host, metas };
}

/** The request the engine hands its preview service (media/thumbs.js), for a native clip whose first picture is at 10 s. */
function thumbRequest({ ctx, player }) {
  let request;
  ctx.ThumbService = class { constructor(o) { request = o.request; } hover() {} };
  Object.assign(player, { info: { video: { width: 320, height: 180 } }, vmode: 'soft', startT: 10, fps: 30,
    meta: { duration: 60, size: 1 }, cfg: { native: true } });
  assert.strictEqual(player.thumbnail(0, () => {}), true);
  return request;
}

(async () => {
  { // The host belongs to whoever made it: after its dispose nothing reaches the channel and no bytes open.
    const { posted, host } = setup();
    host.dispose();
    host.report({ type: 'playing' });
    host.native.post({ type: 'playback', playing: true });
    assert.strictEqual(await host.native.thumbnail({ t: 0, w: 8, h: 8, mode: 'key' }, new AbortController().signal), null);
    assert.throws(() => host.openBytes(10));
    assert.deepStrictEqual(posted, []);
  }

  { // Bytes: one-block read-ahead, 1 MiB blocks; the reply goes to the reader that asked.
    const { player, posted, toWorker, host } = setup();
    player.onWorkerRead(10, 100, 0);
    assert.deepStrictEqual(posted, [
      { type: 'readBlock', page: PAGE, pos: 0, len: MiB },
      { type: 'readBlock', page: PAGE, pos: MiB, len: MiB },
    ]);
    host.receive({ type: 'block', pos: 0, data: Uint8Array.from({ length: 16 }, (_, i) => i) });
    await flush();
    assert.deepStrictEqual(toWorker, [{ type: 'block', pos: 10, data: [10, 11, 12, 13, 14, 15], rid: 0 }]);
    player.onWorkerRead(MiB + 1, 1, 1);
    host.receive({ type: 'block', pos: MiB, data: new Uint8Array(0), error: 'EIO' });
    await flush();
    assert.deepStrictEqual(toWorker.at(-1), { type: 'block', pos: MiB + 1, data: [], rid: 1 });
    assert.deepStrictEqual(posted.slice(2), [{ type: 'readBlock', page: PAGE, pos: 2 * MiB, len: MiB }],
      'only the next block ahead: no second request for the one in flight');
  }

  { // Bytes over a remote link: 256 KiB blocks, three ahead (a block holds every other message on the link).
    const { player, posted } = setup({ cfg: { remote: true } });
    player.onWorkerRead(0, 1, 0);
    assert.deepStrictEqual(posted, [0, 1, 2, 3].map((k) => ({ type: 'readBlock', page: PAGE, pos: k * MiB / 4, len: MiB / 4 })));
    player.dropBlockReader(0);
  }

  { // Decoder fallback: WebCodecs sound lagged, the built-in decoder takes over.
    const { player, posted } = setup({ info: { audio: { codec: 'aac' } }, workerWaits: () => ({ run: () => Promise.resolve() }) });
    await player.audioToSoft('AudioDecoder fell behind');
    assert.deepStrictEqual(posted, [{ type: 'wcFailed', codec: 'audio-aac', reason: 'AudioDecoder fell behind' }]);
  }

  { // Telemetry: one decode speed sample after the warm-up and a full window.
    const { player, posted } = setup({
      info: { video: { codec: 'h264', width: 1920, height: 1080 } }, vmode: 'soft', playing: true, rate: 1, hidden: false,
      seekTarget: null, eof: false, startT: 0, skipping: false, fps: 30, rateSpan: () => null, catchUpPolicy: { state: { nonRef: false } },
    });
    for (let t = 1000; t <= 7000; t += 100) player.sampleSpeed(t);
    assert.deepStrictEqual(posted, [{
      type: 'decodeSpeed', codec: 'h264', depth: 8, width: 1920, height: 1080, fps: 30, vmode: 'soft', playing: true,
      rate: 1, hidden: false, sinceEventMs: 4500, realtime: true, ratio: 1,
    }]);
  }

  { // Native ffmpeg: the worker's messages go to the host in an 'nd' envelope; frame buffers stay on the page.
    const { player, posted } = setup({ meta: { native: true, size: 0 }, keepBuffers() {} });
    await player.start();
    player.worker.postMessage({ type: 'seek', gen: 2, t: 1.5 });
    player.worker.postMessage({ type: 'skipNonRef', on: true });
    player.worker.postMessage({ type: 'recycle', bufs: [] });
    assert.deepStrictEqual(posted, [
      { type: 'nd', m: { type: 'open' } },
      { type: 'nd', m: { type: 'seek', gen: 2, t: 1.5 } },
      { type: 'nd', m: { type: 'skipNonRef', on: true } },
    ]);
  }

  { // Native decoder replies (native ffmpeg, Live transcode): each one routed by the page reaches the engine.
    const calls = [];
    const { player, posted, metas } = setup({
      meta: { native: true, size: 0, duration: 10 }, keepBuffers() {}, startT: null, pauseT: 2, playing: false,
      seekTarget: null, info: { video: { codec: 'h264', pixFmt: 'yuv420p', width: 1280, height: 720,
        sourceWidth: 1920, sourceHeight: 1080 } },
      addFrame: (f) => calls.push(['frame', json({ t: f.t, srcT: f.srcT, w: f.yuv.width, h: f.yuv.height, n: f.bytes })]),
      addAudio: (t, rate, [l, r]) => calls.push(['audio', t, rate, Array.from(l), Array.from(r)]),
      seekAbs: (t, keep, recover) => calls.push(['seek', t, keep, recover]),
    });
    await player.start();
    const page = (m) => deliverToDecoder(player, m);
    // nd: the decoder's worker-like messages (src/native.js, src/ts/decode/stream) go to onWorker.
    page({ type: 'nd', clipId: 'A', m: { type: 'transcodeInfo', transcode: { lossy: true } } });
    assert.deepStrictEqual(json(player.info.transcode), { lossy: true });
    assert.strictEqual(player.nativeLossy, true);
    assert.strictEqual(metas.length, 1);
    // nd size: the new frame size and label reach the info overlay at once (onMeta); a size without numbers changes nothing.
    page({ type: 'nd', m: { type: 'size', width: 640, height: 360 } });
    assert.deepStrictEqual([player.info.video.width, player.info.video.height], [640, 360]);
    assert.match(player.meta.label, /shown at 640×360/);
    assert.strictEqual(metas.length, 2);
    page({ type: 'nd', m: { type: 'size' } });
    assert.deepStrictEqual([player.info.video.width, player.info.video.height], [640, 360]);
    assert.doesNotMatch(player.meta.label, /undefined/);
    // ndv: one raw frame of this generation; an older generation's is dropped.
    page({ type: 'ndv', gen: 0, t: 1.5, src: 1.48, w: 4, h: 2, ys: 8, data: new Uint8Array(12) });
    page({ type: 'ndv', gen: 9, t: 1.6, w: 4, h: 2, ys: 8, data: new Uint8Array(12) });
    // nda: interleaved stereo f32 split into two channels.
    page({ type: 'nda', gen: 0, t: 1.5, rate: 44100, n: 2, data: new Uint8Array(new Float32Array([1, -1, 0.5, -0.5]).buffer) });
    page({ type: 'nda', gen: 9, t: 1.6, rate: 44100, n: 1, data: new Uint8Array(8) });
    // resize: the host sized the frames anew; seek again to the shown moment.
    page({ type: 'resize', clipId: 'A', key: 'A', tiles: ['A'] });
    assert.deepStrictEqual(calls, [
      ['frame', { t: 1.5, srcT: 1.48, w: 4, h: 2, n: 12 }],
      ['audio', 1.5, 44100, [1, 0.5], [-1, -0.5]],
      ['seek', 2, false, false],
    ]);
    assert.deepStrictEqual(posted, [{ type: 'nd', m: { type: 'open' } }], 'replies send nothing to the host');
  }

  { // The host parses each native reply: typed, and malformed ones dropped instead of thrown in the engine.
    const { host } = setup();
    const replies = [];
    const off = host.native.onReply((r) => replies.push(json(r)));
    const data = new Uint8Array(12);
    host.receive({ type: 'nd', clipId: 'A', m: { type: 'seeked', gen: 3, t: 1 } });
    host.receive({ type: 'nd' });
    host.receive({ type: 'nd', m: 'seeked' });
    host.receive({ type: 'ndv', gen: 3, t: 1, w: 4, h: 2, ys: 8, data, extra: 1 });
    host.receive({ type: 'ndv', gen: 3, t: 1, w: 4, h: 2, ys: 8 });
    host.receive({ type: 'nda', gen: 3, t: 1, n: 1, data: new Uint8Array(8) });
    host.receive({ type: 'nda', gen: '3', t: 1, n: 1, data: new Uint8Array(8) });
    host.receive({ type: 'resize', tiles: [0] });
    host.receive({ type: 'exactFrame' });
    assert.deepStrictEqual(replies, [
      { type: 'message', message: { type: 'seeked', gen: 3, t: 1 } },
      { type: 'video', frame: { gen: 3, t: 1, w: 4, h: 2, ys: 8, data: Array.from(data) } },
      { type: 'audio', audio: { gen: 3, t: 1, n: 1, data: [0, 0, 0, 0, 0, 0, 0, 0] } },
      { type: 'resize' },
    ]);
    off();
    host.receive({ type: 'resize' });
    assert.strictEqual(replies.length, 4, 'a listener that left hears nothing');
  }

  { // A malformed reply leaves a trace, once per message type, so a changed sender cannot freeze the picture silently.
    const logs = [];
    const host = new (loadEngine().VpePlatform.VsCodeEngineHost)({ channel: { postMessage() {} }, page: PAGE,
      log: (line) => logs.push(line) });
    host.receive({ type: 'ndv', gen: 3 });
    host.receive({ type: 'ndv', gen: 4 });
    host.receive({ type: 'nda', gen: '3' });
    assert.deepStrictEqual(logs, ["native reply dropped: malformed 'ndv'", "native reply dropped: malformed 'nda'"]);
  }

  { // The host gone (the page disposes it with the decoder): replies reach nothing.
    const calls = [];
    const { player, host } = setup({ meta: { native: true, size: 0 }, keepBuffers() {},
      seekAbs: () => calls.push('seek'), onNativeVideo: () => calls.push('frame') });
    await player.start();
    host.dispose();
    host.receive({ type: 'resize' });
    host.receive({ type: 'ndv', gen: 0, t: 1, w: 4, h: 2, ys: 8, data: new Uint8Array(12) });
    assert.deepStrictEqual(calls, []);
  }

  { // A clip that needs native ffmpeg on a host without it: the failed start leaves nothing that throws later.
    const ctx = loadEngine();
    const messages = [];
    const host = new ctx.VpePlatform.BlobEngineHost(new Blob([new Uint8Array(4)]));
    const gl = new Proxy({}, { get: (t, k) => (typeof k === 'string' && /^[A-Z0-9_]+$/.test(k) ? 1 : () => ({})) });
    const canvas = { getContext: () => gl, style: {}, getBoundingClientRect: () => ({ width: 640, height: 360 }) };
    const engine = ctx.createEngine({ host, canvas, log() {}, showMessage: (m) => messages.push(m), toast() {},
      onReady() {}, onMeta() {}, wake() {} });
    const native = new engine.LibavPlayer({ native: true, size: 4, duration: 10 }, {});
    await native.started;
    assert.deepStrictEqual(messages, ['The decoder failed to start.']);
    native.seekAbs(3, false);
    native.refreshNativeFrame(false);
    native.postView({ w: 640, h: 360 });
    native.setNonRef(true);
    native.setFast(true);
    native.dispose();
  }

  { // Host thumbnails (native, Live transcode): request, reply, sweep, cancel.
    const made = setup();
    const { posted, host } = made;
    const request = thumbRequest(made);
    const ac = new AbortController();
    const key = request(11.25, 160, 90, ac.signal, 'key', { pass: true });
    assert.deepStrictEqual(posted, [{ type: 'thumb', page: PAGE, id: 1, t: 1.25, w: 160, h: 90, mode: 'key', pass: true }]);
    host.receive({ type: 'thumb', page: PAGE + 1, id: 1, rel: 9, data: [9] });
    host.receive({ type: 'thumb', page: PAGE, id: 1, rel: 1, w: 160, h: 90, fmt: 'jpeg', data: [1, 2], cpu: 3,
      next: { rel: 2, data: [3] }, more: [{ rel: 3, data: [4] }, { rel: 4 }], end: true, kn: null });
    assert.deepStrictEqual(json(await key), { rel: 1, w: 160, h: 90, fmt: 'jpeg', data: [1, 2], next: { kt: 12, data: [3] },
      kn: null, more: [{ kt: 13, data: [4] }], end: true, cpu: 3, kt: 11, covered: true }, 'its times are the clip\'s own');
    const sweep = request(9, 80, 45, ac.signal, 'sweep', { to: 15, step: 1, gpu: true });
    assert.deepStrictEqual(posted.at(-1), { type: 'thumb', page: PAGE, id: 2, t: 0, w: 80, h: 45, mode: 'sweep', to: 5,
      step: 1, gpu: true });
    ac.abort();
    assert.strictEqual(await sweep, null);
    assert.deepStrictEqual(posted.at(-1), { type: 'thumb', page: PAGE, id: 2, t: 0, w: 80, h: 45, mode: 'sweep', to: 5,
      step: 1, gpu: true, cancel: true });
    const empty = request(12, 80, 45, new AbortController().signal, 'key');
    host.receive({ type: 'thumb', page: PAGE, id: 3 });
    assert.strictEqual(await empty, null, 'no picture');
    assert.strictEqual(posted.length, 4);
  }

  { // The page going away: open thumbnail asks answer null without a cancel message.
    const made = setup();
    const { posted, host } = made;
    const open = thumbRequest(made)(11, 80, 45, new AbortController().signal, 'key');
    host.dispose();
    assert.strictEqual(await open, null);
    assert.strictEqual(posted.length, 1);
  }

  { // A web page: bytes from a Blob, reports to a callback, no native decoder.
    const ctx = loadEngine();
    const reports = [];
    const messages = [];
    const bytes = Uint8Array.from({ length: 64 }, (_, i) => i);
    const host = new ctx.VpePlatform.BlobEngineHost(new Blob([bytes]), (r) => reports.push(r));
    const engine = ctx.createEngine({ host, log() {}, showMessage: (m, hint) => messages.push([m, hint]), toast() {},
      onReady() {}, onMeta() {} });
    const toWorker = [];
    const player = Object.assign(Object.create(engine.LibavPlayer.prototype), {
      meta: { size: 64 }, cfg: {}, mem: { blocks: MiB }, gen: 0, disposed: false,
      worker: { postMessage: (m) => toWorker.push(json(m)) },
    });
    player.onWorkerRead(60, 4, 0);
    for (let i = 0; i < 20 && !toWorker.length; i++) await flush();
    assert.deepStrictEqual(toWorker, [{ type: 'block', pos: 60, data: [60, 61, 62, 63], rid: 0 }]);
    player.info = { audio: { codec: 'opus' } };
    player.workerWaits = () => ({ run: () => Promise.resolve() });
    await player.audioToSoft('slow');
    assert.deepStrictEqual(json(reports), [{ type: 'wcFailed', codec: 'audio-opus', reason: 'slow' }]);
    assert.strictEqual(await thumbRequest({ ctx, player })(11, 80, 45, new AbortController().signal, 'key'), null, 'no host thumbnails');
    const native = Object.assign(Object.create(engine.LibavPlayer.prototype), { meta: { native: true }, cfg: {}, disposed: false });
    await native.start();
    assert.deepStrictEqual(messages, [['The decoder failed to start.', 'There is no native decoder here.']]);
  }

  { // A throwing native decoder release leaves the byte sources released; the first error is rethrown.
    const { VsCodeEngineHost } = require('../../media/dist/platform-core');
    const host = new VsCodeEngineHost({ channel: { postMessage() {} }, page: PAGE });
    const sources = [host.openBytes(10), host.openBytes(20)];
    host.native.dispose = () => { throw new Error('native release failed'); };
    assert.throws(() => host.dispose(), /native release failed/);
    assert.deepStrictEqual(sources.map((x) => x.closed), [true, true], 'every byte source is closed');
  }

  finish('engine_host_protocol_test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
