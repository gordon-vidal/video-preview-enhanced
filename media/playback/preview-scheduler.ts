// The scheduling half of the seek-bar previews (media/thumbs.js, docs/notes/seek-preview.md): the slot grid, which
// slot to ask for next, when the background pass may decode and how fast. No pictures, workers or host messages.
import type { Clock, TimerId } from './clock';

export const REST_MS = 250;
/** Estimated decoder time (ms) one refine may take: while playing, and while paused. */
export const BUDGET_PLAYING = 500;
export const BUDGET_PAUSED = 2000;
export const PASS_DELAY_MS = 3000;
export const PASS_RETRY_MS = 500;
/** How often a running pass request checks whether it should give way. */
export const PASS_WATCH_MS = 100;
/** Share of the time the pass may decode (each request's wall time, or the CPU it reports when that is more): sweeps,
 *  sweeps while the pointer rests on the bar (paused), and keyframe asks, which are cheap per picture (at a quarter, a
 *  1 h 1080p HEVC bar took 93 s instead of 46 s). */
export const PASS_DUTY = 0.25;
export const PASS_DUTY_HOVER = 0.5;
export const PASS_DUTY_KEYS = 0.5;
/** Host runs: the most keyframes per slot at which a run beats one ffmpeg per slot. */
export const RUN_KEYS_PER_SLOT = 1.25;
/** Slots that get a picture of their own first, after the keyframes (all of them when there are fewer). */
export const FLOOR = 20;
/** A fill stretch ends at the first known keyframe past this much estimated decoding (what a cancel can lose). */
export const FILL_CHUNK_MS = 1000;
/** Native sweeps go to the GPU from this much estimated software decoding: GPU start-up costs about 0.2-0.3 s of CPU. */
export const GPU_WORTH_MS = 300;
export const IDLE_MS = 20e3;
export const HOVER_DEBOUNCE_MS = 40;
export const BUSY_RETRY_MS = 500;
export const NEAR_RADIUS = 4;

/** Seconds per slot: at least 20 pictures, at most 240, 2 s in between. */
export function interval(d: number, fps?: number): number {
  return Math.max(d / 240, Math.min(2, d / 20), 1 / (fps || 30));
}

/** 0..n-1 ordered so every prefix covers the range evenly (n/2, n/4, 3n/4, ...). */
export function coarseToFine(n: number): number[] {
  const out: number[] = [];
  const seen = new Uint8Array(n);
  for (let div = 1; out.length < n && div <= 2 * n; div *= 2) {
    for (let k = 0; k < div; k++) {
      const i = Math.min(n - 1, Math.floor(((k + 0.5) / div) * n));
      if (!seen[i]) { seen[i] = 1; out.push(i); }
    }
  }
  for (let i = 0; i < n; i++) if (!seen[i]) out.push(i);
  return out;
}

export interface Grid {
  readonly X: number;
  readonly n: number;
  readonly startT: number;
  readonly duration: number;
  readonly fps: number;
  /** The slot holding `rel` seconds from the start, clamped to the bar. */
  slotOf(rel: number): number;
  /** Where `slot` begins (absolute). */
  start(slot: number): number;
  /** The time a request for `slot` asks for (absolute): the slot's middle, inside the file. */
  target(slot: number): number;
  /** The floor's slots (min(n, FLOOR) evenly spread), in coarse-to-fine order. */
  floorSlots(): number[];
}

export function createGrid(o: { duration: number; startT: number; fps?: number }): Grid {
  const fps = o.fps || 30;
  const X = interval(o.duration, o.fps);
  const n = Math.max(1, Math.ceil(o.duration / X - 1e-9));
  return {
    X, n, startT: o.startT, duration: o.duration, fps,
    slotOf: (rel) => Math.max(0, Math.min(n - 1, Math.floor(rel / X))),
    start: (slot) => o.startT + slot * X,
    target: (slot) => o.startT + Math.max(0, Math.min((slot + 0.5) * X, o.duration - 1 / fps)),
    floorSlots() {
      const f = Math.min(n, FLOOR);
      return coarseToFine(f).map((k) => Math.min(n - 1, Math.floor(((k + 0.5) / f) * n)));
    },
  };
}

