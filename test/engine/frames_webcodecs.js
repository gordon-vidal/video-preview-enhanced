'use strict';
const assert = require('node:assert/strict');
const { open, checks, installWebCodecs } = require('./harness');
const media = require('../media/make_cases_media');

const c = checks('engine frames: WebCodecs lifecycle');
const config = { codec: 'vp8' };
const LAST = 59;

function gate() {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  return { wait, release };
}

async function withVideo(options, test, playerOptions) {
  const fake = installWebCodecs(options);
  let P;
  try {
    const file = media.make('vp8_2s.webm');
    assert.ok(file, 'could not generate the VP8 fixture');
    P = await open(file, { virtualClock: true, waitRate: false, ...playerOptions });
    watchRenderer(P);
    await test(P, fake);
  } finally {
    P?.close();
    fake.restore();
  }
}

async function until(P, condition, what) {
  assert.ok(await P.until(condition, what, 6000), what);
}

// The fake stamps each picture's chunk timestamp into its pixels; engine chunk timestamps are 2x microseconds
// (media/engine.js decode feed), so the renderer's last picture maps back to a frame number.
function watchRenderer(P) {
  const gl = P.player.gl;
  const drawFrame = gl.drawFrame.bind(gl);
  const drawYuv = gl.drawYuv.bind(gl);
  gl.drawFrame = (vf) => { P.drawnTimestamp = vf.timestamp; return drawFrame(vf); };
  gl.drawYuv = (f) => {
    const offset = f.layout?.[0]?.offset ?? 0;
    P.drawnTimestamp = new DataView(f.data.buffer, f.data.byteOffset + offset, 8).getFloat64(0, true);
    return drawYuv(f);
  };
}

const uploadedFrame = (P) => (P.drawnTimestamp === undefined ? null : Math.round((P.drawnTimestamp / 2e6) * P.fps));

async function expectNaturalEnd(P, duringPlayback) {
  const ends = [];
  P.onEnded = (info) => ends.push({ ...info, frame: P.player.portFacts().shown, uploaded: uploadedFrame(P) });
  P.play();
  await duringPlayback?.();
  await until(P, () => ends.length, 'playback reached its natural end');
  assert.equal(P.playing(), false);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].natural, true);
  assert.equal(ends[0].frame, LAST);
  assert.equal(ends[0].uploaded, LAST, 'the last picture reached the renderer before the end event');
}

