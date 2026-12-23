'use strict';
// engine.stepFrame(±k) and paused time seeks land by presentation time on the WebAssembly decoder: every picture of
// a 15 -> 30 -> 60 fps clip (with and without B-frames) is reachable from a warm cache and after a forced cache miss,
// steps clamp at the first and the last picture (media/playback/pts-landing.ts), a hidden tab shows a step's own
// picture again, a picture's exact time is never clamped by a provisional frame rate, and a decoder replaced before a
// seek and its steps land resumes them on the same picture.
const assert = require('node:assert/strict');
const path = require('path');
const { open, checks, ROOT } = require('./harness');
const { ncc } = require('../lib/frames');
const { makeStepping } = require('../media/make_heavy_media');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');
const { spawnSync } = require('node:child_process');
const { exactFrameArgs } = require('../../src/exact_frame');

const c = checks('engine frames: PTS-ordered steps and paused landing');

/** How near a shown time is its picture's: under half the gap between the two nearest pictures of the clip under test. */
let near = 0.00025;

async function expectPicture(P, refs, index, what) {
  const p = P.player;
  const t = refs[index].t + (p.startT || 0);
  const settled = await P.until(() => p.seekTarget === null && Math.abs(p.shownT - t) < near, what, 6000);
  const at = refs.findIndex((r) => Math.abs(r.t + (p.startT || 0) - p.shownT) < near);
  assert.ok(settled, `${what}: expected picture ${index}, shown ${at} (${p.shownT})`);
  assert.ok(ncc(P.shown.y, refs[index]) > 0.98, `${what}: the picture on screen is not ffmpeg's picture ${index}`);
}

/** Nothing decoded past or kept before the shown picture: the next step has to decode. */
function forget(p) {
  for (const f of p.queue) p.release(f);
  p.queue = [];
  p.endSteps();
  p.eof = false;
}

async function seekTo(P, refs, index) {
  P.pause();
  P.player.seekTime(refs[index].t + 0.002);
  await expectPicture(P, refs, index, `seek to picture ${index}`);
}

async function steps(P, refs, from, deltas, cold) {
  await seekTo(P, refs, from);
  let at = from;
  for (const d of deltas) {
    if (cold) forget(P.player);
    P.player.stepFrame(d);
    at = Math.max(0, Math.min(refs.length - 1, at + d));
    await expectPicture(P, refs, at, `${cold ? 'cold' : 'warm'} step ${d > 0 ? '+' : ''}${d} to ${at}`);
  }
}

async function stepJourney(file) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const sixty = refs.findIndex((r) => r.t >= 2.5);
    const fifteen = refs.findIndex((r) => r.t >= 0.5);
    for (const cold of [true, false]) {
      await steps(P, refs, fifteen, [1, 1, 1, 1, -1, -1, -1, -1], cold);
      await steps(P, refs, sixty - 3, [1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1], cold);
      await steps(P, refs, sixty, [5, -5, -5, 5], cold);
      await steps(P, refs, 3, [-1, -1, -5], cold);
      await steps(P, refs, refs.length - 3, [1, 5, -1], cold);
    }
    // Notches while a step decodes add up: three forward from a forced miss land three pictures on.
    await seekTo(P, refs, sixty);
    forget(P.player);
    for (let i = 0; i < 3; i++) P.player.stepFrame(1);
    await expectPicture(P, refs, sixty + 3, 'three notches during one decode');
  } finally {
    P.close();
  }
}

/** The AVI demuxer resolves a seek just before keyframe 60 to keyframe 60 itself: a cold step back still leaves it. */
async function coldBackFromKeyframe(file) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    for (const from of [60, 61]) for (const d of [-1, -5, -70]) await steps(P, refs, from, [d], true);
  } finally {
    P.close();
  }
}

/** Hidden and shown again while a cold step decodes: the step still lands on its own picture. */
async function hiddenStep(file) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const sixty = refs.findIndex((r) => r.t >= 2.5);
    for (const d of [1, -1, 3, -3]) {
      await seekTo(P, refs, sixty);
      const p = P.player;
      forget(p);
      p.stepFrame(d);
      assert.ok(p.seekTarget !== null, 'a cold step under way');
      p.setHidden(true);
      // What hiding sets for a native decoder (its ffmpeg stops) or a decoder with pictures queued.
      p.resyncOnShow = true;
      await P.clock.advance(100);
      p.setHidden(false);
      await expectPicture(P, refs, sixty + d, `hidden and shown during a cold step ${d > 0 ? '+' : ''}${d}`);
    }
  } finally {
    P.close();
  }
}

/** Hidden and shown again before a step served from memory was drawn: the tab shows that step's picture. */
async function hiddenCachedStep(file) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const sixty = refs.findIndex((r) => r.t >= 2.5);
    for (const from of [sixty - 2, sixty]) {
      await seekTo(P, refs, from);
      const p = P.player;
      await P.until(() => p.queue.some((f) => f.t > p.shownT + 1e-4), 'a picture decoded ahead', 6000);
      p.stepFrame(1);
      assert.equal(p.seekTarget, null, 'a step served from memory');
      p.setHidden(true);
      await P.clock.advance(100);
      p.setHidden(false);
      await expectPicture(P, refs, from + 1, `hidden and shown before the step from ${from} was drawn`);
    }
  } finally {
    P.close();
  }
}

/** A picture's exact time is never pulled back by a provisional rate's end clamp: the last picture stays reachable. */
async function exactEnd(file) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const p = P.player;
    const last = refs.length - 1;
    P.pause();
    p.seekTime(0);
    await expectPicture(P, refs, 0, 'home');
    // The rate measured from the clip's 15 fps start, before its 60 fps end.
    p.fps = 15;
    p.seekTime(refs[last].t);
    await expectPicture(P, refs, last, 'the last picture at its own time under a provisional 15 fps');
  } finally {
    P.close();
  }
}