/** A known keyframe; next: the following keyframe (null: none, undefined: not known yet). */
export interface Key { t: number; next: number | null | undefined }

export interface KeyIndex {
  readonly list: readonly Key[];
  /** Records keyframe `t` and, when known, the keyframe after it (null: none). */
  add(t: number, next?: number | null): void;
  /** The keyframes around `time` when both are known: {kp <= time, kn > time (null: none)}, else null. */
  gop(time: number): { kp: number; kn: number | null } | null;
  /** The keyframe closer to `time` of the two around it, when both are known. */
  nearer(time: number): number | null;
  /** The latest known keyframe at or before `time` (the real one is never earlier), else the start. */
  before(time: number): number;
  /** The keyframe after `time` when known (`end` + 1: none to the end of the file), else null. */
  after(time: number, end: number): number | null;
}

export function createKeyIndex(startT: number): KeyIndex {
  const list: Key[] = [];
  const gop = (time: number) => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].t <= time) lo = mid + 1; else hi = mid; }
    const k = list[lo - 1];
    if (!k || k.next === undefined || (k.next !== null && k.next <= time)) return null;
    return { kp: k.t, kn: k.next };
  };
  return {
    list,
    add(t, next) {
      if (!Number.isFinite(t)) return;
      let lo = 0;
      let hi = list.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].t < t) lo = mid + 1; else hi = mid; }
      let k = list[lo];
      if (!k || k.t !== t) { k = { t, next: undefined }; list.splice(lo, 0, k); }
      if (next === null || (typeof next === 'number' && Number.isFinite(next) && next > t)) k.next = next;
    },
    gop,
    nearer(time) {
      const g = gop(time);
      if (!g) return null;
      return g.kn !== null && g.kn - time < time - g.kp ? g.kn : g.kp;
    },
    before(time) {
      let kp = startT;
      for (const k of list) { if (k.t <= time) kp = k.t; else break; }
      return kp;
    },
    after(time, end) {
      const k = list.find((x) => x.t > time);
      if (k) return k.t;
      const g = gop(time);
      return g && g.kn === null ? end + 1 : null;
    },
  };
}

/** The nearest slot around `want` (want + d before want - d) within `radius` that `need`s a picture, or null. */
export function nearestOpen(want: number, n: number, radius: number, need: (slot: number) => boolean): number | null {
  for (let d = 1; d <= radius; d++) {
    for (const s of [want + d, want - d]) if (s >= 0 && s < n && need(s)) return s;
  }
  return null;
}

/**
 * What to ask for while the pointer is on slot `want`: its own picture, then its exact picture once rested
 * (refine), then (unless playback is busy) a neighbour. Checked in that order, each only when the ones before it
 * found nothing; null: nothing for the pointer.
 */
export function pickHover(want: number, o: { need: (slot: number) => boolean; refine: () => boolean; busy: boolean;
  near: () => number | null }): { slot: number; refine: boolean; prefetch: boolean } | null {
  if (o.need(want)) return { slot: want, refine: false, prefetch: false };
  if (o.refine()) return { slot: want, refine: true, prefetch: false };
  if (o.busy) return null;
  const s = o.near();
  return s === null ? null : { slot: s, refine: false, prefetch: true };
}

/** Whether the pointer has rested on its slot long enough to refine (1 ms slack for timer rounding). */
export function rested(since: number, now: number, restMs = REST_MS): boolean {
  return now - since >= restMs - 1;
}

/** A refine's estimated cost: a keyframe request's fixed part plus decoding from the keyframe before; and its budget. */
export function refineEstimate(o: { target: number; keyBefore: number; fps: number; fixedMs: number; frameMs: number;
  playing: boolean }): { cost: number; budget: number; fits: boolean } {
  const frames = Math.max(1, (o.target - o.keyBefore) * o.fps);
  const cost = o.fixedMs + frames * o.frameMs;
  const budget = o.playing ? BUDGET_PLAYING : BUDGET_PAUSED;
  return { cost, budget, fits: cost <= budget };
}

