'use strict';

const assert = require('node:assert/strict');
const { open, checks, installWebCodecs } = require('./harness');
const { execFileSync } = require('child_process');
const { ffTool, ncc } = require('../lib/frames');
const { makeStepping, makeLarge } = require('../media/make_heavy_media');

const SEED = Number(process.env.VPE_FUZZ_SEED) || 20261124;
const c = checks(`engine chaos (seed ${SEED})`);

function checkBudget(P) {
  const p = P.player;
  const bytes = p.queuedBytes();
  const kept = p.frames ? p.frames.stats() : { bytes: 0, budgetBytes: 0 };
  assert.ok(Number.isFinite(bytes) && Number.isFinite(kept.bytes), `frame sizes are numbers: ${bytes}, ${kept.bytes}`);
  assert.ok(kept.bytes <= kept.budgetBytes, `kept pictures exceeded their budget: ${kept.bytes} of ${kept.budgetBytes}`);
  // An in-flight WASM decode batch can push a queue over the read-ahead threshold.
  assert.ok(bytes + kept.bytes <= 2 * p.budget(), `frame buffers exceeded the batch allowance: ${bytes + kept.bytes}`);
}

async function expectPicture(P, refs, index, action) {
  const p = P.player;
  assert.ok(index >= 0, action + ': shown PTS missing from FFmpeg reference');
  const t = refs[index].t + (p.startT || 0);
  const settled = await P.until(() => p.seekTarget === null && Math.abs(p.shownT - t) < 0.00025, action, 4000);
  assert.ok(settled, `${action}: frame ${index}, expected PTS ${t}, shown ${p.shownT}`);
  assert.ok(ncc(P.shown.y, refs[index]) > 0.98, `${action}: picture disagrees with FFmpeg at ${t}`);
  checkBudget(P);
}

function checkKeyframes(file) {
  const json = execFileSync(ffTool(undefined, 'ffprobe'), [
    '-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
    '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', file,
  ], { windowsHide: true });
  const times = JSON.parse(json).frames.map((frame) => Number(frame.best_effort_timestamp_time));
  assert.deepEqual(times, [0, 10, 20], 'expected closed 10-second GOPs');
}

async function fuzz(file, vfr, { step = true, loop = true } = {}) {
  if (!vfr) checkKeyframes(file);
  let state = SEED;
  const pick = (n) => Math.floor(((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const gaps = new Set(refs.slice(1).map((r, i) => Math.round(1000 * (r.t - refs[i].t))));
    assert.ok(refs.every((r, i) => Number.isFinite(r.t) && (!i || refs[i - 1].t < r.t)));
    if (vfr) assert.ok([17, 33, 67].every((ms) => gaps.has(ms)), 'fixture must have 15/30/60 fps cadences');
    const { ab } = P;
    let wraps = 0;
    P.onWrap = () => { wraps++; };
    const jump = async (index, action) => {
      P.pause();
      P.seek(refs[index].t + 0.002);
      await expectPicture(P, refs, index, action);
    };
    for (let burst = 0; burst < 12; burst++) {
      // Alternate between opposite ends. For the long GOP, exercise both sides of the 10 s keyframe.
      const end = Math.floor(refs.length / 4);
      let index = (burst % 2 ? refs.length - end - 12 : 8) + pick(end);
      P.setRate([0.5, 1, 1.5, 2][pick(4)]);
      await jump(index, `burst ${burst} seek`);
      for (const direction of pick(2) ? [-1, 1] : [1, -1]) {
        const steps = 2 + pick(4);
        for (let i = 0; step && i < steps; i++) {
          const previous = P.player.shownT;
          P.step(direction);
          index += direction;
          await expectPicture(P, refs, index, `burst ${burst} step ${direction} #${i}`);
          assert.ok(direction * (P.player.shownT - previous) > 0, 'step went in the wrong direction');
        }
      }
      if (loop && burst % 3 === 0) {
        const p = P.player;
        const a = P.frame();
        ab.set('a', a / P.fps, a, p.rel(p.shownT));
        await jump(index + 4, 'seek B');
        const b = P.frame();
        assert.ok(b > a, 'A-B marks must span distinct timeline frames');
        ab.set('b', b / P.fps, b, p.rel(p.shownT));
        await jump(index + 2, 'inside A-B range');
        const before = wraps;
        P.play();
        assert.ok(await P.until(() => wraps > before, 'A-B wraps', 4000), 'A-B did not wrap');
        P.pause();
        assert.ok(await P.until(() => p.seekTarget === null && P.frame() === a, 'A-B wraps to A', 4000),
          `A-B wraps to frame ${a}, shown ${P.frame()}`);
        const pts = p.rel(p.shownT);
        const landed = refs.findIndex((ref) => Math.abs(ref.t - pts) < 0.00025);
        await expectPicture(P, refs, landed, 'A-B restart picture');
        ab.set('b', b / P.fps, b);
        ab.set('a', a / P.fps, a);
        P.play();
        assert.ok(await P.until(() => P.player.shownT > refs[index + 4].t, 'cleared A-B range', 4000));
        P.pause();
        assert.equal(wraps, before + 1, 'loop wrapped after clearing markers');
      }
    }
    assert.deepEqual(P.logs.filter((line) => /tick error|worker error|engine start failed/.test(line)), []);
  } finally {
    P.close();
  }
}

async function exactVfrSteps(file, direction) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const index = refs.findIndex((r) => r.t >= 2.083);
    const start = index - 5;
    P.seek(refs[start].t + 0.002);
    await expectPicture(P, refs, start, 'seek into 60 fps section');
    for (let i = start + 1; i <= index; i++) {
      P.step(1);
      await expectPicture(P, refs, i, 'warm the dense VFR back cache');
    }
    P.step(direction);
    await expectPicture(P, refs, index + direction, 'one VFR picture');
  } finally {
    P.close();
  }
}