/** The playback core steps a real decoder by pictures, and a restart mid-step puts the next decoder on the same target. */
async function coreSteps(file) {
  const first = await open(file);
  const second = await open(file);
  const { createPlayer, clock } = globalThis.VpePlayback;
  try {
    const refs = await first.refs();
    const sixty = refs.findIndex((r) => r.t >= 2.5);
    let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: first.fps, maxFrame: refs.length - 1 });
    let seq = 0;
    const core = createPlayer({
      clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
      offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
      log() {},
    });
    const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
    core.on('intent', ({ frame }) => commit({ frame }, 'presentation'));
    const lands = async (P, index, what) => {
      const p = P.player;
      const t = refs[index].t + (p.startT || 0);
      await P.until(() => { core.tick(performance.now()); return p.seekTarget === null && Math.abs(p.shownT - t) < 0.00025; }, what, 8000);
      await expectPicture(P, refs, index, what);
    };
    commit({});
    core.addTile({ id: 'A' }, first.player);
    await lands(first, 0, 'opened');
    core.step(sixty);
    await lands(first, sixty, `+${sixty} to the 60 fps run`);
    for (const d of [1, 1, -1]) core.step(d);
    await lands(first, sixty + 1, '+1 +1 -1');
    assert.ok(Math.abs(core.committedOf('A').pts - refs[sixty + 1].t) < 0.00025, 'the committed picture');
    core.step(2);
    core.restartTile('A', second.player);
    await lands(second, sixty + 3, 'a restart mid-step lands the step on the new decoder');
    core.dispose();
  } finally {
    first.close();
    second.close();
  }
}

/** ffmpeg's pictures of `file` and the decoder's nominal rate. */
async function probe(file) {
  const P = await open(file);
  try {
    return { refs: await P.refs(), fps: P.fps };
  } finally {
    P.close();
  }
}

/**
 * Seek, Next, Next, Play through the playback core, the decoder replaced `when` (null: never) by a second one of the
 * same file. Returns the picture the moves came to rest on before Play (by its own time, and whether the pixels on
 * screen then were ffmpeg's picture there) and the picture the seek landed on, from the decoders' receipts.
 */
async function seekStepsPlay(file, refs, frame, when) {
  const { createPlayer, clock } = globalThis.VpePlayback;
  const opened = [await open(file)];
  if (when) opened.push(await open(file));
  const [first, second] = opened;
  let live = first;
  try {
    let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: first.fps, maxFrame: refs.length - 1 });
    let seq = 0;
    const core = createPlayer({
      clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
      offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
      log() {},
    });
    const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
    core.on('intent', ({ frame: f }) => commit({ frame: f }, 'presentation'));
    const at = (pts) => refs.findIndex((r) => Math.abs(r.t - pts) < 0.00025);
    let seekLanded = null;
    let rest = null;
    core.on('landed', ({ settled }) => {
      const pts = core.committedOf('A').pts;
      if (!settled) { seekLanded ??= at(pts); return; }
      if (rest) return;
      const index = at(pts);
      rest = { index, pixels: index >= 0 && ncc(live.shown.y, refs[index]) > 0.98, by: live };
    });
    const until = (fn, what) => live.until(() => { core.tick(performance.now()); return fn(); }, what, 10000);
    commit({});
    core.addTile({ id: 'A' }, first.player);
    assert.ok(await until(() => core.state().settled && !core.state().busy, 'opened'), 'opened');
    commit({ frame }, 'seek');
    core.step(1);
    core.step(1);
    commit({ playing: true }, 'play');
    if (when === 'at once') { live = second; core.restartTile('A', second.player); }
    if (when === 'once the seek landed') {
      assert.ok(await until(() => seekLanded !== null, 'the seek lands'), 'the seek lands');
      live = second;
      core.restartTile('A', second.player);
    }
    assert.ok(await until(() => rest && live.player.isPlaying(), 'resumes and plays'), `${when ?? 'uninterrupted'}: resumes and plays`);
    core.dispose();
    return { ...rest, seekLanded, replaced: rest.by === second };
  } finally {
    for (const P of opened) P.close();
  }
}

/**
 * A decoder replaced before Seek, Next, Next, Play lands: the new one rests on the same picture as the uninterrupted
 * run (by its own time and pixels), two pictures after the seek's, where labels have no picture and where two share one.
 */
async function resumeAfterReplacement(file) {
  const { refs, fps } = await probe(file);
  const label = (t) => Math.floor(t * fps + 1e-6);
  const fifteen = refs.findIndex((r) => r.t >= 0.5);
  const sixty = refs.findIndex((r) => r.t >= 2.5);
  // A label with no picture of its own (15 fps pictures take every other label): a seek forward to it lands on the
  // next picture, replaced or not.
  const missing = Math.round(refs[fifteen + 1].t * fps) + 1;
  const after = fifteen + 2;
  assert.equal(Math.round(refs[after].t * fps), missing + 1, `label ${missing} has no picture`);
  const at = [
    ['labels without pictures (15 fps)', label(refs[fifteen + 2].t), null],
    [`a label without a picture (${missing}, 15 fps)`, missing, after],
    ['two pictures to a label (60 fps)', label(refs[sixty + 7].t), null],
  ];
  for (const [where, frame, lands] of at) {
    const plain = await seekStepsPlay(file, refs, frame, null);
    assert.ok(plain.seekLanded >= 0 && plain.index === plain.seekLanded + 2, `${where}: uninterrupted, two pictures after the seek's`);
    if (lands !== null) assert.equal(plain.seekLanded, lands, `${where}: uninterrupted, the seek forward lands on the next picture`);
    assert.ok(plain.pixels, `${where}: uninterrupted, ffmpeg's picture ${plain.index} on screen`);
    for (const when of ['at once', 'once the seek landed']) {
      const got = await seekStepsPlay(file, refs, frame, when);
      assert.ok(got.replaced, `${where}, replaced ${when}: the new decoder confirmed it`);
      assert.equal(got.index, plain.index, `${where}, replaced ${when}: resumes on picture ${plain.index} (${refs[plain.index].t}), not ${got.index}`);
      assert.ok(got.pixels, `${where}, replaced ${when}: ffmpeg's picture ${got.index} on screen`);
    }
  }
}

/**
 * `script` drives the playback core on a decoder of `file` and its replacements: `seek(frame)`, `play()`, `rate(r)` and
 * `replace()`, all before any of it lands. Returns the picture the last landing confirmed (by its time, and whether the
 * pixels on screen then were ffmpeg's picture there) once the live decoder plays past `past` seconds.
 */
