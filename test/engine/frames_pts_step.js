'use strict';
// engine.stepFrame(±k) and paused time seeks land by presentation time on the WebAssembly decoder: every picture of
// a 15 -> 30 -> 60 fps clip (with and without B-frames) is reachable from a warm cache and after a forced cache miss,
// steps clamp at the first and the last picture (media/playback/pts-landing.ts), a hidden tab shows a step's own
// picture again, and a picture's exact time is never clamped by a provisional frame rate.
const assert = require('node:assert/strict');
const path = require('path');
const { open, checks, ROOT } = require('./harness');
const { ncc } = require('../lib/frames');
const { makeStepping } = require('../media/make_heavy_media');

const c = checks('engine frames: PTS-ordered steps and paused landing');

async function expectPicture(P, refs, index, what) {
  const p = P.player;
  const t = refs[index].t + (p.startT || 0);
  const settled = await P.until(() => p.seekTarget === null && Math.abs(p.shownT - t) < 0.00025, what, 6000);
  const at = refs.findIndex((r) => Math.abs(r.t + (p.startT || 0) - p.shownT) < 0.00025);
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

(async () => {
  const { vfr, vfrB } = makeStepping();
  const xvid = path.join(ROOT, 'test', 'media', 'cases', 's_xvid.avi');
  for (const [name, file] of [['VFR H.264', vfr], ['VFR H.264 with B-frames', vfrB], ['MPEG-4 Part 2', xvid]]) {
    await c.run(`exact steps: ${name}`, () => stepJourney(file));
    await c.run(`anchored paused landing: ${name}`, () => anchoredLanding(file));
    await c.run(`hide and show during a cold step: ${name}`, () => hiddenStep(file));
    await c.run(`hide and show before a step from memory is drawn: ${name}`, () => hiddenCachedStep(file));
    await c.run(`playback core steps and restart: ${name}`, () => coreSteps(file));
  }
  await c.run('cold step back from a keyframe the demuxer seeks to: MPEG-4 Part 2', () => coldBackFromKeyframe(xvid));
  await c.run('an exact time at the end under a provisional rate: VFR H.264', () => exactEnd(vfr));
  await c.done();
})();