/** After a seek from far away, steps count pictures in the 15 and the 60 fps stretch: +1, -1, -1, +5, -5, reversed. */
async function vfrStepsBySeek(file) {
  const P = await open(file, { virtualClock: true });
  try {
    const refs = await P.refs();
    const slow = refs.findIndex((r, k) => k >= 13 && refs[k + 1].t - r.t > 0.06);
    const dense = refs.findIndex((r) => r.t >= 2.083);
    for (const at of [slow, dense]) {
      P.seek(refs[refs.length - 2].t + 0.002);
      await expectPicture(P, refs, refs.length - 2, 'seek far away');
      P.seek(refs[at].t + 0.002);
      await expectPicture(P, refs, at, `seek to picture ${at}`);
      let i = at;
      for (const d of [1, -1, -1, 5, -5, 1]) {
        P.step(d);
        i += d;
        await expectPicture(P, refs, i, `step ${d} onto picture ${i}`);
      }
    }
    P.seek(0);
    await expectPicture(P, refs, 0, 'the first picture');
    P.step(-1);
    await expectPicture(P, refs, 0, 'no step before the first picture');
  } finally {
    P.close();
  }
}

/** Steps decoded again from a keyframe: +5 from the second-to-last picture (end of file known or not), -5 across a keyframe. */
async function coldVfrSteps(vfr, vfrShortGop) {
  for (const cold of [false, true]) {
    const P = await open(vfr, { virtualClock: true });
    try {
      const p = P.player;
      const refs = await P.refs();
      const n = refs.length - 2;
      P.seek(refs[n].t + 0.002);
      await expectPicture(P, refs, n, 'seek to the second-to-last picture');
      if (cold) {
        for (const x of p.queue.filter((q) => q.t > p.shownT + 1e-4)) p.release(x);
        p.queue = p.queue.filter((q) => q.t <= p.shownT + 1e-4);
        p.eof = false;
      }
      P.step(5);
      await expectPicture(P, refs, n + 1, `+5 onto the last picture, ${cold ? 'cold' : 'end known'}`);
      assert.equal(p.shownStale, false, 'the last picture is drawn');
    } finally {
      P.close();
    }
  }
  const P = await open(vfrShortGop, { virtualClock: true });
  try {
    const refs = await P.refs();
    P.seek(refs[13].t + 0.002);
    await expectPicture(P, refs, 13, 'seek to 15 fps picture 13');
    P.player.frames = null;
    P.step(-5);
    await expectPicture(P, refs, 8, 'cold -5 across the keyframe at picture 10');
    P.seekFrame(206);
    await expectPicture(P, refs, 223, 'nominal 206 on picture 223');
    await P.until(() => !P.held(), 'landed', 4000);
    const p = P.player;
    const stepFrame = p.stepFrame.bind(p);
    let steps = 0;
    p.stepFrame = (...a) => { steps++; return stepFrame(...a); };
    const before = P.logs.length;
    P.step(-5);
    await expectPicture(P, refs, 218, '-5 with 3 of its 5 pictures kept');
    assert.ok(await P.until(() => !P.held(), '-5 acknowledged', 4000), '-5 never acknowledged');
    const seeks = P.logs.slice(before).filter((line) => /^seek to /.test(line));
    assert.deepEqual([steps, seeks.length], [1, 2], `one step, its seek, one seek further back: ${seeks.join('; ')}`);
  } finally {
    P.close();
  }
}

