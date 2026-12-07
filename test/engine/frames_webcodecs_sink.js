'use strict';
// LibavPlayer's VideoSink seam (media/engine/video-sink.ts): an injected sink gets every picture as a numbered
// PresentationReceipt on seek, step forward and step back (WebCodecs VideoFrames and software planes alike), several
// listeners subscribe through player.onPresented(), and dispose() ends them. Without one, the renderer still draws.
const assert = require('node:assert/strict');
const { open, checks, installWebCodecs } = require('./harness');
const media = require('../media/make_cases_media');
const { NullVideoSink } = require('../../media/dist/engine-core');

const c = checks('engine frames: the video sink seam');

async function withVideo(options, sink, test) {
  const fake = installWebCodecs({ matrix: 'smpte170m', ...options });
  let P;
  try {
    const file = media.make('vp8_2s.webm'); // 60 frames, 64x36, a keyframe every 30
    assert.ok(file, 'could not generate the VP8 fixture');
    P = await open(file, { virtualClock: true, waitRate: false, ...(sink ? { videoSink: sink } : {}) });
    await test(P);
  } finally {
    P?.close();
    fake.restore();
  }
}

/** Two independent consumers (scopes, annotations) and the renderer's draws. */
function watch(P) {
  const p = P.player;
  const w = { scopes: [], notes: [], draws: 0 };
  w.offScopes = p.onPresented((r) => w.scopes.push(r));
  w.offNotes = p.onPresented((r) => w.notes.push(r.revision));
  for (const k of ['drawFrame', 'drawYuv']) {
    const real = p.gl[k].bind(p.gl);
    p.gl[k] = (x) => { w.draws++; return real(x); };
  }
  w.last = () => w.scopes[w.scopes.length - 1];
  return w;
}

// The fake WebCodecs decodes to 64x36 VideoFrames; software decodes the clip's own 320x180.
const SIZE = { webcodecs: [64, 36], soft: [320, 180] };

async function landOn(P, w, k, what = `on frame ${k}`) {
  const p = P.player;
  assert.ok(await P.until(() => p.seekTarget === null && p.currentFrame() === k && w.last()?.frame === k, what, 8000), what);
  const r = w.last();
  assert.equal(r.pts, p.shownT, `${what}: the receipt names the picture shown`);
  assert.deepEqual([r.width, r.height, r.quality, r.rotation], [...SIZE[P.vmode], 'full', 0], what);
}

function assertMonotonic(w) {
  const revs = w.scopes.map((r) => r.revision);
  assert.ok(revs.length > 0, 'receipts arrived');
  revs.forEach((rev, i) => { if (i) assert.equal(rev, revs[i - 1] + 1, `revision ${rev} after ${revs[i - 1]}`); });
  assert.deepEqual(w.notes, revs, 'both listeners saw every receipt');
}

async function journey(P, w) {
  P.seekFrame(50);
  await landOn(P, w, 50, 'seek to 50');
  for (let k = 51; k <= 53; k++) { P.step(1); await landOn(P, w, k, `step forward to ${k}`); }
  for (let k = 52; k >= 46; k--) { P.step(-1); await landOn(P, w, k, `step back to ${k}`); }
  assertMonotonic(w);
}

(async () => {
  for (const [mode, options] of [['webcodecs', {}], ['soft', { supported: false }]]) {
    await c.run(`${mode}/injected-sink-gets-receipts-on-seek-and-steps`, async () => {
      const sink = new NullVideoSink((e) => { throw e; });
      const direct = [];
      sink.onPresented((r) => direct.push(r.revision));
      await withVideo(options, sink, async (P) => {
        assert.equal(P.vmode, mode);
        const w = watch(P);
        await journey(P, w);
        assert.equal(w.draws, 0, 'the canvas renderer draws nothing while a sink is injected');
        const r = w.last();
        assert.deepEqual([r.sourceWidth, r.sourceHeight], [P.player.info.video.width, P.player.info.video.height],
          'the receipt names the source size');
        assert.equal(direct[direct.length - 1], w.last().revision, 'player.onPresented is the sink\'s own');
        w.offScopes();
        const notes = w.notes.length;
        P.step(-1);
        await P.until(() => w.notes.length > notes, 'one more receipt', 8000);
        assert.equal(w.scopes.length, w.notes.length - 1, 'an unsubscribed listener hears nothing more');
        assert.equal(sink.listenerCount, 2);
        P.close();
        assert.equal(sink.listenerCount, 0, 'dispose ends every listener');
      });
    });
  }

  await c.run('webcodecs/default-sink-draws-through-the-renderer-and-numbers-receipts', async () => {
    await withVideo({}, null, async (P) => {
      const w = watch(P);
      await journey(P, w);
      assert.ok(w.draws >= w.scopes.length, `${w.draws} draws for ${w.scopes.length} receipts`);
      const sink = P.player.videoSink();
      assert.equal(sink.listenerCount, 2);
      P.close();
      assert.equal(sink.listenerCount, 0, 'dispose ends every listener');
    });
  });

  await c.done();
})();
