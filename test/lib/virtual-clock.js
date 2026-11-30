'use strict';
// A clock tests can move by hand: the { now, setTimeout, clearTimeout } that src/link-sim.js takes, with no real
// waiting. Timers due at the same time fire in the order they were set. Animation frames (requestFrame) fire on a
// vsync grid; a frame due at the same time as a timer runs after it.

const VSYNC_MS = 1000 / 60;

/** mulberry32: the simulator's seeded PRNG (docs/adr/0007-player-owned-playback.md). @param {number} seed */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {number} [start]
 * @param {{ vsyncMs?: number, jitterMs?: number, dropRate?: number, rng?: () => number }} [o] frame grid: a vsync
 *   every `vsyncMs`; each frame fires up to `jitterMs` late; a vsync is skipped with probability `dropRate`.
 */
function createVirtualClock(start = 0, o = {}) {
  const vsync = o.vsyncMs === undefined ? VSYNC_MS : o.vsyncMs;
  const jitter = o.jitterMs === undefined ? 0 : o.jitterMs;
  const drop = o.dropRate === undefined ? 0 : o.dropRate;
  if (!(vsync > 0) || !(drop >= 0 && drop < 1) || !(jitter >= 0)) {
    throw new RangeError(`virtual clock: vsyncMs > 0, 0 <= dropRate < 1, jitterMs >= 0 (got ${vsync}, ${drop}, ${jitter})`);
  }
  const rng = o.rng || mulberry32(1);
  let time = start;
  let seq = 0;
  const timers = new Map(); // id -> { at, seq, fn }
  /** Callbacks waiting for the next frame, and when that frame fires (null: none asked for). */
  let frameQueue = new Map();
  /** The frame's callbacks while they run: cancelFrame of a later one in the same frame keeps it from running. */
  let running = /** @type {Map<number, Function> | null} */ (null);
  let frameAt = /** @type {number | null} */ (null);
  let frameCount = 0;
  const nextVsync = () => {
    let k = Math.floor((time - start) / vsync + 1e-9) + 1;
    while (drop > 0 && rng() < drop) k++;
    return start + k * vsync + (jitter > 0 ? rng() * jitter : 0);
  };
  const next = (limit) => {
    let best = null;
    for (const [id, t] of timers) {
      if (t.at > limit) continue;
      if (!best || t.at < best.t.at || (t.at === best.t.at && t.seq < best.t.seq)) best = { id, t };
    }
    return best;
  };
  /** Runs the earliest timer or frame due by `limit`; false when there is none. */
  const step = (limit) => {
    const hit = next(limit);
    if (frameAt !== null && frameAt <= limit && (!hit || frameAt < hit.t.at)) {
      time = Math.max(time, frameAt);
      running = frameQueue;
      frameQueue = new Map();
      frameAt = null;
      frameCount++;
      try {
        for (const [id, fn] of running) { running.delete(id); fn(time); }
      } finally { running = null; }
      return true;
    }
    if (!hit) return false;
    timers.delete(hit.id);
    time = Math.max(time, hit.t.at);
    hit.t.fn();
    return true;
  };
  const clock = {
    now: () => time,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: time + Math.max(0, Number(ms) || 0), seq: id, fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    /** fn(now) at the next vsync; callbacks asked for during a frame run in the one after it. */
    requestFrame(fn) {
      const id = ++seq;
      frameQueue.set(id, fn);
      if (frameAt === null) frameAt = nextVsync();
      return id;
    },
    cancelFrame(id) {
      if (running) running.delete(id);
      frameQueue.delete(id);
      if (!frameQueue.size) frameAt = null;
    },
    /** Moves time forward by ms, running every timer and frame that falls due on the way (also ones they set). */
    advance(ms) {
      const target = time + ms;
      while (step(target));
      time = target;
    },
    /** Runs until no timer is left (a simulator with nothing pending has none). Frames are not waited for. */
    runAll() {
      for (let hit = next(Infinity); hit; hit = next(Infinity)) {
        timers.delete(hit.id);
        time = Math.max(time, hit.t.at);
        hit.t.fn();
      }
    },
    /**
     * Advances in `stepMs` slices until predicate() is truthy; returns the virtual ms it took. Throws when `maxMs`
     * pass first, with `context()` (the trace) in the message.
     * @param {() => any} predicate @param {number} maxMs @param {number | { stepMs?: number, context?: () => string }} [opt]
     */
    runUntil(predicate, maxMs, opt = {}) {
      const { stepMs = vsync, context = null } = typeof opt === 'number' ? { stepMs: opt } : opt;
      if (!(stepMs > 0) || !(maxMs >= 0)) throw new RangeError(`runUntil: stepMs > 0 and maxMs >= 0 (got ${stepMs}, ${maxMs})`);
      const t0 = time;
      while (!predicate()) {
        if (time - t0 >= maxMs) {
          const err = new Error(`runUntil: not true after ${maxMs} virtual ms (at ${time.toFixed(1)} ms)${context ? `\n${context()}` : ''}`);
          throw err;
        }
        clock.advance(Math.min(stepMs, maxMs - (time - t0)));
      }
      return time - t0;
    },
    pending: () => timers.size,
    pendingFrames: () => frameQueue.size,
    frames: () => frameCount,
  };
  return clock;
}

/**
 * An audio clock (AudioContext.currentTime) on a virtual clock: it runs `driftPpm` fast (negative: slow) against
 * the wall clock, and resume() takes `wakeMs` before it runs (media/engine.js wakeAudio). mediaTime() is null
 * while it does not run.
 * @param {{ clock: { now(): number, setTimeout: Function, clearTimeout: Function }, driftPpm?: number, wakeMs?: number,
 *   running?: boolean }} o
 */
function createFakeTimeSource(o) {
  const { clock } = o;
  const k = 1 + (o.driftPpm || 0) / 1e6;
  const wakeMs = o.wakeMs || 0;
  let state = o.running ? 'running' : 'suspended';
  let base = 0; // seconds of audio time at `since`
  let since = clock.now();
  let timer = /** @type {any} */ (null);
  const current = () => (state === 'running' ? base + ((clock.now() - since) / 1000) * k : base);
  const freeze = () => { base = current(); since = clock.now(); };
  return {
    get state() { return state; },
    get currentTime() { return current(); },
    mediaTime: () => (state === 'running' ? current() : null),
    running: () => state === 'running',
    resume() {
      if (state !== 'suspended') return;
      freeze();
      state = 'waking';
      timer = clock.setTimeout(() => { timer = null; since = clock.now(); state = 'running'; }, wakeMs);
    },
    suspend() {
      if (timer !== null) { clock.clearTimeout(timer); timer = null; }
      freeze();
      state = 'suspended';
    },
  };
}

module.exports = { createVirtualClock, createFakeTimeSource, mulberry32, VSYNC_MS };