/** Steps from memory hidden and shown (through the queue and the port) before they are drawn: still the step. */
async function vfrStepsAcrossHide(vfrShortGop) {
  const P = await open(vfrShortGop, { virtualClock: true });
  try {
    const p = P.player;
    const refs = await P.refs();
    const at = (i) => refs[i].t + (p.startT || 0);
    for (const d of [1, -1, 2, -2]) {
      P.seekFrame(206);
      await expectPicture(P, refs, 223, 'nominal 206 on picture 223');
      const ahead = () => p.queue.filter((x) => x.t > p.shownT + 1e-4).length;
      await P.until(() => !P.held() && ahead() >= 2, 'landed, read ahead', 4000);
      P.step(d);
      const fromMemory = p.seekTarget === null && Math.abs(p.pauseT - at(223 + d)) < 0.00025;
      assert.ok(fromMemory, `${d}: a step from memory, not drawn yet`);
      P.control({ hidden: true });
      P.control({ hidden: false });
      await expectPicture(P, refs, 223 + d, `${d}, hidden and shown before it was drawn`);
      assert.ok(await P.until(() => !P.held(), `${d}: acknowledged`, 4000), `${d}: never acknowledged`);
      assert.equal(P.landed(), p.currentFrame(), `${d}: acknowledged on the picture shown`);
    }
    // A seek back to a kept picture is drawn from memory too: the decoder's re-seek on show is that picture.
    const back = async (hide) => {
      P.seekFrame(206);
      await expectPicture(P, refs, 223, 'nominal 206 on picture 223');
      await P.until(() => !P.held(), 'landed', 4000);
      P.seekFrame(204);
      assert.equal(p.seekTarget, null, 'a seek back from memory');
      if (hide) for (const hidden of [true, false]) P.control({ hidden });
      await P.until(() => !P.held() && !p.shownStale, 'the seek back', 4000);
      return refs.findIndex((r) => Math.abs(r.t + (p.startT || 0) - p.shownT) < 0.00025);
    };
    const kept = await back(false);
    assert.ok(kept < 223, `the seek back lands before 223, not on ${kept}`);
    await expectPicture(P, refs, kept, 'the seek back alone');
    assert.equal(await back(true), kept, 'hidden and shown before it was drawn');
  } finally {
    P.close();
  }
}

/**
 * The page's playback core (media/playback/player.ts) over the real decoder, one video: what the session commits for
 * a seek, a step, Play and a speed change, ticked on the harness's virtual clock.
 */