/** ms until the worker should close after the pointer left (0: at once, also when it was never hovered). */
export function idleLeft(lastHover: number | null | undefined, now: number, idleMs = IDLE_MS): number {
  return lastHover === undefined || lastHover === null ? 0 : idleMs - (now - lastHover);
}

export type PassWait = '' | 'off' | 'hidden' | 'pointer' | 'busy' | 'playing';

/** The pass's gates, asked lazily in this order. */
export interface PassGates {
  /** The pass may run (this tile sets the clock, not turned off by a test). */
  on?: () => boolean;
  hidden?: () => boolean;
  /** The pointer drags on the bar. */
  dragging?: () => boolean;
  /** Playback needs the CPU. */
  busy?: () => boolean;
  /** Sweeps decode on the GPU's video decoder, which playback is using now. */
  hwPlaying?: () => boolean;
}

/** Why the pass waits now ('' when it may decode); `sweep`: for a sweep, which also waits while playing on the GPU. */
export function passWhy(g: PassGates, sweep = false): PassWait {
  if (g.on && !g.on()) return 'off';
  if (g.hidden && g.hidden()) return 'hidden';
  if (g.dragging && g.dragging()) return 'pointer';
  if (g.busy && g.busy()) return 'busy';
  if (sweep && g.hwPlaying && g.hwPlaying()) return 'playing';
  return '';
}

/** Share of the time the pass may decode after a request of this kind: sweeps more while the pointer rests, paused. */
export function passDuty(o: { sweep: boolean; hovering: boolean; dragging: boolean; playing: boolean }): number {
  if (!o.sweep) return PASS_DUTY_KEYS;
  return o.hovering && !o.dragging && !o.playing ? PASS_DUTY_HOVER : PASS_DUTY;
}

export interface PassLast { end: number; wall: number; cost: number; sweep: boolean }

export interface PassPacer {
  readonly last: PassLast;
  readonly paused: PassWait;
  readonly since: number;
  /** A pass request that began at `startedAt` replied; cost: its wall time, or the CPU it reports when that is more.
   *  Returns the wall time. */
  record(startedAt: number, cpu: number | undefined, sweep: boolean): number;
  /** When the next request may start: the last one's cost spread over 1 / duty of the time since it began. */
  notBefore(duty: (sweep: boolean) => number): number;
  pause(why: PassWait): void;
  resume(): void;
  /** A pause shorter than `idleMs` keeps the worker. */
  keepsWorker(idleMs?: number): boolean;
}

export function createPassPacer(clock: Clock): PassPacer {
  let last: PassLast = { end: 0, wall: 0, cost: 0, sweep: false };
  let paused: PassWait = '';
  let since = 0;
  return {
    get last() { return last; },
    get paused() { return paused; },
    get since() { return since; },
    record(startedAt, cpu, sweep) {
      const end = clock.now();
      const wall = end - startedAt;
      last = { end, wall, cost: Math.max(wall, typeof cpu === 'number' && Number.isFinite(cpu) ? cpu : 0), sweep };
      return wall;
    },
    notBefore: (duty) => last.end + Math.max(0, last.cost / duty(last.sweep) - last.wall),
    pause(why) { if (paused !== why) { paused = why; since = clock.now(); } },
    resume() { paused = ''; },
    keepsWorker: (idleMs = IDLE_MS) => clock.now() - since < idleMs,
  };
}

/** The pass's keyframe order: a cancelled slot first, then coarse to fine; `at` moves past slots done. */
export interface PassCursor { order: number[]; at: number; tried: Set<number>; retry: number | null }

/** The next slot the keyframe pass asks for, skipping answered and tried slots (advances `c.at`), or null. */
export function passNext(c: PassCursor, need: (slot: number) => boolean): number | null {
  if (c.retry !== null && !c.tried.has(c.retry) && need(c.retry)) return c.retry;
  for (; c.at < c.order.length; c.at++) {
    const s = c.order[c.at];
    if (!c.tried.has(s) && need(s)) return s;
  }
  return null;
}

/**
 * Host keyframe runs pay off when the known GOPs give at most RUN_KEYS_PER_SLOT keyframes per slot (one ffmpeg start
 * for several keyframes instead of one per slot); with more per slot a run decodes keyframes no slot needs.
 */