async function lastLanding(what, file, refs, past, replacements, script) {
  const { createPlayer, clock } = globalThis.VpePlayback;
  const opened = [await open(file)];
  for (let i = 0; i < replacements; i++) opened.push(await open(file));
  let live = opened[0];
  try {
    let rate = 1;
    let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: live.fps, maxFrame: refs.length - 1 });
    let seq = 0;
    const core = createPlayer({
      clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
      offsetOf: () => null, rateNow: () => rate, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
      log() {},
    });
    const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
    core.on('intent', ({ frame: f }) => commit({ frame: f }, 'presentation'));
    let last = null;
    core.on('landed', () => {
      const index = refs.findIndex((r) => Math.abs(r.t - core.committedOf('A').pts) < 0.00025);
      last = { index, pixels: index >= 0 && ncc(live.shown.y, refs[index]) > 0.98 };
    });
    const until = (fn, step) => live.until(() => { core.tick(performance.now()); return fn(); }, step, 10000);
    commit({});
    core.addTile({ id: 'A' }, live.player);
    assert.ok(await until(() => core.state().settled && !core.state().busy, 'opened'), 'opened');
    last = null;
    let next = 1;
    script({
      seek: (frame) => commit({ frame }, 'seek'),
      play: () => commit({ playing: true }, 'play'),
      rate: (r) => { rate = r; commit({}, 'prefs'); },
      replace: () => { live = opened[next++]; core.restartTile('A', live.player); },
    });
    assert.equal(next, opened.length, 'every replacement used');
    const ok = await until(() => last && live.player.isPlaying() && live.player.shownT - (live.player.startT || 0) > past, 'lands and plays on');
    assert.ok(ok, `${what}: lands and plays (${JSON.stringify({ last, playing: live.player.isPlaying(), state: core.state() })})`);
    core.dispose();
    return last;
  } finally {
    for (const P of opened) P.close();
  }
}

/**
 * Seek to a label without a picture (15 fps run), forward: it lands on the next picture whether the seek was held
 * behind another when Play came, and whatever speed change reached a replacement's playing seek on its way.
 */
async function forwardGapUnderPlay(file) {
  const { refs, fps } = await probe(file);
  const fifteen = refs.findIndex((r) => r.t >= 0.5);
  const missing = Math.round(refs[fifteen + 1].t * fps) + 1;
  const after = fifteen + 2;
  assert.equal(Math.round(refs[after].t * fps), missing + 1, `label ${missing} has no picture`);
  const early = Math.round(refs[3].t * fps);
  const cases = [
    [`Seek ${missing}, Play`, 0, (s) => { s.seek(missing); s.play(); }],
    [`Seek ${early}, Seek ${missing}, Play`, 0, (s) => { s.seek(early); s.seek(missing); s.play(); }],
    [`Seek ${early}, Seek ${missing}, Play, replace`, 1, (s) => { s.seek(early); s.seek(missing); s.play(); s.replace(); }],
    [`Seek ${missing}, Play, replace, replace`, 2, (s) => { s.seek(missing); s.play(); s.replace(); s.replace(); }],
    [`Seek ${missing}, Play, replace, rate 2x, replace`, 2, (s) => { s.seek(missing); s.play(); s.replace(); s.rate(2); s.replace(); }],
  ];
  for (const [what, replacements, script] of cases) {
    const got = await lastLanding(what, file, refs, refs[after].t + 0.2, replacements, script);
    assert.equal(got.index, after, `${what}: lands on picture ${after} (${refs[after].t}), not ${got.index} (${refs[got.index]?.t})`);
    assert.ok(got.pixels, `${what}: ffmpeg's picture ${after} on screen`);
  }
}

/**
 * Seek early, replace the decoder, then seek forward to a label without a picture while the replacement still opens
 * (its first picture held back from the core): paused and under Play, it lands on the next picture.
 */
async function forwardGapWhileReplacementOpens(file) {
  const { createPlayer, clock } = globalThis.VpePlayback;
  const { refs, fps } = await probe(file);
  const fifteen = refs.findIndex((r) => r.t >= 0.5);
  const missing = Math.round(refs[fifteen + 1].t * fps) + 1;
  const after = fifteen + 2;
  assert.equal(Math.round(refs[after].t * fps), missing + 1, `label ${missing} has no picture`);
  const early = Math.round(refs[3].t * fps);
  for (const play of [false, true]) {
    const what = `Seek ${early}, replace, Seek ${missing} while it opens${play ? ', Play' : ''}`;
    const first = await open(file);
    const second = await open(file);
    let live = first;
    try {
      let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: first.fps, maxFrame: refs.length - 1 });
      let seq = 0;
      const core = createPlayer({
        clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
        offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
        log() {},
      });
      const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
      core.on('intent', ({ frame: f }) => commit({ frame: f }, 'presentation'));
      let last = null;
      core.on('landed', () => {
        const index = refs.findIndex((r) => Math.abs(r.t - core.committedOf('A').pts) < 0.00025);
        last = { index, pixels: index >= 0 && ncc(live.shown.y, refs[index]) > 0.98 };
      });
      const until = (fn, step) => live.until(() => { core.tick(performance.now()); return fn(); }, step, 10000);
      commit({});
      core.addTile({ id: 'A' }, first.player);
      assert.ok(await until(() => core.state().settled && !core.state().busy, 'opened'), 'opened');
      const target = second.player;
      const opening = heldOpening(target);
      last = null;
      commit({ frame: early }, 'seek');
      live = second;
      core.restartTile('A', opening.port);
      core.tick(performance.now());
      commit({ frame: missing }, 'seek');
      if (play) commit({ playing: true }, 'play');
      core.tick(performance.now());
      opening.release();
      const ok = await until(
        () => last && last.index >= 0 && (play ? target.isPlaying() && target.shownT - (target.startT || 0) > refs[after].t + 0.2 : core.state().settled && !core.state().busy),
        'lands',
      );
      assert.ok(ok, `${what}: lands (${JSON.stringify({ last, state: core.state() })})`);
      if (play) {
        assert.equal(last.index, after, `${what}: plays from picture ${after} (${refs[after].t}), not ${last.index} (${refs[last.index]?.t})`);
      } else {
        assert.equal(last.index, after, `${what}: rests on picture ${after} (${refs[after].t}), not ${last.index} (${refs[last.index]?.t})`);
        assert.ok(last.pixels, `${what}: ffmpeg's picture ${after} on screen`);
      }
      core.dispose();
    } finally {
      first.close();
      second.close();
    }
  }
}