function pageCore(P, opening = null) {
  const VP = globalThis.VpePlayback;
  let rate = 1;
  const errors = [];
  const logs = [];
  const core = VP.createPlayer({
    clock: VP.clock.createSystemClock(),
    targetOf: (t, _id, f = t.frame) => (f >= 0 && f <= t.maxFrame ? f : null),
    sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null,
    rateNow: () => rate,
    effectiveLoop: () => false,
    soundIdNow: () => 'A',
    scheduleTick: () => {},
    log: (m) => logs.push(m),
  });
  core.on('error', (e) => errors.push(String(e.error)));
  let port = (opening ?? P).player;
  const landed = [];
  core.on('landed', () => landed.push(port.shownT));
  let commit = 0;
  let tab = { frame: opening ? 0 : P.frame(), playing: false, tiles: ['A'], clockId: 'A', fps: P.fps, maxFrame: P.n - 1 };
  const intent = (change, kind, steps = null) => {
    tab = { ...tab, ...change };
    core.setIntent(tab, ++commit, kind, steps);
  };
  core.setIntent(tab, ++commit);
  core.addTile({ id: 'A' }, port);
  P.drive = (now) => core.tick(now);
  return {
    /** Playback errors, and the core's own reports of a retry or a failed tile. */
    problems: () => [...errors, ...logs.filter((m) => /retry|timed out|fail/i.test(m))],
    seek: (frame) => intent({ frame }, 'change'),
    step: (d) => intent({ frame: tab.frame + d, playing: false }, 'change', d),
    play: () => intent({ playing: true }, 'play'),
    rate: (r) => { rate = r; intent({}, 'prefs'); },
    /** The tile's decoder replaced by `Q`'s (a decoder restart), Q on P's clock. */
    restart: (Q) => { port = Q.player; core.restartTile('A', Q.player); },
    /** The same through the page's roster (media/page/DecoderRoster.ts restart): carried, removed, then replaced. */
    rosterRestart: (Q) => {
      const carried = core.carryOver('A');
      core.removeTile('A');
      port = Q.player;
      core.restartTile('A', Q.player, carried);
    },
    /** The picture on stage each time a position was acknowledged. */
    landed,
    idle: () => !core.state().busy,
    state: () => core.state(),
    dispose: () => { P.drive = null; core.dispose(); },
  };
}

/** Seek 140 in flight, seek 206 and +1 +1 held behind it, then Play or 1.5x: two pictures on from 223, never 224. */
async function vfrStepsBehindHeldSeek(vfrShortGop) {
  for (const change of ['play', 'rate']) {
    const P = await open(vfrShortGop, { virtualClock: true });
    let page = null;
    try {
      const p = P.player;
      const refs = await P.refs();
      page = pageCore(P);
      await P.until(() => !p.isPlaying() && p.seekTarget === null, 'the core takes the tile', 2000);
      const at = (i) => refs[i].t + (p.startT || 0);
      const shown = [];
      P.onTick = () => { if (shown.at(-1) !== p.shownT) shown.push(p.shownT); };
      page.seek(140);
      page.seek(206);
      page.step(1);
      page.step(1);
      if (change === 'play') page.play();
      else page.rate(1.5);
      if (change === 'rate') await expectPicture(P, refs, 225, `${change}: two pictures on from 223`);
      else assert.ok(await P.until(() => p.shownT > at(230) && P.playing(), 'plays on', 6000), 'never played');
      const near = (i) => shown.findIndex((t) => Math.abs(t - at(i)) < 0.00025);
      assert.ok(near(223) >= 0 && near(225) > near(223), `${change}: 223, then 225: ${shown.slice(0, 6).join(', ')}`);
      assert.equal(near(224), -1, `${change}: picture 224 never shown`);
      assert.deepEqual(page.problems(), [], `${change}: no playback error`);
    } finally {
      page?.dispose();
      P.close();
    }
  }
}

const pictureOf = (P, refs) => (t) => refs.findIndex((r) => Math.abs(r.t + (P.player.startT || 0) - t) < 0.00025);

/**
 * Seeks, +1, +1 and Play before the next tick (ticks 16, 34 or 80 ms apart): the step's picture is drawn and
 * acknowledged first, two pictures on from the seek's, then play moves on from it.
 */
async function vfrStepsThenPlay(vfrShortGop) {
  const cases = [
    { seeks: [60], from: 46, ticks: [16, 34, 80] },
    { seeks: [206], from: 223, ticks: [16, 34] },
    { seeks: [140, 206], from: 223, ticks: [16, 34] },
  ];
  for (const { seeks, from, ticks } of cases) {
    for (const ms of ticks) {
      const P = await open(vfrShortGop, { virtualClock: true });
      let page = null;
      try {
        const p = P.player;
        const refs = await P.refs();
        const picture = pictureOf(P, refs);
        page = pageCore(P);
        await P.until(() => !p.isPlaying() && p.seekTarget === null, 'the core takes the tile', 2000);
        const what = `seek ${seeks.join(', ')}, +1, +1, Play, ticks ${ms} ms apart`;
        const shown = [];
        P.onTick = () => { if (shown.at(-1) !== p.shownT) shown.push(p.shownT); };
        for (const f of seeks) page.seek(f);
        page.step(1);
        page.step(1);
        page.play();
        const on = refs[from + 5].t + (p.startT || 0);
        const played = await P.until(() => p.shownT > on && P.playing(), `${what}: plays on`, 6000, ms);
        assert.ok(played, `${what}: never played`);
        const pictures = shown.map(picture);
        const at = pictures.indexOf(from);
        assert.deepEqual(pictures.slice(at, at + 2), [from, from + 2], `${what}: ${pictures.slice(0, 8).join(', ')}`);
        assert.equal(picture(page.landed.at(-1)), from + 2, `${what}: acknowledged on ${from + 2}`);
        assert.deepEqual(page.problems(), [], `${what}: no playback error`);
      } finally {
        page?.dispose();
        P.close();
      }
    }
  }
}

