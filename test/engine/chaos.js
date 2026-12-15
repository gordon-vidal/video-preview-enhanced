'use strict';

const assert = require('node:assert/strict');
const { open, checks } = require('./harness');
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
    P.step(-5);
    await expectPicture(P, refs, 218, '-5 with 3 of its 5 pictures kept');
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
function pageCore(P) {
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
  let commit = 0;
  let tab = { frame: P.frame(), playing: false, tiles: ['A'], clockId: 'A', fps: P.fps, maxFrame: P.n - 1 };
  const intent = (change, kind, steps = null) => {
    tab = { ...tab, ...change };
    core.setIntent(tab, ++commit, kind, steps);
  };
  core.setIntent(tab, ++commit);
  core.addTile({ id: 'A' }, P.player);
  P.drive = (now) => core.tick(now);
  return {
    /** Playback errors, and the core's own reports of a retry or a failed tile. */
    problems: () => [...errors, ...logs.filter((m) => /retry|timed out|fail/i.test(m))],
    seek: (frame) => intent({ frame }, 'change'),
    step: (d) => intent({ frame: tab.frame + d }, 'change', d),
    play: () => intent({ playing: true }, 'play'),
    rate: (r) => { rate = r; intent({}, 'prefs'); },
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
  await c.run('10-second GOP stepping, seeks, speed and A-B loop', () => fuzz(longGop, false));
  if (process.env.VPE_HEAVY_MEDIA === '1') await c.run('multi-GiB random access', largeSeek);
  await c.done();
})();
