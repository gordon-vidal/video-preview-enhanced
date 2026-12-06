'use strict';
// media/playback/preview-scheduler.ts through the bundle the page loads, on a virtual clock (no real waiting), plus
// one wiring check that media/thumbs.js keeps its timers on the injected clock.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const core = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');

const P = core.previewScheduler;
const clockOf = (vc) => ({ now: vc.now, setTimer: vc.setTimeout, clearTimer: vc.clearTimeout, requestFrame: vc.requestFrame,
  cancelFrame: vc.cancelFrame });

{
  // Slot grid: X = max(D / 240, min(2 s, D / 20), one frame); N = ceil(D / X).
  const g = (d, fps) => { const x = P.createGrid({ duration: d, startT: 0, fps }); return [x.X, x.n]; };
  assert.deepEqual(g(60, 30), [2, 30]);
  assert.deepEqual(g(10, 30), [0.5, 20]);
  assert.deepEqual(g(7200, 25), [30, 240]);
  assert.deepEqual(g(0.5, 30), [1 / 30, 15], 'at least one frame per slot');
  const grid = P.createGrid({ duration: 60, startT: 5, fps: 30 });
  assert.equal(grid.slotOf(-1), 0, 'clamped at the start');
  assert.equal(grid.slotOf(3.9), 1);
  assert.equal(grid.slotOf(999), 29, 'clamped at the end');
  assert.equal(grid.start(3), 11);
  assert.equal(grid.target(3), 12, 'the middle of the slot (absolute)');
  assert.equal(grid.target(29), 64);
  assert.equal(P.createGrid({ duration: 58.2, startT: 0, fps: 30 }).target(29), 58.2 - 1 / 30, 'a short last slot asks inside the file');
  const floor = grid.floorSlots();
  assert.equal(floor.length, 20);
  assert.equal(new Set(floor).size, 20, 'floor slots are distinct');
  assert.equal(floor[0], 15, 'the floor starts in the middle');
  assert.deepEqual(P.createGrid({ duration: 3.5, startT: 0, fps: 2 }).floorSlots().slice().sort((a, b) => a - b),
    [...Array(P.createGrid({ duration: 3.5, startT: 0, fps: 2 }).n).keys()], 'fewer slots than FLOOR: all of them');
  for (const n of [1, 2, 7, 24, 100]) assert.equal(new Set(P.coarseToFine(n)).size, n);
  assert.deepEqual(P.coarseToFine(100).slice(0, 4), [50, 25, 75, 12], 'middle, then quarters');
}

{
  // Keyframe index: the GOP around a time only once both ends are known.
  const k = P.createKeyIndex(0);
  k.add(10);
  assert.equal(k.gop(12), null, 'the next keyframe is not known yet');
  k.add(10, 20);
  k.add(20, null);
  assert.deepEqual(k.gop(12), { kp: 10, kn: 20 });
  assert.deepEqual(k.gop(25), { kp: 20, kn: null }, 'none to the end');
  assert.equal(k.nearer(16), 20);
  assert.equal(k.nearer(14), 10);
  assert.equal(k.before(9), 0, 'before the first known keyframe: the start');
  assert.equal(k.before(15), 10);
  assert.equal(k.after(12, 60), 20);
  assert.equal(k.after(25, 60), 61, 'no keyframe to the end: past the end');
  k.add(NaN);
  k.add(10, 5);
  assert.deepEqual(k.list, [{ t: 10, next: 20 }, { t: 20, next: null }], 'bad times are ignored');
}