/** Settled on 223, steps that partly cancel and Play before a tick: the net step lands, acknowledged, then play. */
async function vfrNetStepsThenPlay(vfrShortGop) {
  for (const [steps, to] of [[[-5, 1, -1], 218], [[2, 1, -1], 225]]) {
    const P = await open(vfrShortGop, { virtualClock: true });
    let page = null;
    try {
      const p = P.player;
      const refs = await P.refs();
      const picture = pictureOf(P, refs);
      page = pageCore(P);
      page.seek(206);
      await expectPicture(P, refs, 223, 'nominal 206 on picture 223');
      assert.ok(await P.until(page.idle, 'settled', 4000), 'never settled');
      const what = `${steps.join(', ')}, Play`;
      const shown = [];
      P.onTick = () => { if (shown.at(-1) !== p.shownT) shown.push(p.shownT); };
      const acked = page.landed.length;
      for (const d of steps) page.step(d);
      page.play();
      const on = refs[to + 5].t + (p.startT || 0);
      assert.ok(await P.until(() => p.shownT > on && P.playing(), `${what}: plays on`, 6000), `${what}: never played`);
      const pictures = shown.map(picture).filter((i) => i !== 223);
      assert.equal(pictures[0], to, `${what}: first ${to}: ${pictures.slice(0, 6).join(', ')}`);
      assert.deepEqual(page.landed.slice(acked).map(picture), [to], `${what}: acknowledged on ${to} alone`);
      assert.deepEqual(page.problems(), [], `${what}: no playback error`);
    } finally {
      page?.dispose();
      P.close();
    }
  }
}

/** Seek 206, +1, +1, Play, then a speed change or hide and show before a tick: Play is kept, two pictures on, then plays. */
async function vfrStepsPlayThenControl(vfrShortGop) {
  for (const change of ['rate', 'hide']) {
    const P = await open(vfrShortGop, { virtualClock: true });
    try {
      const p = P.player;
      const refs = await P.refs();
      const shown = [];
      P.onTick = () => { if (shown.at(-1) !== p.shownT) shown.push(p.shownT); };
      P.seekFrame(206);
      P.step(1);
      P.step(1);
      P.play();
      if (change === 'rate') P.control({ rate: 1.5 });
      else for (const hidden of [true, false]) P.control({ hidden });
      const on = refs[230].t + (p.startT || 0);
      assert.ok(await P.until(() => p.shownT > on && P.playing(), `${change}: plays on`, 6000), `${change}: never played`);
      const pictures = shown.map(pictureOf(P, refs)).filter((i) => i >= 0);
      const at = pictures.indexOf(225);
      assert.ok(at >= 0 && pictures.indexOf(224) === -1, `${change}: 225, never 224: ${pictures.slice(0, 8).join(', ')}`);
    } finally {
      P.close();
    }
  }
}

/**
 * Settled on picture 223 (nominal 206), a decoder restart before, between or after +1, +1 (or after a seek still under
 * way), all before a picture: the last decoder lands two pictures on from where the steps step from, never one.
 */
