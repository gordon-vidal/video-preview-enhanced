'use strict';
// engine.stepFrame(±k) and paused time seeks land by presentation time on the WebAssembly decoder: every picture of
// a 15 -> 30 -> 60 fps clip (with and without B-frames) is reachable from a warm cache and after a forced cache miss,
// and steps clamp at the first and the last picture (media/playback/pts-landing.ts).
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
  }
  await c.run('cold step back from a keyframe the demuxer seeks to: MPEG-4 Part 2', () => coldBackFromKeyframe(xvid));
  await c.done();
})();
