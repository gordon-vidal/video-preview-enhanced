'use strict';
// node test/run.js unit --grep engine_host_protocol: the messages media/engine.js sends the VS Code extension host
// (docs/notes/engine-host-seam.md), pinned as JSON so the host seam cannot change the wire protocol to src/.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MEDIA = path.join(__dirname, '..', '..', 'media');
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
  ctx.VpeCodecUtils = require('../../media/codec-utils');
  ctx.VpeDecoderBoot = require('../../media/decoder-boot');
  vm.runInContext(`${fs.readFileSync(path.join(MEDIA, 'engine.js'), 'utf8')}\nglobalThis.createEngine = createEngine;`, ctx);
  return ctx;
}

/** One engine over a fake webview channel; the host the page gives it (media/player-unified.js defaultCreatePlayer). */
function setup(fields = {}) {
  const ctx = loadEngine();
  const posted = [];
  const channel = { postMessage: (m) => posted.push(json(m)) };
  const host = ctx.VpePlatform ? new ctx.VpePlatform.VsCodeEngineHost({ channel, page: PAGE }) : undefined;
  const env = { ...(host ? { host } : { vscode: channel }), log() {}, showMessage() {}, toast() {}, onReady() {},
    onMeta() {} };
  const engine = ctx.createEngine(env);
  const toWorker = [];
  const own = { meta: { size: 20 * MiB }, cfg: {}, mem: { blocks: 64 * MiB }, gen: 0, disposed: false,
    worker: { postMessage: (m) => toWorker.push(json(m)) }, ...fields };
  // Own data properties also shadow the prototype's getters (decodeRate, catchUpPolicy).
  const player = Object.create(engine.LibavPlayer.prototype);
  for (const [k, value] of Object.entries(own)) Object.defineProperty(player, k, { value, writable: true, configurable: true });
  return { player, posted, toWorker, host };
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
    const { player, posted, toWorker } = setup();
    player.onWorkerRead(10, 100, 0);
    assert.deepStrictEqual(posted, [
      { type: 'readBlock', page: PAGE, pos: 0, len: MiB },
      { type: 'readBlock', page: PAGE, pos: MiB, len: MiB },
    ]);
    player.onBlock(0, Uint8Array.from({ length: 16 }, (_, i) => i));
    await flush();
    assert.deepStrictEqual(toWorker, [{ type: 'block', pos: 10, data: [10, 11, 12, 13, 14, 15], rid: 0 }]);
    player.onWorkerRead(MiB + 1, 1, 1);
    player.onBlock(MiB, new Uint8Array(0), 'EIO');
    await flush();
    assert.deepStrictEqual(toWorker.at(-1), { type: 'block', pos: MiB + 1, data: [], rid: 1 });
    assert.deepStrictEqual(posted.slice(2), [{ type: 'readBlock', page: PAGE, pos: 2 * MiB, len: MiB }],
      'only the next block ahead: no second request for the one in flight');
  }

  { // Bytes over a remote link: 4 MiB blocks, four ahead.
    const { player, posted } = setup({ cfg: { remote: true } });
    player.onWorkerRead(0, 1, 0);
    assert.deepStrictEqual(posted, [0, 4, 8, 12, 16].map((m) => ({ type: 'readBlock', page: PAGE, pos: m * MiB, len: 4 * MiB })));
    player.dropBlockReader(0);
  }

  { // Capability report: the picture decodes in WebAssembly (the host may offer ffmpeg); never for native.
    const { player, posted } = setup({ info: { video: { codec: 'hevc', depth: 10 } }, ensureAudio() {}, pump() {} });
    player.onConfigured({ video: 'soft', audio: 'none' });
    assert.deepStrictEqual(posted, [{ type: 'softVideo', codec: 'hevc', depth: 10 }]);
    const native = setup({ info: { video: { codec: 'hevc' } }, cfg: { native: true }, ensureAudio() {}, pump() {} });
    native.player.onConfigured({ video: 'soft', audio: 'none' });
    assert.deepStrictEqual(native.posted, []);
  }

  { // Decoder fallback: WebCodecs sound lagged, the built-in decoder takes over.
    const { player, posted } = setup({ info: { audio: { codec: 'aac' } }, trackOp: () => Promise.resolve() });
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

  { // Host thumbnails (native, Live transcode): request, reply, sweep, cancel.
    const { player, posted } = setup();
    const ac = new AbortController();
    const key = player.hostThumb(1.25, 160, 90, ac.signal, 'key', { pass: true });
    assert.deepStrictEqual(posted, [{ type: 'thumb', page: PAGE, id: 1, t: 1.25, w: 160, h: 90, mode: 'key', pass: true }]);
    player.onHostThumb({ type: 'thumb', page: PAGE + 1, id: 1, rel: 9, data: [9] });
    player.onHostThumb({ type: 'thumb', page: PAGE, id: 1, rel: 1, w: 160, h: 90, fmt: 'jpeg', data: [1, 2], cpu: 3,
      next: { rel: 2, data: [3] }, more: [{ rel: 3, data: [4] }, { rel: 4 }], end: true, kn: null });
    assert.deepStrictEqual(json(await key), { rel: 1, w: 160, h: 90, fmt: 'jpeg', data: [1, 2], next: { rel: 2, data: [3] },
      kn: null, more: [{ rel: 3, data: [4] }], end: true, cpu: 3 });
    const sweep = player.hostThumb(-1, 80, 45, ac.signal, 'sweep', { to: 5, step: 1, gpu: true });
    assert.deepStrictEqual(posted.at(-1), { type: 'thumb', page: PAGE, id: 2, t: 0, w: 80, h: 45, mode: 'sweep', to: 5,
      step: 1, gpu: true });
    ac.abort();
    assert.strictEqual(await sweep, null);
    assert.deepStrictEqual(posted.at(-1), { type: 'thumb', page: PAGE, id: 2, t: 0, w: 80, h: 45, mode: 'sweep', to: 5,
      step: 1, gpu: true, cancel: true });
    const empty = player.hostThumb(2, 80, 45, new AbortController().signal);
    player.onHostThumb({ type: 'thumb', page: PAGE, id: 3 });
    assert.strictEqual(await empty, null, 'no picture');
    assert.strictEqual(posted.length, 4);
  }

  { // The page going away: open thumbnail asks answer null without a cancel message.
    const { player, posted, host } = setup();
    const open = player.hostThumb(1, 80, 45, new AbortController().signal);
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
    player.trackOp = () => Promise.resolve();
    await player.audioToSoft('slow');
    assert.deepStrictEqual(json(reports), [{ type: 'wcFailed', codec: 'audio-opus', reason: 'slow' }]);
    assert.strictEqual(await player.hostThumb(1, 80, 45, new AbortController().signal), null, 'no host thumbnails');
    const native = Object.assign(Object.create(engine.LibavPlayer.prototype), { meta: { native: true }, cfg: {}, disposed: false });
    await native.start();
    assert.deepStrictEqual(messages, [['The decoder failed to start.', 'There is no native decoder here.']]);
    assert.strictEqual(native.worker, undefined);
  }

  console.log('engine_host_protocol_test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
