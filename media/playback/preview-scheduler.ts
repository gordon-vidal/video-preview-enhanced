import { FALLBACK_FPS } from './frameRate';
import type { Clock, TimerId } from './clock';

export const REST_MS = 250;
export const BUDGET_PLAYING = 500;
export const BUDGET_PAUSED = 2000;
export const PASS_DELAY_MS = 3000;
export const PASS_RETRY_MS = 500;
export const PASS_WATCH_MS = 100;
/** KEYS: keyframe asks are cheap per picture (at a quarter, a 1 h 1080p HEVC bar took 93 s instead of 46 s). */
export const PASS_DUTY = 0.25;
export const PASS_DUTY_HOVER = 0.5;
export const PASS_DUTY_KEYS = 0.5;
export const RUN_KEYS_PER_SLOT = 1.25;
export const FLOOR = 20;
export const FILL_CHUNK_MS = 1000;
/** GPU start-up costs about 0.2-0.3 s of CPU. */
export const GPU_WORTH_MS = 300;
export const IDLE_MS = 20e3;
export const HOVER_DEBOUNCE_MS = 40;
export const BUSY_RETRY_MS = 500;
export const NEAR_RADIUS = 4;

export function interval(d: number, fps?: number): number {
  return Math.max(d / 240, Math.min(2, d / 20), 1 / (fps || FALLBACK_FPS));
}

export function coarseToFine(n: number): number[] {
  const out: number[] = [];
  const seen = new Uint8Array(n);
  for (let div = 1; out.length < n && div <= 2 * n; div *= 2) {
    for (let k = 0; k < div; k++) {
      const i = Math.min(n - 1, Math.floor(((k + 0.5) / div) * n));
      if (!seen[i]) {
        seen[i] = 1;
        out.push(i);
      }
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
  slotOf(rel: number): number;
  start(slot: number): number;
  target(slot: number): number;
  floorSlots(): number[];
}

export function createGrid(o: { duration: number; startT: number; fps?: number }): Grid {
  const fps = o.fps || FALLBACK_FPS;
  const X = interval(o.duration, o.fps);
  const n = Math.max(1, Math.ceil(o.duration / X - 1e-9));
  return {
    X,
    n,
    startT: o.startT,
    duration: o.duration,
    fps,
    slotOf: (rel) => Math.max(0, Math.min(n - 1, Math.floor(rel / X))),
    start: (slot) => o.startT + slot * X,
    target: (slot) => o.startT + Math.max(0, Math.min((slot + 0.5) * X, o.duration - 1 / fps)),
    floorSlots() {
      const f = Math.min(n, FLOOR);
      return coarseToFine(f).map((k) => Math.min(n - 1, Math.floor(((k + 0.5) / f) * n)));
    },
  };
}

/** `next`: null = none, undefined = not known yet. */
export interface Key {
  t: number;
  next: number | null | undefined;
}

export interface KeyIndex {
  readonly list: readonly Key[];
  add(t: number, next?: number | null): void;
  gop(time: number): { kp: number; kn: number | null } | null;
  nearer(time: number): number | null;
  before(time: number): number;
  /** `end` + 1: none to the end of the file. */
  after(time: number, end: number): number | null;
}

export function createKeyIndex(startT: number): KeyIndex {
  const list: Key[] = [];
  const tAt = (i: number) => list[i]?.t ?? Infinity;
  const gop = (time: number) => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tAt(mid) <= time) lo = mid + 1;
      else hi = mid;
    }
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
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tAt(mid) < t) lo = mid + 1;
        else hi = mid;
      }
      let k = list[lo];
      if (!k || k.t !== t) {
        k = { t, next: undefined };
        list.splice(lo, 0, k);
      }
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
      for (const k of list) {
        if (k.t <= time) kp = k.t;
        else break;
      }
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

export function nearestOpen(want: number, n: number, radius: number, need: (slot: number) => boolean): number | null {
  for (let d = 1; d <= radius; d++) {
    for (const s of [want + d, want - d]) if (s >= 0 && s < n && need(s)) return s;
  }
  return null;
}

export function pickHover(
  want: number,
  o: { need: (slot: number) => boolean; refine: () => boolean; busy: boolean; near: () => number | null },
): { slot: number; refine: boolean; prefetch: boolean } | null {
  if (o.need(want)) return { slot: want, refine: false, prefetch: false };
  if (o.refine()) return { slot: want, refine: true, prefetch: false };
  if (o.busy) return null;
  const s = o.near();
  return s === null ? null : { slot: s, refine: false, prefetch: true };
}

/** 1 ms slack for timer rounding. */
export function rested(since: number, now: number, restMs = REST_MS): boolean {
  return now - since >= restMs - 1;
}

export function refineEstimate(o: {
  target: number;
  keyBefore: number;
  fps: number;
  fixedMs: number;
  frameMs: number;
  playing: boolean;
}): { cost: number; budget: number; fits: boolean } {
  const frames = Math.max(1, (o.target - o.keyBefore) * o.fps);
  const cost = o.fixedMs + frames * o.frameMs;
  const budget = o.playing ? BUDGET_PLAYING : BUDGET_PAUSED;
  return { cost, budget, fits: cost <= budget };
}

export function idleLeft(lastHover: number | null | undefined, now: number, idleMs = IDLE_MS): number {
  return lastHover === undefined || lastHover === null ? 0 : idleMs - (now - lastHover);
}

export type PassWait = '' | 'off' | 'hidden' | 'pointer' | 'busy' | 'playing';