/**
 * The playback core on a decoder: `commands` are { seek: frame } | { step: k } | { rate: r }, sent at once or each after
 * the last landed. Returns the picture it rests on (its time) and every rate the decoder heard.
 */
async function navigate(P, commands, { settled = false, until }) {
  const { createPlayer, clock } = globalThis.VpePlayback;
  const p = P.player;
  let rate = 1;
  const rates = [];
  const setRate = p.setRate.bind(p);
  p.setRate = (r) => { rates.push(r); setRate(r); };
  let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: P.fps, maxFrame: 1e6 });
  let seq = 0;
  const core = createPlayer({
    clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null, rateNow: () => rate, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
    log() {},
  });
  const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
  core.on('intent', ({ frame }) => commit({ frame }, 'presentation'));
  const rest = () => until(() => { core.tick(clockNow()); const s = core.state(); return !s.busy && s.settled; });
  try {
    commit({});
    core.addTile({ id: 'A' }, p);
    await rest();
    for (const c of commands) {
      if ('seek' in c) commit({ frame: c.seek }, 'seek');
      else if ('step' in c) core.step(c.step);
      else { rate = c.rate; commit({}, 'prefs'); }
      if (settled) await rest();
    }
    await rest();
    return { t: p.shownT - (p.startT || 0), rates: rates.slice(rates.indexOf(2)) };
  } finally {
    core.dispose();
    p.setRate = setRate;
  }
}
const clockNow = () => performance.now();

/**
 * The same commands at once on the simulator's decoder (test/sim/fake-decoder.js) with the clip's pictures: 60 Hz
 * times, at 15, 30 and 60 fps a second each, three times, numbered at the real decoder's nominal rate.
 */
function simulate(refs, fps, commands) {
  const vc = createVirtualClock();
  const vfr = [0, 1, 2].flatMap((c) => [{ from: 180 * c, to: 180 * c + 59, every: 4 }, { from: 180 * c + 60, to: 180 * c + 119, every: 2 }]);
  const fac = createFakeDecoderFactory({ clock: vc, rng: () => 0, model: () => ({ fps: 60, frames: 540, vfr, gop: 60, seekBaseMs: 200 }) });
  const { createPlayer } = globalThis.VpePlayback;
  let rate = 1;
  let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps, maxFrame: 1e6 });
  let seq = 0;
  const core = createPlayer({
    clock: vc, targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f, offsetOf: () => null,
    rateNow: () => rate, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {}, log() {},
  });
  const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
  core.on('intent', ({ frame }) => commit({ frame }, 'presentation'));
  const d = fac({ id: 'A', name: 'vfr.mp4', fps: 60, frames: 540, width: 192, height: 108 }, null, {
    onFrame: (f) => core.onFrame('A', f), onEnded: (info) => core.onEnded('A', info), wake() {},
  });
  assert.deepEqual(d.timing.pics.map((x) => Math.round(x.t * 1e4)), refs.map((r) => Math.round(r.t * 1e4)), 'the same pictures');
  d.timing.fps = fps;
  d.timing.frames = 1e6;
  const run = (ms) => { for (let e = 0; e < ms; e += 10) { vc.advance(10); core.tick(vc.now()); } };
  commit({});
  core.addTile({ id: 'A' }, d);
  run(600);
  for (const c of commands) {
    if ('seek' in c) commit({ frame: c.seek }, 'seek');
    else if ('step' in c) core.step(c.step);
    else { rate = c.rate; commit({}, 'prefs'); }
  }
  run(3000);
  core.dispose();
  return d.shownT - d.timing.startT;
}

/**
 * Seek, a newer seek, Next Next Back and a rate change on a real decoder rest where one command at a time does: by the
 * picture's own time where two pictures share the decoder's nominal frame label, under the new rate only.
 */
async function interruptedSeek(file) {
  const quick = await open(file);
  const settled = await open(file);
  try {
    const refs = await quick.refs();
    const fps = quick.fps;
    const label = (t) => Math.floor(t * fps + 1e-6);
    // A target in the 60 fps run, where pictures outnumber the nominal frames.
    const sixty = refs.findIndex((r) => r.t >= 2.5);
    const cmds = [{ seek: label(refs[sixty - 30].t) }, { seek: label(refs[sixty + 6].t) }, { step: 1 }, { step: 1 }, { step: -1 }, { rate: 2 }];
    const until = (P) => (fn) => P.until(fn, 'rest', 15000);
    const one = await navigate(settled, cmds, { settled: true, until: until(settled) });
    const all = await navigate(quick, cmds, { until: until(quick) });
    const at = refs.findIndex((r) => Math.abs(r.t - one.t) < 0.00025);
    assert.ok(at > sixty, `one command at a time rests on a picture of the 60 fps run (${one.t})`);
    const shared = [at - 1, at + 1].filter((i) => refs[i] && label(refs[i].t) === label(refs[at].t));
    assert.ok(shared.length > 0, `picture ${at} shares its frame label ${label(refs[at].t)} at ${fps} fps`);
    assert.ok(Math.abs(all.t - refs[at].t) < 0.00025, `at once rests on picture ${at} (${refs[at].t}), not ${all.t}`);
    assert.ok(ncc(quick.shown.y, refs[at]) > 0.98, `the picture on screen is ffmpeg's picture ${at}`);
    assert.deepEqual([...new Set(all.rates)], [2], `no old rate after the change: ${all.rates.join(' ')}`);
    const sim = simulate(refs, fps, cmds);
    assert.ok(Math.abs(sim - refs[at].t) < 0.00025, `the simulator rests on picture ${at} too, not at ${sim}`);
  } finally {
    quick.close();
    settled.close();
  }
}