{
  // Priority while hovering: own picture, then the rested refine, then (unless busy) the nearest neighbour.
  const asked = [];
  const need = (s) => { asked.push(s); return s === 7; };
  const pick = (want, o = {}) => P.pickHover(want, { need, refine: () => { asked.push('refine'); return !!o.refine; },
    busy: !!o.busy, near: () => P.nearestOpen(want, 30, 4, need) });
  assert.deepEqual(pick(7), { slot: 7, refine: false, prefetch: false });
  assert.deepEqual(asked, [7], 'a slot that needs its picture: refine and neighbours are not looked at');
  asked.length = 0;
  assert.deepEqual(pick(5, { refine: true }), { slot: 5, refine: true, prefetch: false });
  assert.deepEqual(pick(5), { slot: 7, refine: false, prefetch: true }, 'then the neighbour');
  assert.equal(pick(5, { busy: true }), null, 'busy playback: no neighbours');
  const order = [];
  P.nearestOpen(10, 30, 2, (s) => { order.push(s); return false; });
  assert.deepEqual(order, [11, 9, 12, 8], 'after before, nearest first');
  assert.equal(P.nearestOpen(0, 30, 4, (s) => s === 4), 4);
  assert.equal(P.nearestOpen(0, 30, 3, (s) => s === 4), null, 'outside the radius');
}

{
  // Rest: a timer on the clock, restarted by every move; refine only after REST_MS on one slot.
  const vc = createVirtualClock(1000);
  const t = P.createTimer(clockOf(vc));
  let fired = 0;
  t.set(() => fired++, P.REST_MS);
  vc.advance(200);
  t.set(() => fired++, P.REST_MS); // the pointer moved to another slot
  vc.advance(249);
  assert.equal(fired, 0, 'not before the rest from the last move');
  assert.ok(t.active);
  vc.advance(1);
  assert.equal(fired, 1);
  assert.ok(!t.active);
  t.set(() => fired++, 10);
  t.clear();
  vc.advance(100);
  assert.equal(fired, 1, 'a cleared timer does not fire');
  assert.equal(vc.pending(), 0, 'nothing left on the clock');
  assert.ok(!P.rested(1000, 1248));
  assert.ok(P.rested(1000, 1249), '1 ms slack for timer rounding');
  const est = (playing, frameMs) => P.refineEstimate({ target: 9, keyBefore: 0, fps: 30, fixedMs: 50, frameMs, playing });
  assert.deepEqual(est(false, 2), { cost: 590, budget: P.BUDGET_PAUSED, fits: true });
  assert.equal(est(true, 2).fits, false, 'the smaller budget while playing');
  assert.equal(P.refineEstimate({ target: 0, keyBefore: 0, fps: 30, fixedMs: 0, frameMs: 3, playing: false }).cost, 3,
    'at least one frame');
  assert.equal(P.idleLeft(undefined, 500), 0, 'never hovered: close at once');
  assert.equal(P.idleLeft(100, 5100, 20e3), 15e3);
  assert.equal(P.idleLeft(0, 5000, 20e3), 15e3, 'a hover at time 0 still gets its grace');
}

{
  // Pass gates, in order, asked lazily; 'playing' only holds sweeps on the GPU.
  const calls = [];
  const g = (o) => ({ on: () => { calls.push('on'); return o.on !== false; }, hidden: () => { calls.push('hidden'); return !!o.hidden; },
    dragging: () => !!o.dragging, busy: () => !!o.busy, hwPlaying: () => !!o.hwPlaying });
  assert.equal(P.passWhy(g({ on: false, hidden: true })), 'off');
  assert.deepEqual(calls, ['on'], 'later gates are not asked');
  assert.equal(P.passWhy(g({ hidden: true, busy: true })), 'hidden');
  assert.equal(P.passWhy(g({ dragging: true })), 'pointer');
  assert.equal(P.passWhy(g({ busy: true })), 'busy');
  assert.equal(P.passWhy(g({ hwPlaying: true })), '', 'keyframe asks go on while playing');
  assert.equal(P.passWhy(g({ hwPlaying: true }), true), 'playing', 'GPU sweeps wait while playing');
  assert.equal(P.passWhy({}, true), '', 'no hooks: never waits');

  // Duty: sweeps speed up while the pointer rests on the bar, paused.
  const duty = (o) => P.passDuty({ sweep: true, hovering: false, dragging: false, playing: false, ...o });
  assert.equal(duty({}), P.PASS_DUTY);
  assert.equal(duty({ hovering: true }), P.PASS_DUTY_HOVER);
  assert.equal(duty({ hovering: true, playing: true }), P.PASS_DUTY);
  assert.equal(duty({ hovering: true, dragging: true }), P.PASS_DUTY);
  assert.equal(duty({ sweep: false, hovering: true }), P.PASS_DUTY_KEYS);
}

