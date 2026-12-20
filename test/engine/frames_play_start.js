'use strict';
// Play's start through PlaybackCore (media/playback/player.ts playStart) on the real WebAssembly decoder, with sound:
// Back then Play at the last picture plays on from the one before it, a natural end then Play starts over once, a
// Play and Pause asked before the last move lands start nothing (no picture run, no sound scheduled), and a decoder
// replaced while Play waits plays on from where the moves land. Sound is read at the AudioContext boundary.
const assert = require('node:assert/strict');
const { open, checks } = require('./harness');
const media = require('../media/make_cases_media');
const { ncc } = require('../lib/frames');

const CLIP = 's_h264.mp4'; // 3 s, 90 frames, a 440 Hz tone from start to end
const c = checks('engine frames: where Play starts');

/** Every buffer source any AudioContext starts: what the engine scheduled to be heard. */
function recordVoices() {
  const proto = globalThis.AudioContext.prototype;
  const real = proto.createBufferSource;
  const voices = [];
  proto.createBufferSource = function createBufferSource() {
    const source = real.call(this);
    const start = source.start.bind(source);
    source.start = (...a) => { voices.push({ when: a[0] ?? 0 }); return start(...a); };
    return source;
  };
  return { voices, restore: () => { proto.createBufferSource = real; } };
}

/**
 * PlaybackCore over the real decoders `players`, the tab as the page commits it; the session's end pauses on the
 * frame (SessionController onEnded, action stop). Each decoder's play() is recorded with the picture it showed.
 */
function coreOver(first, refs) {
  const { createPlayer, clock } = globalThis.VpePlayback;
  const r = { tab: Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: first.fps, maxFrame: refs.length - 1 }), ends: [], plays: [], live: first };
  let seq = 0;
  const core = createPlayer({
    clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
    log() {},
  });
  r.core = core;
  r.commit = (over, kind) => { r.tab = Object.freeze({ ...r.tab, ...over }); core.setIntent(r.tab, ++seq, kind); };
  core.on('intent', ({ frame }) => r.commit({ frame }, 'presentation'));
  core.on('ended', ({ info }) => { r.ends.push(info); r.commit({ playing: false }, 'play'); });
  r.frames = [];
  r.adopt = (P) => {
    r.live = P;
    P.onEnded = (info) => core.onEnded('A', info);
    const p = P.player;
    const play = p.play.bind(p);
    // Where the engine plays from (media/engine.js play: the pending target, else the paused time).
    p.play = () => { r.plays.push({ by: P, from: p.frameAt(p.seekTarget ?? p.pauseT) }); play(); };
    // A seek as the port sends it: seekFrame goes through seekTime inside the engine and counts once.
    let inFrame = false;
    const seekTime = p.seekTime.bind(p);
    r.seeks = r.seeks || [];
    p.seekTime = (t, ...a) => { if (!inFrame) r.seeks.push(Math.round(t * P.fps)); return seekTime(t, ...a); };
    const seekFrame = p.seekFrame.bind(p);
    p.seekFrame = (f, ...a) => {
      r.seeks.push(f);
      inFrame = true;
      try { return seekFrame(f, ...a); } finally { inFrame = false; }
    };
  };
  r.until = (fn, what, ms = 10000) => r.live.until(() => { core.tick(performance.now()); r.frames.push(r.tab.frame); return fn(); }, what, ms);
  r.rests = (frame, what) => r.until(() => core.state().settled && !core.state().busy && r.live.player.currentFrame() === frame
    && r.live.player.seekTarget === null, what);
  r.adopt(first);
  r.commit({});
  core.addTile({ id: 'A' }, first.player);
  return r;
}

async function withClip(fn, n = 1) {
  const file = media.make(CLIP);
  if (!file) throw new Error(`${CLIP} could not be made (ffmpeg missing?)`);
  const opened = [];
  try {
    for (let i = 0; i < n; i++) opened.push(await open(file));
    const refs = await opened[0].refs();
    await fn(opened, refs);
  } finally {
    for (const P of opened) P.close();
  }
}

/** Rests on the last picture with nothing pending and returns the index of the next recorded seek. */
async function restAtLast(r, refs) {
  const last = refs.length - 1;
  assert.ok(await r.rests(0, 'opened'), 'opened');
  r.commit({ frame: last }, 'seek');
  assert.ok(await r.rests(last, 'the last picture'), `rests on ${last}`);
  assert.ok(ncc(r.live.shown.y, refs[last]) > 0.98, 'ffmpeg\'s last picture on screen');
  return r.seeks.length;
}