async function vfrStepsAroundRestart(vfrShortGop) {
  const cases = [
    { seeks: [], acts: ['restart', 1, 1], to: 225 },
    { seeks: [], acts: [1, 'restart', 1], to: 225 },
    { seeks: [], acts: [1, 1, 'restart'], to: 225 },
    { seeks: [], acts: ['restart', 1, 1, 'restart'], to: 225 },
    { seeks: [60], acts: [1, 1, 'restart'], to: 48 },
    { seeks: [140, 206], acts: [1, 1, 'restart'], to: 225 },
    // Restarted the moment the first lands (picture 224, frame 208 past its slot 207), the second in flight.
    { seeks: [], acts: [1, 1, 'landed', 'restart'], to: 225, on: 224 },
    // Settled on picture 47 (frame 61, a slot it shares with 48): the new decoder goes from 47 itself, not from slot 61.
    { from: 47, seeks: [], acts: [1, 'restart'], to: 48 },
    { from: 47, seeks: [], acts: [1, 'roster'], to: 48 },
    { from: 47, seeks: [], acts: [-1, 'restart'], to: 46 },
    { from: 47, seeks: [], acts: [-1, 'roster'], to: 46 },
    // On picture 48, the second in slot 61: the new decoder reopens on 48 itself, not on the slot's first picture.
    { from: 48, seeks: [], acts: [1, 'restart'], to: 49 },
    { from: 48, seeks: [], acts: [-1, 'restart'], to: 47 },
    // Back where it was (a step and its undo carried as the picture itself), or at rest: 47, never the slot's 48.
    { from: 47, seeks: [], acts: [1, -1, 'restart'], to: 47 },
    { from: 47, seeks: [], acts: ['restart'], to: 47 },
    { from: 47, seeks: [], acts: ['roster'], to: 47 },
    // From 46, restarted the moment the first lands on 47, the second in flight.
    { from: 46, seeks: [], acts: [1, 1, 'landed', 'restart'], to: 48, on: 47 },
    // Restarted as the roster does, before the new decoder's rate settles (35 fps at first, then 30): the same pictures.
    { from: 47, seeks: [], acts: [1, 'restart'], to: 48, early: true },
    { from: 223, seeks: [], acts: [1, 'restart'], to: 224, early: true },
    { from: 47, seeks: [], acts: ['restart'], to: 47, early: true },
  ];
  const settle = { 223: [206], 46: [60], 47: [60, 1], 48: [60, 1, 1] };
  const name = (a) => (typeof a === 'string' ? a : a > 0 ? `+${a}` : String(a));
  for (const { from = 223, seeks, acts, to, on = to - 2, early = false } of cases) {
    const what = [`on ${from}`, ...seeks.map((f) => `seek ${f}`), ...acts.map(name), ...(early ? ['early'] : [])].join(', ');
    const P = await open(vfrShortGop, { virtualClock: true });
    let page = null;
    const Qs = [];
    try {
      const refs = await P.refs();
      page = pageCore(P);
      const [at, ...steps] = settle[from];
      page.seek(at);
      for (const d of steps) {
        await P.until(page.idle, 'settled', 4000);
        page.step(d);
      }
      await expectPicture(P, refs, from, `settled on picture ${from}`);
      assert.ok(await P.until(page.idle, 'settled', 4000), 'never settled');
      for (const _ of acts.filter((a) => a === 'restart' || a === 'roster')) {
        const Q = await open(vfrShortGop, { clock: P.clock });
        Qs.push(Q);
        const q = Q.player;
        if (early) continue;
        // Its rate read from the first timestamps (decoded, not drawn: nothing ticks it yet) maps 206 as the first did.
        await P.until(() => q.eof || (q.fps > 0 && q.tsSeen?.length >= 40), "the new decoder's rate", 5000);
      }
      const next = [...Qs];
      for (const f of seeks) page.seek(f);
      const landed = page.landed.length;
      for (const a of acts) {
        if (a === 'restart') page.restart(next.shift());
        else if (a === 'roster') page.rosterRestart(next.shift());
        else if (a === 'landed') assert.ok(await P.until(() => page.landed.length > landed, 'the first step', 4000));
        else page.step(a);
      }
      const Q = Qs.at(-1);
      const q = Q.player;
      assert.equal(q.shownT, null, `${what}: all before the last decoder's first picture`);
      const shown = [];
      P.onTick = () => { if (q.shownT !== null && shown.at(-1) !== q.shownT) shown.push(q.shownT); };
      await expectPicture(Q, refs, to, `${what}: two pictures on`);
      assert.ok(await P.until(page.idle, 'acknowledged', 4000), `${what}: never acknowledged`);
      assert.equal(pictureOf(Q, refs)(page.landed.at(-1)), to, `${what}: acknowledged on ${to}`);
      const pictures = shown.map(pictureOf(Q, refs));
      const skipped = to > from ? to - 1 : to + 1;
      if (on === to - 1) assert.deepEqual(pictures.slice(-2), [on, to], `${what}: from ${on} straight on to ${to}`);
      else if (skipped !== from) assert.equal(pictures.indexOf(skipped), -1, `${what}: picture ${skipped} never shown`);
      assert.deepEqual(page.problems(), [], `${what}: no playback error`);
    } finally {
      page?.dispose();
      for (const Q of Qs) Q.close();
      P.close();
    }
  }
}