{
  // Pacing: each reply's cost (wall time, or its CPU when more) spread over 1 / duty of the time.
  const vc = createVirtualClock(0);
  const pace = P.createPassPacer(clockOf(vc));
  assert.equal(pace.notBefore(() => 0.25), 0, 'nothing ran yet: at once');
  vc.advance(100);
  assert.equal(pace.record(0, undefined, true), 100);
  assert.equal(pace.notBefore(() => 0.25), 400, 'a 100 ms sweep at a quarter: the next at 400 ms');
  assert.equal(pace.notBefore(() => 0.5), 200, 'hovering: twice as fast');
  vc.advance(50);
  pace.record(100, 300, false);
  assert.deepEqual(pace.last, { end: 150, wall: 50, cost: 300, sweep: false }, 'the reported CPU counts when more');
  assert.equal(pace.notBefore((sweep) => (sweep ? 0.25 : 0.5)), 150 + 600 - 50);
  pace.pause('busy');
  assert.equal(pace.paused, 'busy');
  assert.equal(pace.since, 150);
  vc.advance(500);
  pace.pause('busy');
  assert.equal(pace.since, 150, 'the same reason keeps its start');
  assert.ok(pace.keepsWorker(20e3));
  vc.advance(20e3);
  assert.ok(!pace.keepsWorker(20e3), 'a long pause lets the worker close');
  pace.resume();
  assert.equal(pace.paused, '');
}

{
  // Keyframe pass order: a cancelled slot first, then coarse to fine past slots done; host runs.
  const c = { order: P.coarseToFine(8), at: 0, tried: new Set([4]), retry: 6 };
  const open = new Set([1, 2, 4, 6]);
  const need = (s) => open.has(s);
  assert.equal(P.passNext(c, need), 6, 'the cancelled one first');
  c.retry = null;
  assert.equal(P.passNext(c, need), 2);
  assert.equal(c.order[c.at], 2, 'the cursor moved past slots done');
  open.clear();
  assert.equal(P.passNext(c, need), null);
  assert.equal(P.runFrom(5, new Set([2]), (s) => s >= 2), 3, 'a run starts after the last tried slot');
  const keys = (gap, k) => Array.from({ length: k }, (_, i) => ({ t: i * gap, next: (i + 1) * gap }));
  assert.ok(P.runsPay(keys(2, 4), 2), 'one keyframe per slot: runs pay');
  assert.ok(!P.runsPay(keys(0.5, 4), 2), 'four per slot: one ask per slot');
  assert.ok(!P.runsPay(keys(2, 2), 2), 'too few GOPs known');
}

{
  // Fill plan: the floor first, one sweep per GOP from its first open slot to its last; then chunks.
  const grid = P.createGrid({ duration: 60, startT: 0, fps: 30 });
  const keys = P.createKeyIndex(0);
  for (let t = 0; t < 60; t += 10) keys.add(t, t + 10 < 60 ? t + 10 : null);
  const owned = new Set();
  const plan = (o = {}) => P.fillPlan({ grid, keys, open: (s) => !owned.has(s), floor: grid.floorSlots(),
    order: P.coarseToFine(grid.n), estFrameMs: 1, sweepFrameMs: 1, ...o });
  assert.deepEqual(plan(), { phase: 'floor', sweep: { slot: 15, t: 31, to: 40, gpu: true } },
    'slot 15 is in the GOP 30-40 s: slots 15-19 in one sweep');
  assert.equal(plan({ estFrameMs: 0.5 }).sweep.gpu, false, 'under GPU_WORTH_MS: software');
  for (const s of grid.floorSlots()) owned.add(s);
  const rest = plan({ sweepFrameMs: 10 });
  assert.equal(rest.phase, 'rest');
  const first = P.coarseToFine(grid.n).find((s) => !owned.has(s));
  assert.equal(rest.sweep.slot, first);
  assert.ok(rest.sweep.to <= keys.after(grid.target(first), 60), 'a costly GOP: the chunk ends at the next keyframe');
  for (let s = 0; s < grid.n; s++) owned.add(s);
  assert.equal(plan(), null, 'every slot had a picture');
}

