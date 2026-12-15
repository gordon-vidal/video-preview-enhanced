'use strict';
// Sound and picture together when playback goes back to the start from memory: a single video paused near its end
// (Home, then play) and Compare's loop (at the end the session seeks to 0 and plays on). Every picture is still kept,
// so the seek steps back from memory and the pictures play again; the sound must play with them. "Audible" is read
// at the AudioContext boundary: a started buffer source whose samples at the context's current time are not silent.
const { runJobs, J } = require('./frames_lib');
const frames = require('../lib/frames');
const { transport } = require('../../media/dist/playback-core');
const { decideEnd } = require('../../media/dist/session-core');

const CLIP = 's_h264.mp4'; // 3 s, 90 frames, a 440 Hz tone from start to end
const WINDOW_S = 0.01;
const SILENT_RMS = 0.01;

/** Records every buffer source the engine starts on any AudioContext, with its samples, start and stop. */
function recordSound() {
  const proto = globalThis.AudioContext.prototype;
  const real = proto.createBufferSource;
  const voices = [];
  proto.createBufferSource = function createBufferSource() {
    const ctx = this;
    const source = real.call(ctx);
    let voice = null;
    source.start = (when = 0, offset = 0) => {
      voice = { ctx, buf: source.buffer, when: Math.max(when, ctx.currentTime), offset, stopAt: Infinity };
      voices.push(voice);
    };
    source.stop = (at) => { if (voice) voice.stopAt = Math.min(voice.stopAt, at === undefined ? ctx.currentTime : Math.max(at, ctx.currentTime)); };
    return source;
  };
  /** True when a started source plays non-silent samples at its context's current time. */
  const audible = () => voices.some((v) => {
    const c = v.ctx.currentTime;
    if (c < v.when || c >= v.stopAt || !v.buf) return false;
    const sr = v.buf.sampleRate;
    const at = Math.floor((v.offset + (c - v.when)) * sr);
    const n = Math.min(Math.round(WINDOW_S * sr), v.buf.length - at);
    if (at < 0 || n < 1) return false;
    for (let ch = 0; ch < v.buf.numberOfChannels; ch++) {
      const d = v.buf.getChannelData(ch);
      let sum = 0;
      for (let i = at; i < at + n; i++) sum += d[i] * d[i];
      if (Math.sqrt(sum / n) > SILENT_RMS) return true;
    }
    return false;
  });
  return { voices, audible, restore: () => { proto.createBufferSource = real; } };
}

/** Where the decoded sound waiting to play starts and ends (media s). */
const pcmSpan = (P) => {
  const a = P.player.audio;
  return a.length ? `${a[0].t.toFixed(2)}-${(a[a.length - 1].t + a[a.length - 1].dur).toFixed(2)} s` : 'none';
};

/**
 * Plays on from `from` (already presented and played) and samples each tick: the picture must advance as ffmpeg's
 * frames and the sound must be audible with it, from 5 frames in to 15 short of the end.
 */
async function soundWithPictures(P, sound, from, what) {
  const refs = await P.refs();
  const lo = from + 5;
  const hi = P.n - 15;
  const samples = [];
  let seen = '';
  const done = await P.until(() => {
    const f = P.frame();
    const m = P.shown && frames.match(P.shown.y, refs, f, P.fps);
    seen = `frame ${f}, picture ${m ? m.slot : '-'}, sound queued ${pcmSpan(P)}, eof ${!!P.player.eof}`;
    if (P.playing() && f >= lo && f <= hi && m && m.slot === f) samples.push({ f, audible: sound.audible() });
    return f > hi;
  }, `${what}: playing on`, 8000);
  J.assert(done, `${what}: the pictures did not play past frame ${hi}: ${seen}`);
  const pictures = new Set(samples.map((s) => s.f));
  J.assert(pictures.size >= 30, `${what}: only ${pictures.size} matching pictures between frames ${lo} and ${hi}: ${seen}`);
  const silent = samples.filter((s) => !s.audible);
  const silentFrames = [...new Set(silent.map((s) => s.f))];
  J.assert(silent.length <= samples.length * 0.1, `${what}: silent at ${silent.length} of ${samples.length} samples while the pictures advanced `
    + `(frames ${silentFrames[0]}-${silentFrames[silentFrames.length - 1]}, ${silentFrames.length} of ${pictures.size} frames); ${seen}`);
}

/** Plays from frame 0 of a fresh open to the end of the window: the sound is heard (the sampling works). */
async function fromStart(P) {
  const sound = P.sound;
  P.play();
  await soundWithPictures(P, sound, 0, 'first play');
}

/**
 * Plays to `stopAt`, pauses there, goes Home (a step back from memory) and plays. With `eof` the decoder has read to
 * the end of the file before Home.
 */
async function homeAfterPause(P, stopAt, eof) {
  const sound = P.sound;
  P.play();
  J.assert(await P.until(() => P.frame() >= stopAt, `frame ${stopAt}`, 10000), `never reached frame ${stopAt}: frame ${P.frame()}`);
  P.pause();
  if (eof) J.assert(await P.until(() => P.player.eof, 'the decoder at the end', 5000), 'the decoder did not read to the end of the file');
  const paused = P.frame();
  const logsBefore = P.logs.length;
  P.home();
  await P.expectFrame(0, 'Home');
  J.assert(P.logs.slice(logsBefore).some((l) => /step back from memory/.test(l)), `Home did not step back from memory: ${P.logs.slice(-5).join(' | ')}`);
  P.play();
  await soundWithPictures(P, sound, 0, `Home from frame ${paused}, then play`);
}