export interface PassGates {
  on?: () => boolean;
  hidden?: () => boolean;
  dragging?: () => boolean;
  busy?: () => boolean;
  hwPlaying?: () => boolean;
}

export function passWhy(g: PassGates, sweep = false): PassWait {
  if (g.on && !g.on()) return 'off';
  if (g.hidden && g.hidden()) return 'hidden';
  if (g.dragging && g.dragging()) return 'pointer';
  if (g.busy && g.busy()) return 'busy';
  if (sweep && g.hwPlaying && g.hwPlaying()) return 'playing';
  return '';
}

export function passDuty(o: { sweep: boolean; hovering: boolean; dragging: boolean; playing: boolean }): number {
  if (!o.sweep) return PASS_DUTY_KEYS;
  return o.hovering && !o.dragging && !o.playing ? PASS_DUTY_HOVER : PASS_DUTY;
}

export interface PassLast {
  end: number;
  wall: number;
  cost: number;
  sweep: boolean;
}

export interface PassPacer {
  readonly last: PassLast;
  readonly paused: PassWait;
  readonly since: number;
  record(startedAt: number, cpu: number | undefined, sweep: boolean): number;
  notBefore(duty: (sweep: boolean) => number): number;
  pause(why: PassWait): void;
  resume(): void;
  keepsWorker(idleMs?: number): boolean;
}

export function createPassPacer(clock: Clock): PassPacer {
  let last: PassLast = { end: 0, wall: 0, cost: 0, sweep: false };
  let paused: PassWait = '';
  let since = 0;
  return {
    get last() {
      return last;
    },
    get paused() {
      return paused;
    },
    get since() {
      return since;
    },
    record(startedAt, cpu, sweep) {
      const end = clock.now();
      const wall = end - startedAt;
      last = { end, wall, cost: Math.max(wall, typeof cpu === 'number' && Number.isFinite(cpu) ? cpu : 0), sweep };
      return wall;
    },
    notBefore: (duty) => last.end + Math.max(0, last.cost / duty(last.sweep) - last.wall),
    pause(why) {
      if (paused !== why) {
        paused = why;
        since = clock.now();
      }
    },
    resume() {
      paused = '';
    },
    keepsWorker: (idleMs = IDLE_MS) => clock.now() - since < idleMs,
  };
}

export interface PassCursor {
  order: number[];
  at: number;
  tried: Set<number>;
  retry: number | null;
}

export function passNext(c: PassCursor, need: (slot: number) => boolean): number | null {
  if (c.retry !== null && !c.tried.has(c.retry) && need(c.retry)) return c.retry;
  for (; c.at < c.order.length; c.at++) {
    const s = c.order[c.at];
    if (s !== undefined && !c.tried.has(s) && need(s)) return s;
  }
  return null;
}

export function runsPay(keys: readonly Key[], X: number): boolean {
  const gaps: number[] = [];
  for (const k of keys) if (typeof k.next === 'number') gaps.push(k.next - k.t);
  if (gaps.length < 3) return false;
  gaps.sort((a, b) => a - b);
  const median = gaps[gaps.length >> 1];
  return median !== undefined && X / median <= RUN_KEYS_PER_SLOT;
}

export function runFrom(slot: number, tried: Set<number>, need: (slot: number) => boolean): number {
  let s = slot;
  while (s > 0 && !tried.has(s - 1) && need(s - 1)) s--;
  return s;
}

export interface FillSweep {
  slot: number;
  t: number;
  to: number;
  gpu: boolean;
}

export function fillPlan(o: {
  grid: Grid;
  keys: KeyIndex;
  open: (slot: number) => boolean;
  floor: readonly number[];
  order: readonly number[];
  estFrameMs: number;
  sweepFrameMs: number;
}): { phase: 'floor' | 'rest'; sweep: FillSweep } | null {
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
    for (let s = g.slotOf(kp - g.startT); s < f; s++)
      if (g.target(s) >= kp && open(s)) {
        first = s;
        break;
      }
    let last = f;
    if (kn !== null) for (let s = f + 1; s < g.n && g.target(s) < kn; s++) if (open(s)) last = s;
    return { phase: 'floor', sweep: sweep(first, g.start(last + 1)) };
  }
  const slot = o.order.find(open);
  if (slot === undefined) return null;
  const t = g.target(slot);
  const kp = keys.before(t);
  let to = end + 1;
  for (const k of keys.list) {
    if (k.t <= t) continue;
    const kn = keys.after(k.t, end);
    if ((k.t - kp) * g.fps * o.sweepFrameMs >= FILL_CHUNK_MS || (kn !== null && !openIn(k.t, kn))) {
      to = k.t;
      break;
    }
  }
  let last = slot;
  for (let s = slot + 1; s < g.n && g.start(s) < to; s++) if (open(s)) last = s;
  return { phase: 'rest', sweep: sweep(slot, Math.min(to, g.start(last + 1))) };
}

export interface Timer {
  readonly active: boolean;
  set(fn: () => void, ms: number): void;
  clear(): void;
}

export function createTimer(clock: Clock): Timer {
  let id: TimerId = null;
  let live = false;
  return {
    get active() {
      return live;
    },
    set(fn, ms) {
      if (live) clock.clearTimer(id);
      live = true;
      const mine = clock.setTimer(
        () => {
          if (id !== mine) return;
          live = false;
          id = null;
          fn();
        },
        Math.max(0, ms),
      );
      id = mine;
    },
    clear() {
      if (live) clock.clearTimer(id);
      live = false;
      id = null;
    },
  };
}
