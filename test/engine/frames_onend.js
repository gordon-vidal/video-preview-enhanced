'use strict';
// The end of a file with Autoplay (setting onEnd, media/playback/autoplay.ts) in the WebAssembly decoder: the matrix of
// Off / Play next in folder / Loop and an A–B range against natural playback, a seek to the end and stepping.
// The page's part is the session's one end decision (media/session/EndPolicy.ts decideEnd), driven here on the
// engine's report.
const assert = require('node:assert');
const { runJobs, J } = require('./frames_lib');
const Autoplay = require('../../media/dist/playback-core').autoplay;
const { createAbMarks } = require('../lib/ab-marks');
const { decideEnd } = require('../../media/dist/session-core');
const { transport } = require('../../media/dist/playback-core');
const frames = require('../lib/frames');

/** The page: the decoder loops only for Loop without a range; at an end the decision runs (and A–B plays on). */
function page(P, mode, ab = createAbMarks()) {
  const acts = [];
  P.player.setLoop(Autoplay.engineLoops(mode, ab.isSet()));
  P.onEnded = (info) => {
    const rangeTarget = ab.a !== null ? ab.a : ab.b !== null ? 0 : null;
    const act = decideEnd(
      { reason: transport.reportedReason(info), natural: !!info.natural, hidden: false, inFolder: true },
      { onEnd: mode, rangeTarget, rate: RATE, tiles: 1, canGoNext: true },
    );
    acts.push({ ...act, natural: info.natural, ran: info.ran, stopped: !!info.stopped, at: P.time() });
    if (act.action === 'range') { P.player.seekTime(act.frame); P.player.play(); }
  };
  return acts;
}

const CLIP = 'vp8_2s.webm'; // 2 s, 60 frames, no sound: the picture is the clock
const RATE = 2;
const CUT = 'trunc.mkv'; // declares 3 s, but the data stops about halfway (the second half of the file is gone)

/** The file stops well before its declared end: reported as stopped, never as an end Loop or Autoplay acts on. */
async function earlyEnd(P, mode) {
  const acts = page(P, mode);
  P.play();
  let wrapped = false;
  let last = 0;
  J.assert(await P.until(() => {
    const t = P.time();
    if (t + 0.5 < last) wrapped = true;
    last = t;
    return acts.length || wrapped;
  }, 'the early end', 20000), 'never stopped');
  await P.until(() => false, 'settle', 500);
  J.assert(!wrapped, `${mode}: started over from the start (the early end read as the end of the file)`);
  J.assert(acts.length === 1 && acts[0].stopped && !acts[0].natural, `${mode}: ${JSON.stringify(acts)}`);
  J.assert(acts[0].at < P.duration - 0.5, `${mode}: stopped at ${acts[0].at} of ${P.duration} s`);
  J.assert(!P.playing(), `${mode}: paused`);
  J.assert(Math.abs(P.time() - acts[0].at) < 0.1, `${mode}: stays on the last frame (${P.time()} vs ${acts[0].at})`);
}

/**
 * An end decision that plays on (Compare's Loop, an A–B range from A to the end) seeks the decoder and plays it inside
 * the very tick that found the end. The whole clip is kept, so the seek steps back from memory: the pictures must
 * play on from `frame`, not jump to the last one and freeze there while the clock runs.
 */
async function playsOnFromMemory(P, frame) {
  P.player.setLoop(false);
  const ends = [];
  const shown = [];
  let count = 0;
  P.onTick = () => {
    if (P.player.shownCount === count) return;
    count = P.player.shownCount;
    if (ends.length) shown.push({ frame: P.frame(), y: P.shown.y });
  };
  P.onEnded = (info) => { ends.push(info); count = P.player.shownCount; P.player.seekFrame(frame); P.player.play(); };
  const refs = await P.refs();
  P.play();
  J.assert(await P.until(() => ends.length, 'the end', 20000), 'never reached the end');
  J.assert(P.logs.some((l) => /step back from memory/.test(l)), `not played on from memory: ${P.logs.slice(-5).join(' | ')}`);
  await P.until(() => shown.length > 10, 'playing on', 5000);
  const want = Array.from({ length: 11 }, (_, i) => frame + i);
  const got = shown.slice(0, want.length);
  assert.deepStrictEqual(got.map((s) => s.frame), want, 'frames shown after the end');
  assert.deepStrictEqual(got.map((s) => frames.match(s.y, refs, s.frame, P.fps).slot), want, 'pictures shown after the end');
  J.assert(ends.length === 1 && P.playing(), `${ends.length} ends, ${P.playing() ? 'playing' : 'paused'}`);
}

