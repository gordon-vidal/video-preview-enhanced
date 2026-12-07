'use strict';
// Steps back from memory (media/engine/frame-store.ts behind media/engine.js): local WebCodecs keeps the pictures
// decoded on the way to a seek target and the ones a forward seek passes; a kept picture's planes never go back to
// the decoder while the store holds them.
const assert = require('node:assert/strict');
const { open, checks, installWebCodecs } = require('./harness');
const media = require('../media/make_cases_media');

const c = checks('engine frames: steps back from memory');

// smpte170m: the tag a 64x36 picture's own matrix agrees with, so frames stay on the GPU (no colour fix-up copy).
async function withVideo(options, test) {
  const fake = installWebCodecs({ matrix: 'smpte170m', ...options });
  let P;
  try {
    const file = media.make('vp8_2s.webm'); // 60 frames, a keyframe every 30
    assert.ok(file, 'could not generate the VP8 fixture');
    P = await open(file, { virtualClock: true, waitRate: false });
    watch(P);
    await test(P, fake);
  } finally {
    P?.close();
    fake.restore();
  }
}

/** The renderer's last picture as a frame number (the fake stamps chunk timestamps, 2x microseconds, into luma). */
function watch(P) {
  const p = P.player;
  const gl = p.gl;
  const drawFrame = gl.drawFrame.bind(gl);
  const drawYuv = gl.drawYuv.bind(gl);
  gl.drawFrame = (vf) => { P.drawn = Math.round((vf.timestamp / 2e6) * P.fps); P.drawnYuv = null; return drawFrame(vf); };
  gl.drawYuv = (f) => {
    P.drawn = p.vmode === 'webcodecs'
      ? Math.round((new DataView(f.data.buffer, f.data.byteOffset + (f.layout?.[0]?.offset ?? 0), 8).getFloat64(0, true) / 2e6) * P.fps)
      : null;
    P.drawnYuv = f;
    return drawYuv(f);
  };
  P.seeks = 0;
  const post = p.worker.postMessage.bind(p.worker);
  p.worker.postMessage = (m, tr) => { if (m && m.type === 'seek') P.seeks++; return post(m, tr); };
}

const decodes = (fake) => fake.decoders.reduce((n, d) => n + d.decoded, 0);

async function until(P, condition, what) {
  assert.ok(await P.until(condition, what, 8000), what);
}

async function landOn(P, k, what = `on frame ${k}`) {
  const p = P.player;
  await until(P, () => p.seekTarget === null && p.currentFrame() === k && (P.drawn === null || P.drawn === k), what);
}

/** Reads on to the end and lets the frame copies finish: what follows can only come from memory or a new decode. */
async function settle(P) {
  const p = P.player;
  await until(P, () => p.eof && !(p.vdec && p.vdec.decodeQueueSize) && !p.requesting, 'read to the end');
  await P.clock.advance(200);
}