export function runsPay(keys: readonly Key[], X: number): boolean {
  const gaps: number[] = [];
  for (const k of keys) if (typeof k.next === 'number') gaps.push(k.next - k.t);
  if (gaps.length < 3) return false;
  gaps.sort((a, b) => a - b);
  return X / gaps[gaps.length >> 1] <= RUN_KEYS_PER_SLOT;
}

/** A run starts at the first slot of the gap that holds `slot`, so it fills forward without overlap. */
export function runFrom(slot: number, tried: Set<number>, need: (slot: number) => boolean): number {
  let s = slot;
  while (s > 0 && !tried.has(s - 1) && need(s - 1)) s--;
  return s;
}

export interface FillSweep { slot: number; t: number; to: number; gpu: boolean }

/**
 * The fill's next sweep once the keyframe pass has nothing left. First the floor, coarse to fine: one sweep per GOP
 * holding a floor slot still `open`, from the GOP's first open slot to its last (the decode from the keyframe is
 * paid once per GOP). Then, coarse to fine, a stretch from the next open slot to the first known keyframe
 * FILL_CHUNK_MS of estimated decoding later (or the end). gpu: worth starting the GPU for, on the software estimate
 * `estFrameMs`; `sweepFrameMs`: what sweeps measured. Null when no slot is open.
 */
export function fillPlan(o: { grid: Grid; keys: KeyIndex; open: (slot: number) => boolean; floor: readonly number[];
  order: readonly number[]; estFrameMs: number; sweepFrameMs: number }): { phase: 'floor' | 'rest'; sweep: FillSweep } | null {
  const { grid: g, keys, open } = o;
  const sweep = (slot: number, to: number): FillSweep => {
    const t = g.target(slot);
    return { slot, t, to, gpu: (to - keys.before(t)) * g.fps * o.estFrameMs >= GPU_WORTH_MS };
  };
  const end = g.startT + g.duration;
  const openIn = (a: number, b: number) => {
    for (let s = 0; s < g.n; s++) if (open(s) && g.target(s) >= a && g.target(s) < b) return true;
    return false;
  };
  const f = o.floor.find(open);
  if (f !== undefined) {
    const T = g.target(f);
    const kp = keys.before(T);
    const kn = keys.after(T, end);
    let first = f;
    for (let s = g.slotOf(kp - g.startT); s < f; s++) if (g.target(s) >= kp && open(s)) { first = s; break; }
    let last = f;
    if (kn !== null) for (let s = f + 1; s < g.n && g.target(s) < kn; s++) if (open(s)) last = s;
    return { phase: 'floor', sweep: sweep(first, g.start(last + 1)) };
  }
  const slot = o.order.find(open);
  if (slot === undefined) return null;
  const t = g.target(slot);
  const kp = keys.before(t);
  // Up to a known keyframe past the chunk, or one whose GOP has nothing left to fill; then to the last open slot.
  let to = end + 1;
  for (const k of keys.list) {
    if (k.t <= t) continue;
    const kn = keys.after(k.t, end);
    if ((k.t - kp) * g.fps * o.sweepFrameMs >= FILL_CHUNK_MS || (kn !== null && !openIn(k.t, kn))) { to = k.t; break; }
  }
  let last = slot;
  for (let s = slot + 1; s < g.n && g.start(s) < to; s++) if (open(s)) last = s;
  return { phase: 'rest', sweep: sweep(slot, Math.min(to, g.start(last + 1))) };
}

/** One named timer on the clock: set() replaces a pending one. */
export interface Timer { readonly active: boolean; set(fn: () => void, ms: number): void; clear(): void }

export function createTimer(clock: Clock): Timer {
  let id: TimerId = null;
  let live = false;
  return {
    get active() { return live; },
    set(fn, ms) {
      if (live) clock.clearTimer(id);
      live = true;
      const mine = clock.setTimer(() => { if (id !== mine) return; live = false; id = null; fn(); }, Math.max(0, ms));
      id = mine;
    },
    clear() { if (live) clock.clearTimer(id); live = false; id = null; },
  };
}