(async () => {
  await c.run('webcodecs/decoder-contract', async () => {
    const fake = installWebCodecs({ reorderDepth: 2, latencyMs: 2, failAtChunk: 5 });
    try {
      const shown = [];
      const errors = [];
      const decoder = new fake.VideoDecoder({
        output: (frame) => { shown.push(frame.timestamp); frame.close(); },
        error: (error) => errors.push(error.name),
      });
      const chunk = (timestamp, type = 'key') => new fake.EncodedVideoChunk({ timestamp, type, data: new Uint8Array() });
      decoder.configure(config);
      decoder.decode(chunk(0));
      decoder.decode(chunk(2, 'delta'));
      decoder.decode(chunk(1, 'delta'));
      assert.equal(decoder.decodeQueueSize, 3);
      assert.deepEqual(shown, []);
      const flush = decoder.flush();
      assert.throws(() => decoder.decode(chunk(3, 'delta')), { name: 'DataError' });
      await flush;
      assert.equal(decoder.decodeQueueSize, 0);
      assert.deepEqual(shown, [0, 1, 2]);

      decoder.decode(chunk(3));
      const abort = assert.rejects(decoder.flush(), { name: 'AbortError' });
      decoder.reset();
      await abort;
      assert.equal(decoder.state, 'unconfigured');
      assert.equal(decoder.decodeQueueSize, 0);
      await assert.rejects(decoder.flush(), { name: 'InvalidStateError' });

      decoder.configure(config);
      decoder.decode(chunk(4));
      decoder.decode(chunk(5, 'delta'));
      await assert.rejects(decoder.flush(), { name: 'EncodingError' });
      assert.deepEqual(errors, ['EncodingError']);
      assert.deepEqual(shown, [0, 1, 2]);
      assert.equal(decoder.state, 'closed');
      assert.equal(decoder.decodeQueueSize, 0);
      for (const operation of [() => decoder.configure(config), () => decoder.decode(chunk(6)),
        () => decoder.reset(), () => decoder.close()]) {
        assert.throws(operation, { name: 'InvalidStateError' });
      }
      await assert.rejects(decoder.flush(), { name: 'InvalidStateError' });
      assert.equal(fake.liveFrames.size, 0);
    } finally {
      fake.restore();
    }
  });

  await c.run('webcodecs/decoder-config-and-late-output', async () => {
    const unsupported = installWebCodecs({ supported: false });
    try {
      const errors = [];
      const decoder = new unsupported.VideoDecoder({ output: () => {}, error: (error) => errors.push(error.name) });
      assert.throws(() => decoder.configure({ codec: '' }), TypeError);
      await assert.rejects(unsupported.VideoDecoder.isConfigSupported({}), TypeError);
      assert.deepEqual(await unsupported.VideoDecoder.isConfigSupported(config), { supported: false, config });
      decoder.configure(config);
      await Promise.resolve();
      assert.deepEqual(errors, ['NotSupportedError']);
      assert.equal(decoder.state, 'closed');
    } finally {
      unsupported.restore();
    }

    const fake = installWebCodecs({ outputDelayMs: 30 });
    try {
      const shown = [];
      const decoder = new fake.VideoDecoder({ output: (frame) => { shown.push(frame.timestamp); frame.close(); }, error() {} });
      decoder.configure(config);
      decoder.decode(new fake.EncodedVideoChunk({ timestamp: 0, type: 'key', data: new Uint8Array() }));
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(decoder.decodeQueueSize, 0);
      assert.deepEqual(shown, [], 'accepted but not yet output');
      await decoder.flush();
      assert.deepEqual(shown, [0]);
    } finally {
      fake.restore();
    }
  });

  await c.run('webcodecs/unsupported-uses-software', async () => {
    const host = [];
    await withVideo({ supported: false }, async (P, fake) => {
      assert.equal(P.vmode, 'soft');
      assert.equal(fake.decoders.length, 0);
      assert.deepEqual(host.filter((m) => m.type === 'softVideo'), [{ type: 'softVideo', codec: 'vp8', depth: 8 }]);
      await P.expectFrame(0, 'software picture matches ffmpeg');
    }, { onHostMessage: (message) => host.push(message) });
  });

  await c.run('webcodecs/eof-flush-delivers-last-picture-and-end', async () => {
    const drain = gate();
    let flushing = false;
    try {
      await withVideo({ reorderDepth: 3, outputDelayMs: 2, beforeFlush: () => { flushing = true; return drain.wait; } }, async (P) => {
        assert.equal(P.vmode, 'webcodecs');
        await until(P, () => flushing, 'decoder reached the EOF flush');
        assert.notEqual(P.player.status()?.text, 'Fully decoded');
        drain.release();
        await expectNaturalEnd(P);
      });
    } finally {
      drain.release();
    }
  });

  await c.run('webcodecs/recovers-from-error-while-playing', async () => {
    let player;
    let armed = false;
    let failed = null;
    const shouldFail = () => {
      if (!armed || failed) return false;
      failed = { playing: player.playing() };
      return true;
    };
    await withVideo({ latencyMs: 3, shouldFail }, async (P) => {
      player = P;
      assert.equal(P.vmode, 'webcodecs');
      await expectNaturalEnd(P, async () => {
        armed = true;
        await until(P, () => failed && P.logs.some((line) => line.includes('VideoDecoder error: Decoding error.')),
          'the decoder failed a chunk during playback');
        assert.equal(failed.playing, true, 'the error was injected while playing');
        assert.ok(P.playing());
      });
      assert.equal(P.vmode, 'webcodecs');
    });
  });

  await c.run('webcodecs/seek-during-eof-flush', async () => {
    const drains = [gate(), gate()];
    let flushing = 0;
    let deliverOldPicture;
    let oldPicture;
    const options = {
      reorderDepth: 3,
      beforeFlush: () => drains[flushing++]?.wait,
      dispatchOutput(frame, deliver) {
        // Hold a callback already handed off by the old decoder, independently of canceling its pending flush.
        if (!oldPicture && frame.timestamp > 2e6) {
          oldPicture = frame;
          deliverOldPicture = deliver;
        } else deliver();
      },
    };
    try {
      await withVideo(options, async (P, fake) => {
        await until(P, () => flushing === 1, 'old generation entered its EOF flush');
        const oldGen = P.player.portFacts().gen;
        const pictures = [];
        P.player.onPort('picture', (picture) => pictures.push(picture));
        P.player.seekFrame(45, true);
        await until(P, () => flushing === 2, 'new generation entered its EOF flush');
        assert.equal(fake.decoders[0].state, 'closed');
        assert.equal(fake.decoders[0].pendingFlushes, 0);
        drains[0].release();
        assert.ok(oldPicture && fake.liveFrames.has(oldPicture));
        deliverOldPicture();
        deliverOldPicture = undefined;
        assert.ok(!fake.liveFrames.has(oldPicture), 'the player closed the old generation callback frame');
        await P.clock.advance(48);
        const facts = P.player.portFacts();
        assert.ok(facts.gen > oldGen);
        assert.equal(facts.shown, 45);
        assert.equal(uploadedFrame(P), 45, 'the renderer shows the sought picture, not the stale one');
        assert.ok(pictures.length && pictures.every(({ gen, frame }) => gen === facts.gen && frame === 45));
        assert.notEqual(P.player.status()?.text, 'Fully decoded');
        drains[1].release();
        await expectNaturalEnd(P);
      });
    } finally {
      oldPicture?.close();
      for (const drain of drains) drain.release();
    }
  });

  await c.run('webcodecs/close-releases-video-frames', async () => {
    await withVideo({ reorderDepth: 3, matrix: 'smpte170m' }, async (P, fake) => {
      await until(P, () => P.player.status()?.text === 'Fully decoded', 'video buffered ahead of the first picture');
      assert.ok(fake.liveFrames.size > 0, 'the player owns frames, including a clone of the displayed frame');
      P.close();
      await Promise.resolve();
      assert.equal(fake.liveFrames.size, 0, 'VideoFrame references left open by the player');
      assert.ok(fake.decoders.every((decoder) => decoder.state === 'closed'));
    });
  });
  await c.done();
})();