(async () => {
  await c.run('webcodecs/seek-into-gop-then-10-steps-back-from-memory', async () => {
    await withVideo({}, async (P, fake) => {
      assert.equal(P.vmode, 'webcodecs');
      P.seekFrame(50);
      await landOn(P, 50, 'the seek landed on 50 (decoded from the keyframe at 30)');
      await settle(P);
      const decoded = decodes(fake);
      const seeks = P.seeks;
      for (let k = 49; k >= 40; k--) {
        P.step(-1);
        await landOn(P, k, `stepped back to ${k}`);
      }
      assert.equal(P.seeks, seeks, 'no seek: the pictures decoded on the way are kept');
      assert.equal(decodes(fake), decoded, 'no extra decode');
      for (let k = 41; k <= 52; k++) {
        P.step(1);
        await landOn(P, k, `forward again to ${k}`);
      }
      assert.equal(decodes(fake), decoded, 'forward again from the queue');
      assert.equal(fake.liveFrames.size <= 20, true, `${fake.liveFrames.size} VideoFrames live`);
    });
  });

  await c.run('webcodecs/forward-seek-in-queue-then-steps-back-from-memory', async () => {
    await withVideo({}, async (P, fake) => {
      P.seekFrame(40);
      await landOn(P, 40);
      await settle(P);
      const decoded = decodes(fake);
      const seeks = P.seeks;
      P.seek(53 / P.fps); // within the read-ahead: no decode, the pictures passed are kept
      await landOn(P, 53);
      for (let k = 52; k >= 45; k--) {
        P.step(-1);
        await landOn(P, k, `stepped back to ${k}`);
      }
      assert.equal(P.seeks, seeks, 'served from memory, no seek');
      assert.equal(decodes(fake), decoded, 'no extra decode');
    });
  });

  await c.run('webcodecs/step-back-then-forward-keeps-reading', async () => {
    await withVideo({}, async (P) => {
      const p = P.player;
      P.seekFrame(35);
      await landOn(P, 35);
      await P.clock.advance(200);
      for (let k = 34; k >= 32; k--) { P.step(-1); await landOn(P, k); }
      assert.ok(Number.isFinite(p.queuedBytes()) && Number.isFinite(p.keptBytes()), 'frame sizes are numbers (a NaN stalled pump())');
      for (let k = 33; k <= 59; k++) { P.step(1); await landOn(P, k, `forward to ${k}`); }
    });
  });

  await c.run('soft/renderer-handback-never-detaches-a-kept-picture', async () => {
    await withVideo({ supported: false }, async (P) => {
      const p = P.player;
      assert.equal(P.vmode, 'soft');
      P.seekFrame(45);
      await P.expectFrame(45, 'landed on 45');
      await settle(P);
      P.step(-1);
      await P.expectFrame(44, 'back to 44 from memory');
      const pic = P.drawnYuv.data;
      const snap = Uint8Array.from(pic);
      assert.ok(P.drawnYuv.recycle, 'a decoder buffer the renderer hands back after the next upload');
      P.step(1);
      await P.expectFrame(45, 'forward to 45');
      P.step(1);
      await P.expectFrame(46, 'forward to 46');
      p.gl.onUploaded(pic.buffer); // the renderer's own handback of 44's planes
      await P.clock.advance(50);
      assert.ok(pic.byteLength > 0, '44 kept: its buffer was not transferred back to the decoder');
      for (let k = 45; k >= 44; k--) { P.step(-1); await P.expectFrame(k, `back to ${k} again`); }
      assert.ok(pic.byteLength > 0 && P.drawnYuv.data.byteLength > 0, 'not detached');
      assert.deepEqual(Uint8Array.from(P.drawnYuv.data), snap, 'the same pixels');
    });
  });

  await c.run('webcodecs/play-pause-then-steps-back-from-the-playing-tail', async () => {
    await withVideo({}, async (P, fake) => {
      const p = P.player;
      let worst = 0;
      P.onTick = () => {
        const st = p.frames ? p.frames.stats() : { gpu: 0, copying: 0 };
        worst = Math.max(worst, st.gpu + st.copying, p.tail ? p.tail.size : 0);
      };
      P.seekFrame(5);
      await landOn(P, 5);
      P.play();
      await until(P, () => p.currentFrame() >= 40, 'played 35 frames');
      P.pause();
      await P.clock.advance(200);
      const at = p.currentFrame();
      const decoded = decodes(fake);
      const seeks = P.seeks;
      for (let k = at - 1; k >= at - 3; k--) {
        P.step(-1);
        await landOn(P, k, `stepped back to ${k}`);
      }
      assert.equal(P.seeks, seeks, 'no seek: the pictures played are kept');
      assert.equal(decodes(fake), decoded, 'no extra decode');
      assert.ok(worst <= 6, `at most 6 VideoFrames held for steps back at once (${worst})`);
      P.onTick = null;
    });
  });

  await c.run('webcodecs/a-seek-while-playing-breaks-the-chain-steps-back-decode-across-it', async () => {
    await withVideo({}, async (P) => {
      const p = P.player;
      P.seekFrame(5);
      await landOn(P, 5);
      P.play();
      await until(P, () => p.currentFrame() >= 15, 'played to 15');
      P.seek(40 / P.fps); // while playing: 30-39 are decoded on the way and dropped
      await until(P, () => p.seekTarget === null && p.currentFrame() >= 42, 'played on past the seek');
      P.pause();
      await P.clock.advance(200);
      const at = p.currentFrame();
      const seeks = P.seeks;
      for (let k = at - 1; k >= 37; k--) {
        P.step(-1);
        await landOn(P, k, `stepped back to ${k}`);
      }
      assert.ok(P.seeks > seeks, 'the step back across the gap decoded again instead of jumping over it');
    });
  });

  await c.run('soft/play-pause-steps-back-from-memory-and-handback-keeps-kept-planes', async () => {
    await withVideo({ supported: false }, async (P) => {
      const p = P.player;
      assert.equal(P.vmode, 'soft');
      P.seekFrame(5);
      await P.expectFrame(5, 'landed on 5');
      P.play();
      await until(P, () => p.currentFrame() >= 40, 'played 35 frames');
      P.pause();
      await P.clock.advance(100);
      const at = p.currentFrame();
      const seeks = P.seeks;
      for (let k = at - 1; k >= at - 8; k--) {
        P.step(-1);
        await P.expectFrame(k, `back to ${k}`);
        assert.ok(P.drawnYuv && P.drawnYuv.data.byteLength > 0, `${k}: kept planes were not handed back to the decoder`);
      }
      assert.equal(P.seeks, seeks, 'no seek: the pictures played are kept');
    });
  });

  await c.done();
})();