/** A paused seek to a picture's own time, also rounded to milliseconds or off by an ulp, shows that picture. */
async function anchoredLanding(file) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const p = P.player;
    for (const index of [refs.findIndex((r) => r.t >= 0.5) + 1, refs.findIndex((r) => r.t >= 2.5) + 1, refs.length - 1]) {
      const pts = refs[index].t;
      for (const [what, t] of [['exact', pts], ['ms rounded', Math.round(pts * 1000) / 1000], ['an ulp early', pts - 2 ** -50],
        ['between it and the next', index + 1 < refs.length ? (pts + refs[index + 1].t) / 2 : pts + 0.004]]) {
        P.pause();
        p.seekTime(0);
        await expectPicture(P, refs, 0, 'home');
        p.seekTime(t);
        await expectPicture(P, refs, index, `paused seek to picture ${index} (${what})`);
      }
    }
  } finally {
    P.close();
  }
}

/** The index of the picture at 0.400000 s of a clip whose next picture is `gap` seconds after it. */
function denseAt(refs, gap) {
  const a = refs.findIndex((r) => Math.abs(r.t - 0.4) < 2.5e-7);
  assert.ok(a > 2 && Math.abs(refs[a + 1].t - 0.4 - gap) < 2.5e-7, `pictures ${a} and ${a + 1} are ${gap * 1e6} microseconds apart`);
  return a;
}

/**
 * Two pictures `gap` seconds apart (0.400000 s and half a millisecond or a microsecond later): Next and Back show
 * each of them, on the decoder alone (cold and from memory) and through the playback core, and a paused seek to either
 * one's own time shows it.
 */
async function denseSteps(file, gap) {
  const P = await open(file, { virtualClock: true });
  try {
    near = gap / 4;
    const refs = await P.refs();
    const a = denseAt(refs, gap);
    for (const cold of [true, false]) {
      await steps(P, refs, a - 2, [1, 1, 1, 1, -1, -1, -1, -1], cold);
      await steps(P, refs, a - 1, [2, -2, 3, -1, -1], cold);
    }
    for (const index of [a, a + 1]) {
      P.pause();
      P.player.seekTime(0);
      await expectPicture(P, refs, 0, 'home');
      P.player.seekTime(refs[index].t);
      await expectPicture(P, refs, index, `paused seek to the own time of picture ${index}`);
      P.player.seekTime(refs[index].t);
      await expectPicture(P, refs, index, `the same seek again stays on picture ${index}`);
    }
  } finally {
    near = 0.00025;
    P.close();
  }
}

/** The playback core's Next and Back over the two pictures `gap` seconds apart: each step lands one picture on. */
async function denseCoreSteps(file, gap) {
  const P = await open(file);
  const { createPlayer, clock } = globalThis.VpePlayback;
  try {
    near = gap / 4;
    const refs = await P.refs();
    const a = denseAt(refs, gap);
    let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: P.fps, maxFrame: refs.length - 1 });
    let seq = 0;
    const core = createPlayer({
      clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
      offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
      log() {},
    });
    const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
    core.on('intent', ({ frame }) => commit({ frame }, 'presentation'));
    const rests = async (index, what) => {
      const p = P.player;
      const rested = await P.until(() => { core.tick(performance.now()); const s = core.state(); return !s.busy && s.settled && p.seekTarget === null; }, what, 8000);
      assert.ok(rested, `${what}: the playback core never rested (decoder settled: ${p.settled()}, next queued ${p.queue[0]?.t})`);
      await expectPicture(P, refs, index, what);
    };
    /** The page asks for another animation frame only while a tick says busy (media/page/UnifiedPage.ts frame). */
    const idleTicks = () => {
      let extra = 0;
      for (let i = 0; i < 72; i++) if (core.tick(performance.now() + i * (1000 / 60)).busy) extra++;
      return extra;
    };
    commit({});
    core.addTile({ id: 'A' }, P.player);
    await rests(0, 'opened');
    core.step(a - 2);
    await rests(a - 2, `+${a - 2}`);
    let at = a - 2;
    for (const d of [1, 1, 1, 1, -1, -1, -1, -1]) {
      core.step(d);
      at += d;
      await rests(at, `the core's step ${d > 0 ? '+' : ''}${d} to picture ${at}`);
      assert.ok(Math.abs(core.committedOf('A').pts - refs[at].t) < near, `the core's committed picture after the step to ${at}`);
      if (at === a || at === a + 1) {
        assert.equal(P.player.settled(), true, `paused on picture ${at}: the decoder is settled`);
        assert.equal(idleTicks(), 0, `paused and settled on picture ${at}: no further animation frame is asked for`);
      }
    }
    core.dispose();
  } finally {
    near = 0.00025;
    P.close();
  }
}

/**
 * The playback core over the real decoders `opened` of one clip, the tab as the page commits it (the session's end
 * pauses on the frame), counting frames at the first decoder's nominal rate. `seeks` records every seek the decoders
 * hear, as a frame number or (by time) in seconds.
 */
function coreOn(opened) {
  const { createPlayer, clock } = globalThis.VpePlayback;
  const first = opened[0].player;
  const r = { live: opened[0], ends: [], seeks: [] };
  let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: opened[0].fps, maxFrame: first.n - 1 });
  let seq = 0;
  const core = createPlayer({
    clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
    log() {},
  });
  r.core = core;
  r.commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
  r.tab = () => tab;
  core.on('intent', ({ frame }) => r.commit({ frame }, 'presentation'));
  core.on('ended', ({ info }) => { r.ends.push(info); r.commit({ playing: false }, 'play'); });
  for (const P of opened) {
    P.onEnded = (info) => { if (r.live === P) core.onEnded('A', info); };
    const p = P.player;
    let inFrame = false;
    const seekTime = p.seekTime.bind(p);
    p.seekTime = (t, ...a) => { if (!inFrame && r.live === P) r.seeks.push(`${t} s`); return seekTime(t, ...a); };
    const seekFrame = p.seekFrame.bind(p);
    p.seekFrame = (f, ...a) => {
      if (r.live === P) r.seeks.push(f);
      inFrame = true;
      try { return seekFrame(f, ...a); } finally { inFrame = false; }
    };
  }
  r.until = (fn, what, ms = 10000) => r.live.until(() => { core.tick(performance.now()); return fn(); }, what, ms);
  r.settled = () => { const s = core.state(); return s.settled && !s.busy && r.live.player.seekTarget === null; };
  r.replace = (P) => { r.live = P; core.restartTile('A', P.player); };
  r.commit({});
  core.addTile({ id: 'A' }, first);
  return r;
}