runJobs('engine frames: Autoplay at the end of the file', [
  ['onend/off', CLIP, async (P) => {
    const acts = page(P, 'off');
    P.setRate(RATE);
    P.play();
    J.assert(await P.until(() => acts.length, 'the end', 20000), 'never reached the end');
    await P.until(() => false, 'settle', 300);
    J.assert(acts.length === 1 && acts[0].action === 'stop' && acts[0].natural, `Off: ${JSON.stringify(acts)}`);
    J.assert(!P.playing(), 'Off: paused');
    J.assert(P.frame() === P.n - 1, `Off: on the last frame (${P.frame()} of ${P.n})`);
  }],
  ['onend/next', CLIP, async (P) => {
    const acts = page(P, 'next');
    P.setRate(RATE);
    P.play();
    J.assert(await P.until(() => acts.length, 'the end', 20000), 'never reached the end');
    await P.until(() => false, 'settle', 500);
    J.assert(acts.length === 1, `Play next: one report, got ${acts.length}`);
    J.assert(acts[0].action === 'next' && acts[0].natural && acts[0].ran > 1, `Play next: ${JSON.stringify(acts)}`);
    J.assert(!P.playing() && P.frame() === P.n - 1, 'Play next: paused on the last frame meanwhile');
  }],
  ['onend/next-seek-to-end', CLIP, async (P) => {
    // A seek to the very end while playing is not playback reaching it: no advance.
    const acts = page(P, 'next');
    P.setRate(RATE);
    P.play();
    await P.until(() => P.time() > 0.3, 'playing', 10000);
    P.seek(P.duration - 0.03);
    J.assert(await P.until(() => acts.length, 'the end', 20000), 'never reached the end');
    J.assert(acts[0].action === 'stop' && !acts[0].natural, `seek to the end: ${JSON.stringify(acts)}`);
  }],
  ['onend/next-step-and-end-key', CLIP, async (P) => {
    // Paused: End and frame steps at the end report nothing.
    const acts = page(P, 'next');
    P.end();
    await P.expectFrame(P.n - 1, 'End');
    P.step(1);
    await P.until(() => false, 'settle', 400);
    J.assert(acts.length === 0, `End / step: ${JSON.stringify(acts)}`);
    J.assert(!P.playing(), 'still paused');
  }],
  ['onend/next-stalled-feed', CLIP, async (P) => {
    // The feed stalls (no data, no end of file) and the clock runs past the declared end: the watchdog pauses and
    // reports an early stop, not "played into the end", so Play next in folder stays on this file.
    const acts = page(P, 'next');
    const p = P.player;
    P.stallReads = true;
    P.onTick = () => { for (const f of p.queue.splice(0)) p.release(f); p.eof = false; };
    const end = (p.startT || 0) + P.duration;
    p.play();
    p.now = () => end + 2;
    J.assert(await P.until(() => acts.length, 'the watchdog', 10000), 'the watchdog never paused');
    J.assert(acts[0].action === 'stopped' && !acts[0].natural, `stalled feed: ${JSON.stringify(acts)}`);
    J.assert(!P.playing(), 'paused');
    P.onTick = null;
  }],
  ['onend/early-end-next', CUT, (P) => earlyEnd(P, 'next')],
  ['onend/early-end-loop', CUT, (P) => earlyEnd(P, 'loop')],
  ['stop/decoder-fails-at-one-spot', CLIP, async (P) => {
    // The decoder fails at the same spot on every request: playback stops there with a report (the page's notice),
    // after a few tries, instead of a frozen picture that re-asks and logs on every tick.
    const acts = page(P, 'loop');
    P.play();
    J.assert(await P.until(() => P.time() > 0.5, 'playing', 10000), 'never played');
    P.failMore(() => true);
    const errors = () => P.logs.filter((x) => /worker more error/.test(x)).length;
    J.assert(await P.until(() => acts.length, 'the stop', 8000), `no report after ${errors()} decoder errors`);
    J.assert(acts.length === 1 && acts[0].stopped && !acts[0].natural, `report: ${JSON.stringify(acts)}`);
    J.assert(!P.playing(), 'paused');
    const n = errors();
    await P.until(() => false, 'settle', 1000);
    J.assert(n <= 5 && errors() === n, `the decoder is asked again and again (${n} errors, then ${errors()})`);
  }],
  ['onend/loop', CLIP, async (P) => {
    const acts = page(P, 'loop');
    P.setRate(RATE);
    P.play();
    let wrapped = false;
    let last = 0;
    J.assert(await P.until(() => { const t = P.time(); if (t + 0.5 < last) wrapped = true; last = t; return wrapped; }, 'a wrap', 20000), 'Loop: never started over');
    J.assert(acts.length === 0, `Loop: no end report (${JSON.stringify(acts)})`);
    J.assert(P.playing(), 'Loop: still playing');
  }],
  // Compare loops as one: no decoder loops on its own; at the clock's end the session seeks to 0 (SessionController onEnded).
  ['onend/compare-loop-from-memory', CLIP, (P) => playsOnFromMemory(P, 0), { virtualClock: true }],
  ['onend/range-from-memory', CLIP, (P) => playsOnFromMemory(P, 20), { virtualClock: true }],
  ['onend/ab-wins', CLIP, async (P) => {
    // A set (no B): the range is A..end; at the end it goes back to A, whatever Autoplay says.
    const ab = createAbMarks();
    ab.toggle('a', Math.round(1 * P.fps), P.fps);
    const acts = page(P, 'next', ab);
    J.assert(P.player.loop === false, 'the decoder does not loop while a range is set');
    P.setRate(RATE);
    P.seek(1.2);
    P.play();
    J.assert(await P.until(() => acts.length, 'the end', 20000), 'never reached the end');
    J.assert(acts[0].action === 'range' && acts[0].frame === 1, `A–B: ${JSON.stringify(acts)}`);
    J.assert(await P.until(() => P.playing() && P.time() >= 1 && P.time() < 1.6, 'back at A', 10000), `A–B: playing from A (t ${P.time().toFixed(2)})`);
  }],
]);