async function backThenPlay(landed) {
  await withClip(async ([P], refs) => {
    const last = refs.length - 1;
    const r = coreOver(P, refs);
    const from = await restAtLast(r, refs);
    r.frames.length = 0;
    r.core.step(-1);
    if (landed) assert.ok(await r.rests(last - 1, 'Back lands'), 'Back lands');
    r.commit({ playing: true }, 'play');
    assert.ok(await r.until(() => r.plays.length > 0 && r.live.player.isPlaying(), 'plays'), 'plays');
    assert.deepEqual(r.plays.map((x) => x.from), [last - 1], `plays once, from ${last - 1}`);
    assert.deepEqual(r.seeks.slice(from).filter((f) => f === 0), [], `no seek to 0: ${r.seeks.slice(from)}`);
    assert.ok(!r.frames.includes(0), `the tab never showed 0: ${[...new Set(r.frames)]}`);
    r.core.dispose();
  });
}

(async () => {
  await c.run('at the last picture, Back then Play before it lands plays on from the picture before, nothing goes to 0', () => backThenPlay(false));
  await c.run('at the last picture, Back then Play after it landed plays on from the picture before', () => backThenPlay(true));

  await c.run('a natural end, then Play with nothing between, starts over at 0 once and plays with sound', async () => {
    const sound = recordVoices();
    try {
      await withClip(async ([P], refs) => {
        const last = refs.length - 1;
        const r = coreOver(P, refs);
        assert.ok(await r.rests(0, 'opened'), 'opened');
        r.commit({ frame: last - 15 }, 'seek');
        assert.ok(await r.rests(last - 15, 'near the end'), 'near the end');
        r.commit({ playing: true }, 'play');
        assert.ok(await r.until(() => r.ends.length > 0, 'the end'), 'the end');
        assert.deepEqual(r.ends.map((e) => !!e.natural), [true], 'one natural end');
        assert.equal(r.tab.frame, last, 'the tab rests on the last picture');
        const from = r.seeks.length;
        const plays = r.plays.length;
        const voices = sound.voices.length;
        r.commit({ playing: true }, 'play');
        assert.ok(await r.until(() => r.live.player.isPlaying() && r.tab.frame >= 10, 'plays from the start'), 'plays from the start');
        assert.deepEqual(r.seeks.slice(from), [0], 'one seek, to 0');
        assert.deepEqual(r.plays.slice(plays).map((x) => x.from), [0], 'the decoder plays once, from 0');
        assert.ok(await r.until(() => sound.voices.length > voices || r.tab.frame >= 60, 'sound again'), 'sound again');
        assert.ok(sound.voices.length > voices, `the sound plays again by frame ${r.tab.frame}`);
        r.core.dispose();
      });
    } finally { sound.restore(); }
  });

  await c.run('seek 30, Next, Next, Play, Pause before the last landing: paused on 32, never played, no sound scheduled', async () => {
    const sound = recordVoices();
    try {
      await withClip(async ([P], refs) => {
        const r = coreOver(P, refs);
        assert.ok(await r.rests(0, 'opened'), 'opened');
        const voices = sound.voices.length;
        let playedMeanwhile = false;
        const watch = setInterval(() => { if (P.player.isPlaying()) playedMeanwhile = true; }, 1);
        try {
          r.commit({ frame: 30 }, 'seek');
          r.core.step(1);
          r.core.step(1);
          r.commit({ playing: true }, 'play');
          r.commit({ playing: false }, 'play');
          assert.ok(await r.rests(32, 'the steps land'), 'the steps land');
          await r.until(() => false, 'settles', 400);
        } finally { clearInterval(watch); }
        assert.ok(ncc(P.shown.y, refs[32]) > 0.98, 'ffmpeg\'s picture 32 on screen');
        assert.deepEqual([r.tab.frame, r.tab.playing], [32, false]);
        assert.deepEqual(r.plays, [], 'never asked to play');
        assert.equal(playedMeanwhile, false, 'never played');
        assert.equal(sound.voices.length, voices, 'no sound scheduled');
        r.core.dispose();
      });
    } finally { sound.restore(); }
  });

  await c.run('at the last picture, Back, Play, then the decoder replaced while Play waits: the new one plays on from the picture before', async () => {
    await withClip(async ([first, second], refs) => {
      const last = refs.length - 1;
      const r = coreOver(first, refs);
      await restAtLast(r, refs);
      r.core.step(-1);
      r.commit({ playing: true }, 'play');
      r.frames.length = 0;
      const from = r.seeks.length;
      r.adopt(second);
      r.core.restartTile('A', second.player);
      assert.ok(await r.until(() => second.player.isPlaying(), 'the new decoder plays'), 'the new decoder plays');
      assert.deepEqual(r.plays.filter((x) => x.by === second).map((x) => x.from), [last - 1],
        `the new decoder plays once, from ${last - 1}`);
      assert.deepEqual(r.seeks.slice(from).filter((f) => f === 0), [], `no seek to 0: ${r.seeks.slice(from)}`);
      assert.ok(!r.frames.includes(0), `the tab never showed 0: ${[...new Set(r.frames)]}`);
      r.core.dispose();
    }, 2);
  });

  await c.done();
})();
