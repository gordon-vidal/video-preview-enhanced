'use strict';
// media/engine/video-sink.ts: every picture put on screen becomes one numbered PresentationReceipt, fanned out to
// any number of listeners (scopes, inspector, compare metrics, frame-locked annotations) that cannot break each other.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createDom } = require('../host/fake-dom');
const { runTeardownContract } = require('../lib/teardown');
const { NullVideoSink, PresentedEmitter, RendererVideoSink } = require('../../media/dist/engine-core');

const meta = (pts, o = {}) => ({ pts, srcPts: null, sourceTime: pts, frame: Math.round(pts * 30), width: 64, height: 36, sourceWidth: 64, sourceHeight: 36, rotation: 0, quality: 'full', ...o });
const frame = (t) => ({ timestamp: t * 1e6, format: 'I420', codedWidth: 64, codedHeight: 36, displayWidth: 64, displayHeight: 36, closed: false, clone() { return frame(t); }, close() { this.closed = true; } });
const yuv = () => ({ width: 64, height: 36, data: new Uint8Array(64 * 36 * 1.5) });

let n = 0;
async function test(name, fn) { await fn(); n++; console.log(`ok - ${name}`); }

(async () => {
  await test('revisions rise by one across VideoFrames, planes and a quick picture its sharp one replaces', () => {
    const sink = new NullVideoSink();
    const seen = [];
    sink.onPresented((r) => seen.push(r));
    const a = sink.presentVideoFrame(frame(0), meta(0));
    const b = sink.presentYuv(yuv(), meta(1 / 30));
    const quick = sink.presentVideoFrame(frame(2 / 30), meta(2 / 30, { quality: 'quick', width: 1920, height: 1080 }));
    const sharp = sink.presentVideoFrame(frame(2 / 30), meta(2 / 30, { quality: 'sharp', width: 1920, height: 1080, srcPts: 2.5 }));
    assert.deepEqual([a, b, quick, sharp].map((r) => r.revision), [1, 2, 3, 4]);
    assert.deepEqual(seen, [a, b, quick, sharp], 'listeners get the receipts present() returns');
    assert.ok(a.sink > 0 && [b, quick, sharp].every((r) => r.sink === a.sink), 'one sink lifetime on every receipt');
    assert.deepEqual({ ...sharp }, { pts: 2 / 30, srcPts: 2.5, sourceTime: 2 / 30, frame: 2, width: 1920, height: 1080, sourceWidth: 64, sourceHeight: 36, rotation: 0, quality: 'sharp', replaces: null, sink: a.sink, revision: 4 });
    assert.strictEqual(sink.committed(), sharp, 'the committed picture is the last receipt');
    assert.ok(Object.isFrozen(sharp), 'a receipt cannot be changed by one listener under another');
    assert.equal(quick.pts, sharp.pts, 'the sharp picture names the same time');
  });

  await test('a receipt carries the source size apart from the drawn size (a 960x540 view of a 3840x2160 source)', () => {
    const sink = new NullVideoSink();
    const seen = [];
    sink.onPresented((r) => seen.push(r));
    const r = sink.presentYuv(yuv(), meta(0, { width: 960, height: 540, sourceWidth: 3840, sourceHeight: 2160 }));
    assert.equal(r.width / r.sourceWidth, 0.25, 'source pixels per drawn pixel: what annotations and the inspector scale by');
    assert.deepEqual([r.width, r.height, r.sourceWidth, r.sourceHeight], [960, 540, 3840, 2160]);
    assert.equal(seen[0], r);
  });

  await test('independent listeners: each gets every receipt; one throwing does not stop the others', () => {
    const errors = [];
    const sink = new NullVideoSink((e) => errors.push(e.message));
    const scopes = [];
    const annotations = [];
    sink.onPresented(() => { throw new Error('scope bug'); });
    sink.onPresented((r) => scopes.push(r.revision));
    sink.onPresented((r) => annotations.push(r.frame));
    sink.presentYuv(yuv(), meta(0));
    sink.presentYuv(yuv(), meta(1 / 30));
    assert.deepEqual(scopes, [1, 2]);
    assert.deepEqual(annotations, [0, 1]);
    assert.deepEqual(errors, ['scope bug', 'scope bug']);
  });

  await test('unsubscribe during an emit: a listener removed by an earlier one is skipped; one added waits', () => {
    const e = new PresentedEmitter();
    const calls = [];
    let offB = () => {};
    let added = false;
    e.on((r) => {
      calls.push(`a${r.revision}`);
      offB();
      if (!added) { added = true; e.on((x) => calls.push(`c${x.revision}`)); }
    });
    offB = e.on((r) => calls.push(`b${r.revision}`));
    const offSelf = e.on((r) => { calls.push(`d${r.revision}`); offSelf(); });
    e.emit(meta(0));
    e.emit(meta(1));
    assert.deepEqual(calls, ['a1', 'd1', 'a2', 'c2']);
    offB();
    offSelf();
    assert.equal(e.listenerCount, 2, 'a second unsubscribe is harmless');
  });

  await test('dispose clears every listener; later presents notify nobody and on() adds nothing', () => {
    const sink = new NullVideoSink();
    const seen = [];
    const off = sink.onPresented((r) => seen.push(r.revision));
    sink.presentYuv(yuv(), meta(0));
    sink.dispose();
    assert.equal(sink.listenerCount, 0);
    sink.onPresented((r) => seen.push(r.revision));
    assert.equal(sink.listenerCount, 0);
    const r = sink.presentYuv(yuv(), meta(1));
    assert.equal(r.revision, 2, 'revisions stay monotonic');
    assert.deepEqual(seen, [1]);
    off();
    sink.dispose();
  });

  await test('the renderer sink draws through the renderer looked up per call, and never closes a VideoFrame', () => {
    const drawn = [];
    const renderer = { hdrPeak: 0, rot: 0, drawFrame: (vf) => drawn.push(['frame', vf.timestamp]), drawYuv: (f) => drawn.push(['yuv', f.width]), setRotation(d) { this.rot = d; } };
    const sink = new RendererVideoSink(renderer);
    const seen = [];
    sink.onPresented((r) => seen.push(r.quality));
    const vf = frame(1);
    sink.presentVideoFrame(vf, meta(1));
    renderer.drawYuv = (f) => drawn.push(['wrapped', f.width]);
    sink.presentYuv(yuv(), meta(2, { quality: 'sharp' }));
    sink.setRotation(90);
    sink.setHdrPeak(4000);
    assert.deepEqual(drawn, [['frame', 1e6], ['wrapped', 64]]);
    assert.deepEqual(seen, ['full', 'sharp']);
    assert.equal(vf.closed, false, 'the caller closes its frame');
    assert.equal(renderer.rot, 90);
    assert.equal(renderer.hdrPeak, 4000);
    sink.dispose();
    assert.equal(drawn.length, 2, 'dispose leaves the renderer to its owner');
  });

  await test('a draw that throws gives no receipt', () => {
    const sink = new RendererVideoSink({ hdrPeak: 0, setRotation() {}, drawYuv() { throw new Error('context lost'); }, drawFrame() {} });
    const seen = [];
    sink.onPresented((r) => seen.push(r));
    assert.throws(() => sink.presentYuv(yuv(), meta(0)), /context lost/);
    assert.deepEqual(seen, []);
    assert.equal(sink.presentVideoFrame(frame(0), meta(0)).revision, 1);
  });

  await test('teardown contract: a disposed sink notifies none of its listeners', async () => {
    let seen = [];
    const ran = await runTeardownContract(() => ({
      dom: createDom(''),
      mount: () => { seen = []; return new NullVideoSink(); },
      open: (sink) => { sink.onPresented((r) => seen.push(`scopes ${r.revision}`)); sink.onPresented((r) => seen.push(`notes ${r.revision}`)); },
      interact: (sink) => { sink.presentYuv(yuv(), meta(0)); return () => sink.presentYuv(yuv(), meta(1)); },
      effects: () => seen,
      dispose: (sink) => sink.dispose(),
      works: (sink) => { sink.presentYuv(yuv(), meta(0)); assert.deepEqual(seen, ['scopes 1', 'notes 1']); },
    }));
    assert.equal(ran.length, 4);
  });

  finish(`${n} video sink tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