/** Home after a pause near the end, twice: the second time the sound was read again once already. */
async function homeTwiceNearEnd(P) {
  await homeAfterPause(P, 80, true);
  J.assert(await P.until(() => P.frame() >= 80, 'frame 80 again', 10000), `never reached frame 80 again: frame ${P.frame()}`);
  P.pause();
  const logsBefore = P.logs.length;
  P.home();
  await P.expectFrame(0, 'Home again');
  J.assert(P.logs.slice(logsBefore).some((l) => /step back from memory/.test(l)), `Home again did not step back from memory: ${P.logs.slice(-5).join(' | ')}`);
  P.play();
  await soundWithPictures(P, P.sound, 0, 'Home again from frame 80, then play');
}

/** Waits for the picture to be back at the start after a wrap, so the next pass samples from there. */
async function backAtStart(P, what) {
  J.assert(await P.until(() => P.frame() < 5, `${what}: back at the start`, 5000), `${what}: not back at the start: frame ${P.frame()}`);
}

/** A single video's own Loop (restartLoop): several passes, each with its sound, replayed from the loop's memory. */
async function singleLoop(P) {
  const sound = P.sound;
  P.play();
  for (let pass = 2; pass <= 4; pass++) {
    J.assert(await P.until(() => (P.player.loopWraps || 0) >= pass - 1, `wrap ${pass - 1}`, 10000), `the loop did not wrap ${pass - 1} times`);
    await backAtStart(P, `single loop, pass ${pass}`);
    await soundWithPictures(P, sound, 0, `single loop, pass ${pass}`);
  }
  J.assert(P.logs.some((l) => /loop: replaying \d+ cached frames/.test(l)), `the loop did not replay from its memory: ${P.logs.slice(-5).join(' | ')}`);
}

/**
 * Compare's Loop as the session drives it: the decoder does not loop (transport.decoderLoop with 2 tiles); at the end
 * the session's EndPolicy decides 'loop' and the tile gets a want for frame 0, playing, through the engine's decoder
 * port (EnginePortAdapter: seekFrame, then play). Several passes.
 */
async function compareLoopPort(P) {
  const sound = P.sound;
  const loop = transport.decoderLoop(2, 'loop');
  J.assert(loop === false, 'in Compare the decoder does not loop by itself');
  let gen = 0;
  const want = (pos, playing) => P.player.setWant({ gen: ++gen, pos, playing, rate: 1, loop, follow: null, hidden: false });
  let ends = 0;
  P.onEnded = (info) => {
    const d = decideEnd({ reason: info?.reason ?? 'natural', natural: info?.natural !== false, hidden: false, inFolder: true },
      { onEnd: 'loop', rangeTarget: null, rate: 1, tiles: 2, canGoNext: false });
    if (d.action !== 'loop') return;
    ends++;
    want({ kind: 'seek', frame: 0, gen: gen + 1 }, true);
  };
  want(null, true);
  for (let pass = 2; pass <= 4; pass++) {
    J.assert(await P.until(() => ends >= pass - 1, `end ${pass - 1}`, 10000), `never reached the end ${pass - 1} times`);
    await backAtStart(P, `Compare loop through the port, pass ${pass}`);
    await soundWithPictures(P, sound, 0, `Compare loop through the port, pass ${pass}`);
  }
  J.assert(P.logs.some((l) => /step back from memory to 0\.000/.test(l)), `the loop did not play on from memory: ${P.logs.slice(-5).join(' | ')}`);
}

/** Compare's Loop: no decoder loops on its own; at the end the session seeks to 0 and plays (SessionController onEnded). */
async function compareLoop(P) {
  const sound = P.sound;
  P.player.setLoop(false);
  const ends = [];
  const logsAt = [];
  P.onEnded = (info) => { ends.push(info); logsAt.push(P.logs.length); P.player.seekFrame(0); P.player.play(); };
  P.play();
  J.assert(await P.until(() => ends.length, 'the end', 20000), 'never reached the end');
  J.assert(P.logs.slice(logsAt[0]).some((l) => /step back from memory/.test(l)), `the loop did not play on from memory: ${P.logs.slice(-5).join(' | ')}`);
  await soundWithPictures(P, sound, 0, 'Compare loop, second pass');
}

let sound = null;
const withSound = (fn) => async (P) => { P.sound = sound; await fn(P); };
const opts = { onCreate: () => { sound?.restore(); sound = recordSound(); } };

runJobs('engine frames: sound with the pictures when playback goes back from memory', [
  // Controls: the tone is heard while the pictures advance on a fresh play, and after Home from a pause so early
  // that the sound decoded from the start is still held.
  ['sound/first-play', CLIP, withSound(fromStart), opts],
  ['sound/home-early', CLIP, withSound((P) => homeAfterPause(P, 12, false)), opts],
  // Paused mid-clip: the pictures come back from memory, the sound before the pause has been let go.
  ['sound/home-mid-clip', CLIP, withSound((P) => homeAfterPause(P, 45, false)), opts],
  // A single video paused near the end, the decoder at the end of the file: Home then play.
  ['sound/home-near-end', CLIP, withSound((P) => homeAfterPause(P, 80, true)), opts],
  // Compare's loop over a short clip, played on from memory: the session's calls alone, then through the real
  // decoder port and end policy for several passes.
  ['sound/compare-loop', CLIP, withSound(compareLoop), opts],
  ['sound/compare-loop-port', CLIP, withSound(compareLoopPort), opts],
  // Home near the end a second time, after the sound was read again once.
  ['sound/home-near-end-twice', CLIP, withSound(homeTwiceNearEnd), opts],
  // A single video's own Loop keeps the sound with its cached pictures (control, unchanged by the fix).
  ['sound/single-loop', CLIP, withSound(singleLoop), { ...opts, loop: true }],
]);