{
  // Wiring: ThumbService keeps its debounce, rest and pass timers on the clock it is given.
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'thumbs.js'), 'utf8');
  const realTimer = () => { throw new Error('a real timer was used'); };
  const ctx = { VpePlayback: core, performance: { now: realTimer }, setTimeout: realTimer, clearTimeout: realTimer, Map, Set,
    Promise, Math, AbortController };
  vm.createContext(ctx);
  vm.runInContext(`${src}\nthis.ThumbService = ThumbService;`, ctx);
  const vc = createVirtualClock(0);
  const asks = [];
  const s = new ctx.ThumbService({ duration: 60, startT: 0, size: 1, fps: 30, clock: clockOf(vc), pass: { delayMs: 3000 },
    request: (t, w, h, signal, mode) => { asks.push(mode); return new Promise(() => {}); } });
  s.passArm();
  assert.equal(vc.pending(), 1, 'the pass waits on the clock');
  vc.advance(2999);
  assert.equal(asks.length, 0, 'not before its delay');
  s.hover(31, () => {});
  vc.advance(P.HOVER_DEBOUNCE_MS);
  assert.deepEqual(asks, ['near'], 'the hovered slot is asked for first');
  s.dispose();
  assert.equal(vc.pending(), 0, 'dispose leaves no timer');
}

(async () => {
  // GPU sweeps waiting while playback runs: the pause keeps its start across retries, so the idle worker closes.
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'thumbs.js'), 'utf8');
  let workers = 0;
  class FakeWorker {
    constructor() { workers++; }
    reply(data) { Promise.resolve().then(() => this.onmessage && this.onmessage({ data })); }
    postMessage(m) {
      if (m.type === 'init') this.reply({ type: 'ready' });
      else if (m.type === 'open') this.reply({ type: 'opened', ok: true, codec: 'h264', hw: true });
    }
    terminate() { this.dead = true; }
  }
  const ctx = { VpePlayback: core, Map, Set, Promise, Math, AbortController, Blob, Worker: FakeWorker,
    fetch: async () => ({ ok: true, status: 200, text: async () => '' }),
    URL: { createObjectURL: () => 'blob:thumbs', revokeObjectURL() {} } };
  vm.createContext(ctx);
  vm.runInContext(`${src}\nthis.ThumbService = ThumbService;`, ctx);
  const vc = createVirtualClock(0);
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const s = new ctx.ThumbService({ workerSrcUrl: 'thumbs-worker.js', libav: {}, duration: 60, startT: 0, size: 1, fps: 30,
    onRead() {}, clock: clockOf(vc), pass: { delayMs: 0 }, idleMs: 1000, playing: () => true, hw: { codec: 'avc1' } });
  for (let i = 0; i < s.n; i++) s.asked.set(i, null); // no keyframe work left: only GPU sweeps
  s.passArm();
  s.hover(31, () => {});
  await flush();
  assert.equal(s.stats0().state, 'ready', 'the hover opened the worker');
  s.leave();
  for (let t = 0; t < 3000 && s.stats0().worker; t += 50) { vc.advance(50); await flush(); }
  assert.equal(s.stats0().pass.state, 'paused:playing');
  assert.ok(!s.stats0().worker, `the worker closed after idleMs while playing (at ${vc.now()} ms)`);
  assert.equal(workers, 1, 'and stays closed');
  s.dispose();
  finish('preview_scheduler: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