/** The index in `refs` of the picture `P` shows, by its own time (-1: none of them). */
const shownIndex = (P, refs) => refs.findIndex((x) => Math.abs(x.t + (P.player.startT || 0) - P.player.shownT) < 0.00025);

/**
 * The last frame number names the clip's last two pictures (its 60 fps run): Play on the first of them plays on to the
 * second, and only on the second (stepped onto it, or after a natural end) starts over at 0.
 */
async function playOnLastNumber(file) {
  for (const how of ['paused on the first of them', 'stepped onto the second', 'a natural end on the second']) {
    const P = await open(file);
    try {
      const refs = await P.refs();
      const p = P.player;
      const last = refs.length - 1;
      const label = (i) => p.frameAt(refs[i].t + (p.startT || 0));
      assert.deepEqual([label(last - 2), label(last - 1), label(last)], [p.n - 2, p.n - 1, p.n - 1], 'two pictures under the last number');
      const r = coreOn([P]);
      assert.ok(await r.until(r.settled, 'opened'), 'opened');
      if (how.startsWith('a natural end')) {
        r.commit({ frame: label(last - 20) }, 'seek');
        assert.ok(await r.until(r.settled, 'rests near the end'), 'rests near the end');
        r.commit({ playing: true }, 'play');
        assert.ok(await r.until(() => r.ends.length === 1, 'the natural end'), 'ends');
      } else {
        r.commit({ frame: label(last - 4) }, 'seek');
        assert.ok(await r.until(r.settled, 'rests near the end'), 'rests near the end');
        const to = how.startsWith('paused') ? last - 1 : last;
        r.core.step(to - shownIndex(P, refs));
        assert.ok(await r.until(() => r.settled() && shownIndex(P, refs) === to, `steps to ${to}`), `steps to ${to}`);
      }
      const at = shownIndex(P, refs);
      assert.equal(at, how.startsWith('paused') ? last - 1 : last, `${how}: rests on ${at}`);
      assert.ok(ncc(P.shown.y, refs[at]) > 0.98, `${how}: ffmpeg's picture ${at} on screen`);
      if (at < last) assert.ok(await r.until(() => p.portFacts().laterPicture, 'the last picture decoded'), `${how}: a later picture is known`);
      else assert.equal(p.portFacts().laterPicture, false, `${how}: no later picture is known`);
      const from = r.seeks.length;
      const ends = r.ends.length;
      r.commit({ playing: true }, 'play');
      if (at < last) {
        assert.ok(await r.until(() => r.ends.length > ends, 'plays on to the end'), `${how}: plays on and ends`);
        assert.deepEqual(r.seeks.slice(from), [], `${how}: Play moved nowhere`);
        assert.equal(shownIndex(P, refs), last, `${how}: played on to the last picture`);
        assert.ok(ncc(P.shown.y, refs[last]) > 0.98, `${how}: ffmpeg's last picture on screen`);
      } else {
        assert.ok(await r.until(() => p.isPlaying() && r.seeks.length > from, 'starts over'), `${how}: starts over`);
        assert.deepEqual(r.seeks.slice(from), [0], `${how}: one seek, to 0`);
      }
      r.core.dispose();
    } finally {
      P.close();
    }
  }
}

/**
 * Play, then Pause on the first of two pictures under one number (the 60 fps run, its second on the number's
 * midpoint), then the decoder replaced for the same clip: the new one rests on that picture, not on its sibling.
 */
async function replaceAfterPlay(file) {
  const opened = [await open(file), await open(file)];
  const [P, Q] = opened;
  try {
    const refs = await P.refs();
    const p = P.player;
    const label = (i) => p.frameAt(refs[i].t + (p.startT || 0));
    const firstOfPair = (i) => i >= 0 && i + 1 < refs.length && label(i) === label(i + 1);
    const sixty = refs.findIndex((x) => x.t >= 2.5);
    assert.ok(firstOfPair(sixty) || firstOfPair(sixty + 1), 'the 60 fps run gives a number two pictures');
    const r = coreOn(opened);
    assert.ok(await r.until(r.settled, 'opened'), 'opened');
    let at = -1;
    for (let attempt = 0; attempt < 8 && !firstOfPair(at); attempt++) {
      r.commit({ frame: label(sixty - 4) }, 'seek');
      assert.ok(await r.until(r.settled, 'rests before the run'), 'rests before the run');
      r.commit({ playing: true }, 'play');
      assert.ok(await r.until(() => p.isPlaying() && firstOfPair(shownIndex(P, refs)) && shownIndex(P, refs) > sixty, 'plays into the run'), 'plays into the run');
      r.commit({ playing: false }, 'play');
      assert.ok(await r.until(r.settled, 'paused'), 'paused');
      at = shownIndex(P, refs);
    }
    assert.ok(firstOfPair(at), `paused on the first of a pair: ${at}`);
    assert.equal(r.core.committedOf('A'), null, 'no landing confirmed the paused picture');
    r.replace(Q);
    assert.ok(await r.until(() => r.settled() && Q.player.shownT !== null && shownIndex(Q, refs) >= 0, 'the replacement rests'), 'the replacement rests');
    assert.equal(shownIndex(Q, refs), at, `the replacement rests on picture ${at} (${refs[at].t}), not ${shownIndex(Q, refs)}`);
    assert.ok(ncc(Q.shown.y, refs[at]) > 0.98, `ffmpeg's picture ${at} on screen`);
    assert.equal(Q.player.isPlaying(), false, 'still paused');
    r.core.dispose();
  } finally {
    for (const X of opened) X.close();
  }
}