/**
 * WebCodecs: a paused seek to a slot two pictures share is acknowledged on the first and rests on the second, with
 * no new frame number. A step then restarted goes from the picture on stage, not the one acknowledged.
 */
async function webCodecsSharedSlotRestart(vfrShortGop) {
  const cases = [
    { seek: 61, rest: 48, step: 1, to: 49 },
    { seek: 165, rest: 181, step: 1, to: 182 },
    { seek: 165, rest: 181, step: -1, to: 180 },
  ];
  for (const { seek, rest, step, to } of cases) {
    const what = `seek ${seek}, ${step > 0 ? '+' : ''}${step}, restart`;
    const fake = installWebCodecs();
    let P = null;
    let page = null;
    let Q = null;
    try {
      P = await open(vfrShortGop, { virtualClock: true });
      assert.equal(P.vmode, 'webcodecs', `${what}: on WebCodecs`);
      const refs = await P.refs();
      // A WebCodecs picture has no luma plane to compare with FFmpeg's: its time names it.
      const of = pictureOf(P, refs);
      page = pageCore(P);
      // Acknowledged, not idle: the paused read-ahead keeps the decoder busy for seconds after.
      const acked = (i) => page.state().landedGen?.A !== undefined && !page.state().loading.length && of(page.landed.at(-1)) === i;
      page.seek(seek);
      assert.ok(await P.until(() => acked(rest) && of(P.player.shownT) === rest, `on ${rest}`, 4000), `${what}: rests on ${rest}`);
      Q = await open(vfrShortGop, { clock: P.clock });
      const q = Q.player;
      await P.until(() => q.eof || (q.fps > 0 && q.tsSeen?.length >= 40), "the new decoder's rate", 5000);
      page.step(step);
      page.restart(Q);
      assert.ok(await P.until(() => acked(to), 'acknowledged', 4000), `${what}: acknowledged on ${to}`);
      assert.equal(of(q.shownT), to, `${what}: one picture on from ${rest}`);
      assert.deepEqual(page.problems(), [], `${what}: no playback error`);
    } finally {
      page?.dispose();
      Q?.close();
      P?.close();
      fake.restore();
    }
  }
}

/**
 * A decoder still opening (no picture yet) takes +1, +1 (after a seek, or a restart before its first picture too): it
 * opens where the tile is, then steps two pictures on, never seeks the nominal slot the steps add up to.
 */
async function vfrStepsBeforeFirstPicture(vfrShortGop) {
  const cases = [
    { seeks: [], restart: false, to: 2 },
    { seeks: [], restart: true, to: 2 },
    { seeks: [60], restart: false, to: 48 },
    { seeks: [60], restart: true, to: 48 },
  ];
  for (const { seeks, restart, to } of cases) {
    const what = [...seeks.map((f) => `seek ${f}`), '+1', '+1', ...(restart ? ['restart'] : [])].join(', ');
    const P = await open(vfrShortGop, { virtualClock: true });
    let page = null;
    const Qs = [];
    try {
      const refs = await P.refs();
      for (const _ of restart ? [1, 2] : [1]) {
        const Q = await open(vfrShortGop, { clock: P.clock });
        Qs.push(Q);
        const q = Q.player;
        await P.until(() => q.eof || (q.fps > 0 && q.tsSeen?.length >= 40), "the new decoder's rate", 5000);
      }
      page = pageCore(P, Qs[0]);
      for (const f of seeks) page.seek(f);
      page.step(1);
      page.step(1);
      if (restart) page.restart(Qs[1]);
      const Q = Qs.at(-1);
      assert.equal(Qs[0].player.shownT, null, `${what}: all before the opening decoder's first picture`);
      await expectPicture(Q, refs, to, `${what}: two pictures on`);
      assert.ok(await P.until(page.idle, 'acknowledged', 4000), `${what}: never acknowledged`);
      assert.equal(pictureOf(Q, refs)(page.landed.at(-1)), to, `${what}: acknowledged on ${to}`);
      assert.deepEqual(page.problems(), [], `${what}: no playback error`);
    } finally {
      page?.dispose();
      for (const Q of Qs) Q.close();
      P.close();
    }
  }
}

/** A live source (unseekable): a step paused and while playing only pauses; no retries, no failed tile after 25 s. */
async function liveStep(file) {
  for (const playing of [false, true]) {
    const P = await open(file, { virtualClock: true });
    let page = null;
    try {
      const p = P.player;
      p.meta.live = true;
      page = pageCore(P);
      await P.until(page.idle, 'the core takes the tile', 2000);
      if (playing) {
        page.play();
        assert.ok(await P.until(() => P.playing(), 'plays', 2000), 'never played');
      }
      page.step(1);
      await P.clock.advance(25_000, 50);
      assert.equal(P.playing(), false, `${playing ? 'playing' : 'paused'}: the step pauses`);
      assert.ok(page.idle(), `${playing ? 'playing' : 'paused'}: nothing owed: ${JSON.stringify(page.state())}`);
      assert.deepEqual(page.problems(), [], `${playing ? 'playing' : 'paused'}: no retry, no failure`);
    } finally {
      page?.dispose();
      P.close();
    }
  }
}

async function largeSeek() {
  const file = makeLarge();
  let maxOffset = 0;
  let bytesRequested = 0;
  const P = await open(file, {
    onRead(pos, len) {
      maxOffset = Math.max(maxOffset, pos);
      bytesRequested += len;
    },
  });
  try {
    assert.ok(P.duration > 600, 'expected movie-length footage');
    for (const fraction of [0.95, 0.12, 0.8]) {
      const t = P.duration * fraction;
      P.seek(t);
      assert.ok(await P.until(() => P.player.seekTarget === null && Math.abs(P.player.shownT - t) < 0.05,
        `large seek to ${t.toFixed(2)} s`), `large seek did not land at ${t}`);
      checkBudget(P);
    }
    assert.ok(maxOffset > 2 ** 31, `no seek read above 2 GiB (largest offset ${maxOffset})`);
    assert.ok(bytesRequested < 128 * 1024 ** 2, `too much input read: ${bytesRequested} bytes`);
  } finally {
    P.close();
  }
}

(async () => {
  const { vfr, vfrShortGop, longGop } = makeStepping();
  await c.run('VFR stepping fuzz', () => fuzz(vfr, true, { loop: false }));
  await c.run('VFR seeks, speed and A-B loop', () => fuzz(vfr, true, { step: false }));
  await c.run('exact forward step in dense VFR', () => exactVfrSteps(vfr, 1));
  await c.run('exact backward step in dense VFR', () => exactVfrSteps(vfr, -1));
  await c.run('VFR steps by pictures after a seek', () => vfrStepsBySeek(vfr));
  await c.run('VFR steps decoded again past the end and across a keyframe', () => coldVfrSteps(vfr, vfrShortGop));
  await c.run('VFR steps from memory across hide and show', () => vfrStepsAcrossHide(vfrShortGop));
  await c.run('VFR steps behind a held seek through Play and speed', () => vfrStepsBehindHeldSeek(vfrShortGop));
  await c.run('VFR steps then Play: the step drawn and acknowledged first', () => vfrStepsThenPlay(vfrShortGop));
  await c.run('VFR steps that partly cancel, then Play: the net step', () => vfrNetStepsThenPlay(vfrShortGop));
  await c.run('VFR steps around a decoder restart', () => vfrStepsAroundRestart(vfrShortGop));
  await c.run('WebCodecs: a step restarted after a seek that rests past its acknowledged picture', () => webCodecsSharedSlotRestart(vfrShortGop));
  await c.run('VFR steps before an opening decoder shows a picture', () => vfrStepsBeforeFirstPicture(vfrShortGop));
  await c.run('VFR steps and Play, then a speed change or hide and show: Play kept', () => vfrStepsPlayThenControl(vfrShortGop));
  await c.run('a step on a live source pauses, owes nothing', () => liveStep(vfrShortGop));
  await c.run('10-second GOP stepping, seeks, speed and A-B loop', () => fuzz(longGop, false));
  if (process.env.VPE_HEAVY_MEDIA === '1') await c.run('multi-GiB random access', largeSeek);
  await c.done();
})();