/** `player` as the core sees it while it opens: it shows no picture until release(). */
function heldOpening(player) {
  let held = true;
  const port = new Proxy(player, {
    get(t, k) {
      if (k === 'portFacts') return () => ({ ...t.portFacts(), ...(held ? { presented: false } : {}) });
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return { port, release() { held = false; } };
}

/**
 * Seek onto the clip's last picture, back one onto its sibling under the same last number, at rest (the core ticks no
 * more, as the page's), replaced, Play while the new decoder opens: it plays on from the sibling to the last picture.
 * On the last picture itself it starts over at 0.
 */
async function replaceOnLastNumber(file) {
  for (const [back, idleMs] of [[-1, 0], [-1, 100], [0, 0]]) {
    const what = `${back ? 'one back from' : 'on'} the last picture, ${idleMs} ms at rest`;
    const opened = [await open(file), await open(file)];
    const [P, Q] = opened;
    try {
      const refs = await P.refs();
      const p = P.player;
      const last = refs.length - 1;
      const label = (i) => p.frameAt(refs[i].t + (p.startT || 0));
      assert.deepEqual([label(last - 1), label(last)], [p.n - 1, p.n - 1], 'two pictures under the last number');
      const r = coreOn(opened);
      const rests = async (i) => assert.ok(await r.until(() => r.settled() && shownIndex(P, refs) === i, `rests on ${i}`), `${what}: rests on ${i}`);
      await rests(0);
      r.core.step(last);
      await rests(last);
      if (back) {
        r.core.step(back);
        await rests(last + back);
      }
      const at = last + back;
      assert.equal(r.tab().frame, p.n - 1, `${what}: the tab is on the last number`);
      assert.equal(p.portFacts().laterPicture, back < 0, `${what}: the retired decoder knows whether a picture follows`);
      await new Promise((done) => setTimeout(done, idleMs));
      const landed = [];
      r.core.on('landed', () => landed.push(refs.findIndex((x) => Math.abs(x.t - r.core.committedOf('A').pts) < 0.00025)));
      const opening = heldOpening(Q.player);
      r.replace({ ...Q, player: opening.port });
      r.live = Q;
      const from = r.seeks.length;
      r.commit({ playing: true }, 'play');
      assert.equal(r.seeks.length, from, `${what}: Play came while the replacement opened`);
      opening.release();
      if (back) {
        assert.ok(await r.until(() => r.ends.length === 1, 'plays to the end'), `${what}: plays to the end`);
        assert.deepEqual([landed, shownIndex(Q, refs)], [[at], last], `${what}: resumes on ${at} and plays on to ${last}`);
        assert.ok(ncc(Q.shown.y, refs[last]) > 0.98, `${what}: ffmpeg's last picture on screen`);
      } else {
        assert.ok(await r.until(() => Q.player.isPlaying() && landed.length > 0, 'starts over'), `${what}: starts over`);
        assert.deepEqual(landed, [0], `${what}: starts over at 0`);
      }
      r.core.dispose();
    } finally {
      for (const X of opened) X.close();
    }
  }
}

/**
 * At rest one back from the clip's last picture, replaced, Play while the new decoder opens: the new decoder puts the
 * paused picture on screen first, then the last one. Every 16 ms display tick finds all the decoder had to give, so
 * both pictures wait for the first draw and a clock already running by then would pass over the paused one.
 */
async function replacementShowsPausedPicture(file) {
  const opened = [await open(file, { virtualClock: true }), await open(file, { virtualClock: true })];
  const [P, Q] = opened;
  try {
    const refs = await P.refs();
    const last = refs.length - 1;
    const r = coreOn(opened);
    const rests = async (i) => assert.ok(await r.until(() => r.settled() && shownIndex(P, refs) === i, `rests on ${i}`), `rests on ${i}`);
    await rests(0);
    r.core.step(last);
    await rests(last);
    r.core.step(-1);
    await rests(last - 1);
    const opening = heldOpening(Q.player);
    r.replace({ ...Q, player: opening.port });
    r.live = Q;
    const q = Q.player;
    const decoderIdle = async () => {
      for (let ms = 0; ms < 5000 && (q.seekTarget !== null || (q.requesting && !q.eof)); ms++) await new Promise((done) => setTimeout(done, 1));
    };
    // Read ahead to the end first: a picture still on its way would be served from memory, not decoded for the seek.
    await decoderIdle();
    forget(q);
    const shown = [];
    q.onPresented(({ pts }) => {
      const index = refs.findIndex((x) => Math.abs(x.t + (q.startT || 0) - pts) < near);
      shown.push({ index, t: refs[index]?.t, playing: q.isPlaying(), pixels: index >= 0 && ncc(Q.shown.y, refs[index]) > 0.98 });
    });
    r.commit({ playing: true }, 'play');
    assert.deepEqual(shown, [], 'Play came while the replacement opened');
    opening.release();
    for (let ticks = 0; ticks < 250 && !r.ends.length; ticks++) {
      await Q.clock.advance(16);
      r.core.tick(performance.now());
      await decoderIdle();
    }
    assert.equal(r.ends.length, 1, 'plays to the end');
    assert.deepEqual(shown, [
      { index: last - 1, t: refs[last - 1].t, playing: false, pixels: true },
      { index: last, t: refs[last].t, playing: true, pixels: true },
    ], 'every picture the replacement put on screen, in order');
    r.core.dispose();
  } finally {
    for (const X of opened) X.close();
  }
}

/**
 * The time of the picture the host's exact-frame arguments (src/ts/exact_frame.ts) make ffmpeg select for time `t`:
 * the last picture `select` keeps, which `reverse` then puts first.
 */
function exactPictureTime(file, t) {
  const a = exactFrameArgs(file, t);
  const vf = a[a.indexOf('-vf') + 1];
  const head = a.slice(0, a.indexOf('-frames:v'));
  head[head.indexOf('error')] = 'info';
  const r = spawnSync(process.env.VPE_FFMPEG || 'ffmpeg', [...head, '-vf', `${vf.slice(0, vf.indexOf(')') + 1)},showinfo`, '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true });
  const kept = [...String(r.stderr).matchAll(/pts_time:([\d.]+)/g)].at(-1);
  assert.ok(kept, `ffmpeg selected a picture for ${t} s: ${String(r.stderr).slice(-200)}`);
  return (a.includes('-ss') ? Number(a[a.indexOf('-ss') + 1]) : 0) + Number(kept[1]);
}

/**
 * Characterization of the host's exact frame on dense VFR: it adds 500 microseconds to the asked time and cuts it to
 * four decimals, so of two pictures less than that apart the later one answers for both.
 */
async function exactFrameOfDensePictures(file, gap) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const a = denseAt(refs, gap);
    const answered = (i) => exactPictureTime(file, refs[i].t);
    const at = (t) => refs.findIndex((r) => Math.abs(r.t - t) < gap / 4);
    assert.deepEqual([a - 1, a + 2].map((i) => at(answered(i))), [a - 1, a + 2], 'a picture with no near neighbour answers for itself');
    assert.equal(at(answered(a + 1)), a + 1, 'the later of the two answers for itself');
    assert.equal(at(answered(a)), a + 1, 'the later of the two also answers for the earlier one');
  } finally {
    P.close();
  }
}

/**
 * Notches quicker than the decoder through the playback core, from a cold and a warm cache: every burst is one landing
 * on exactly the picture the notches add up to, and a burst within the GOP on its way is one seek.
 */
async function quickNotches(file, gap) {
  const P = await open(file);
  try {
    if (gap) near = gap / 4;
    const refs = await P.refs();
    const p = P.player;
    const r = coreOn([P]);
    const landings = [];
    r.core.on('landed', ({ receipt }) => landings.push(refs.findIndex((x) => Math.abs(x.t + (p.startT || 0) - receipt.pts) < near)));
    assert.ok(await r.until(r.settled, 'opened'), 'opened');
    const start = gap ? denseAt(refs, gap) + 3 : refs.findIndex((x) => x.t >= 2.5);
    r.core.step(start);
    assert.ok(await r.until(r.settled, 'the start'), 'the start');
    let at = start;
    const cases = [
      ['five back', [-1, -1, -1, -1, -1], true, 1], ['five on', [1, 1, 1, 1, 1], true, 1],
      ['three back, one on', [-1, -1, -1, 1], true, 1], ['five back from memory', [-1, -1, -1, -1, -1], false, 0],
      ['two on, three back', [1, 1, -1, -1, -1], false, 0],
    ];
    for (const [what, by, cold, seeks] of cases) {
      if (cold) forget(p);
      const { gen } = p;
      landings.length = 0;
      for (const d of by) r.core.step(d);
      at += by.reduce((n, d) => n + d, 0);
      assert.ok(await r.until(r.settled, what), `${what}: settles`);
      await expectPicture(P, refs, at, what);
      const legs = by.filter((d, i) => i === 0 || Math.sign(d) !== Math.sign(by[i - 1])).length;
      assert.deepEqual([landings.length, landings.at(-1)], [legs, at], `${what}: one landing each way`);
      assert.equal(p.gen - gen, seeks, `${what}: decodes started`);
    }
    r.core.dispose();
  } finally {
    near = 0.00025;
    P.close();
  }
}

(async () => {
  const { vfr, vfrB, dense, micro } = makeStepping();
  for (const [apart, file, gap] of [['half a millisecond', dense, 0.0005], ['a microsecond', micro, 0.000001]]) {
    await c.run(`the host's exact frame of two pictures ${apart} apart (characterization)`, () => exactFrameOfDensePictures(file, gap));
  }
  for (const [apart, file, gap] of [['half a millisecond', dense, 0.0005], ['a microsecond', micro, 0.000001]]) {
    await c.run(`two pictures ${apart} apart, steps and paused seeks: VFR H.264`, () => denseSteps(file, gap));
    await c.run(`two pictures ${apart} apart through the playback core: VFR H.264`, () => denseCoreSteps(file, gap));
    await c.run(`two pictures ${apart} apart, notches quicker than the decoder: VFR H.264`, () => quickNotches(file, gap));
  }
  const xvid = path.join(ROOT, 'test', 'media', 'cases', 's_xvid.avi');
  for (const [name, file] of [['VFR H.264', vfr], ['VFR H.264 with B-frames', vfrB], ['MPEG-4 Part 2', xvid]]) {
    await c.run(`exact steps: ${name}`, () => stepJourney(file));
    await c.run(`anchored paused landing: ${name}`, () => anchoredLanding(file));
    await c.run(`hide and show during a cold step: ${name}`, () => hiddenStep(file));
    await c.run(`hide and show before a step from memory is drawn: ${name}`, () => hiddenCachedStep(file));
    await c.run(`playback core steps and restart: ${name}`, () => coreSteps(file));
    await c.run(`notches quicker than the decoder: ${name}`, () => quickNotches(file));
  }
  await c.run('a decoder replaced before Seek, Next, Next, Play lands: VFR H.264 with B-frames', () => resumeAfterReplacement(vfrB));
  await c.run('a forward seek to a label without a picture, held or replaced under Play: VFR H.264 with B-frames', () => forwardGapUnderPlay(vfrB));
  await c.run('a forward seek to a label without a picture while a replacement opens: VFR H.264 with B-frames', () => forwardGapWhileReplacementOpens(vfrB));
  await c.run('an interrupted seek with steps and a rate change: VFR H.264', () => interruptedSeek(vfr));
  await c.run('cold step back from a keyframe the demuxer seeks to: MPEG-4 Part 2', () => coldBackFromKeyframe(xvid));
  await c.run('an exact time at the end under a provisional rate: VFR H.264', () => exactEnd(vfr));
  await c.run('Play on the first of two pictures under the last number plays on, on the second starts over: VFR H.264', () => playOnLastNumber(vfr));
  await c.run('Play, Pause on the first of two pictures under one number, replaced: the same picture: VFR H.264', () => replaceAfterPlay(vfr));
  await c.run('Back onto the first of two pictures under the last number, at rest, replaced, Play while it opens: plays on: VFR H.264', () => replaceOnLastNumber(vfr));
  await c.run('one back from the last picture, replaced, Play while it opens: the paused picture is on screen before the last: VFR H.264', () => replacementShowsPausedPicture(vfr));
  await c.done();
})();
