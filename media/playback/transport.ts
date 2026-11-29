import { atEnd, engineLoops, natural } from '../autoplay.js';

export type EndReason = 'natural' | 'stopped' | 'error';
export type EndReport = {
  reason: EndReason;
  natural: boolean;
  stopped: boolean;
  terminal: boolean;
  ran: number;
};

type Range = {
  a: number | null;
  b: number | null;
  wrapTarget(time: number, playing: boolean): number | null;
};

export function playbackPhase(s: {
  scrubbing: boolean; playing: boolean; follower: boolean; video: boolean;
  shown: boolean; seeking: boolean; waking: boolean;
}) {
  if (s.scrubbing) return 'scrubbing';
  if (!s.playing) return 'paused';
  if (s.follower) return 'playing';
  if (s.video && !s.shown) return 'loading';
  if (s.video && s.seeking) return 'seeking';
  if (s.waking) return 'waking';
  return 'playing';
}

export function decoderEnd(s: {
  playing: boolean; queued: boolean; pending: boolean; eof: boolean;
  now: number; decoded: number; declared: number; start: number; duration: number; fps: number;
}) {
  if (!s.playing || s.queued || s.pending) return null;
  const drained = s.eof && s.now >= s.decoded;
  if (!drained && !(s.now > s.declared + (s.eof ? 0.5 : 1.5))) return null;
  const at = drained ? s.decoded : s.declared;
  return { at, drained, reason: classifyEnd(at, s.start, s.duration, s.fps, s.eof) };
}

export function decodedEnd(start: number, fps: number, lastPicture?: number, audioEnd?: number): number {
  return Math.max(start, lastPicture === undefined ? -Infinity : lastPicture + 1 / fps, audioEnd ?? -Infinity);
}

export function classifyEnd(at: number, start: number, duration: number, fps: number, terminal: boolean): EndReason {
  return !terminal || (duration > 0 && at < start + duration - Math.max(2 / fps, 0.5)) ? 'stopped' : 'natural';
}

export function endReport(reason: EndReason, at: number, runFrom: number, terminal: boolean, hidden: boolean): EndReport {
  const ran = Number.isFinite(runFrom) ? at - runFrom : Infinity;
  return { reason, ran, terminal, stopped: reason !== 'natural',
    natural: reason === 'natural' && terminal && natural({ playing: true, ran, hidden }) };
}

export function reportedReason(info?: { reason?: EndReason; stopped?: boolean }): EndReason {
  return info?.reason ?? (info?.stopped ? 'stopped' : 'natural');
}

export function createErrorTracker() {
  let generation: number | undefined;
  let position: number | undefined;
  let count = 0;
  let stoppedGeneration: number | undefined;
  return {
    record(gen: number, spot: number | undefined) {
      if (stoppedGeneration === gen) return { count, action: 'ignore' } as const;
      count = generation === gen && position === spot ? count + 1 : 1;
      generation = gen;
      position = spot;
      if (count < 3) return { count, action: 'retry' } as const;
      stoppedGeneration = gen;
      return { count, action: 'stop' } as const;
    },
    stopped: (gen: number) => stoppedGeneration === gen,
  };
}

export function playFrom(s: {
  atEnd: boolean; pending: boolean; start: number; stop?: number; reason?: EndReason; playing?: boolean;
}): number | null {
  if (s.playing) return null;
  if (s.reason === 'error') return s.stop ?? null;
  if (s.pending) return null;
  if (s.reason === 'stopped') return s.stop ?? null;
  return s.atEnd || s.reason === 'natural' ? s.start : null;
}

export function decoderLoop(tiles: number, mode: string | boolean, rangeSet = false): boolean {
  return tiles < 2 && engineLoops(mode === true ? 'loop' : mode, rangeSet);
}

export function loopTime(now: number, start: number, end: number): number {
  return end > start ? start + (now - end) % (end - start) : start;
}

export function createLoopProgress() {
  let mark = 0;
  return (shown: number, hasAudio: boolean) => {
    const again = shown > mark || hasAudio;
    mark = shown;
    return again;
  };
}

export function abWrap(range: Range, time: number, playing: boolean): number | null {
  return range.wrapTarget(time, playing);
}

export function decoderRange(s: {
  range?: { start: number; end: number }; playing: boolean; follower: boolean; pending: boolean;
  now: number; next?: number; lastPicture?: number; eof: boolean; fps: number;
}) {
  if (!s.range || !s.playing || s.follower || s.pending) return { limit: Infinity, wrap: null };
  const limit = s.range.end + 1e-6;
  const next = s.next ?? (s.eof && s.lastPicture !== undefined
    ? Math.max(limit, s.lastPicture + 1 / s.fps) : Infinity);
  return { limit, wrap: (s.next === undefined || s.next > limit) && s.now >= next ? s.range.start : null };
}

export function endAction(reason: EndReason, mode: string, range: Range) {
  if (reason !== 'natural') return { action: 'stopped' } as const;
  const rangeEnd = atEnd({ mode, a: range.a, b: range.b, natural: false });
  if (rangeEnd.action === 'ab') return rangeEnd;
  if (mode === 'loop') return { action: 'loop', to: 0 } as const;
  return { action: 'end' } as const;
}

export function autoplayNext(s: { mode?: string; natural: boolean; visible?: boolean; rate?: number; file?: boolean }) {
  return atEnd({ mode: s.mode, a: null, b: null, natural: s.natural, hidden: !s.visible,
    rate: s.rate ?? 0, file: !!s.file }).action === 'next';
}

export function initialAutoplay(goto: boolean, fromNext: boolean, autoplay: boolean): boolean {
  return !goto && (fromNext || autoplay);
}

export function autoplayReady(pending: boolean, shown: boolean, isClock: boolean): boolean {
  return pending && shown && isClock;
}

export function createVisibilityPlayback(visible: boolean) {
  let autoPaused = false;
  return {
    update(next: boolean, playing: boolean): 'pause' | 'resume' | null {
      if (next === visible) return null;
      visible = next;
      if (!visible) {
        autoPaused = playing;
        return autoPaused ? 'pause' : null;
      }
      const resume = autoPaused;
      autoPaused = false;
      return resume ? 'resume' : null;
    },
    visible: () => visible,
    willResume: () => autoPaused,
    forgetResume() { autoPaused = false; },
  };
}

export type WhenSlow = 'every' | 'skip';

export interface CatchUpState {
  behindUntil: number;
  autoEvery: boolean;
  nonRef: boolean;
  nonRefAt: number;
  nonRefOffAt: number;
  nonRefHold: number;
  fast: boolean;
  skips: number[];
}

export interface LateFacts {
  now: number;
  whenSlow: WhenSlow;
  /** Clock minus the due picture's time, seconds. */
  lateBy: number;
  /** WebAssembly decoding: the only decoder that can drop non-reference frames or deblocking. */
  soft: boolean;
  remote: boolean;
  /** Decode speed in media time (1 = real time), when measured. */
  speed?: number | null;
  fastAllowed: boolean;
  skipping: boolean;
}

export interface LateDecision {
  autoEvery: boolean;
  nonRef: boolean | null;
  fast: boolean;
  action: 'wait' | 'skip' | null;
}

const BEHIND_MS = 3000;
const SKIP_WINDOW_MS = 6000;
const SKIPS_TOO_MANY = 3;
const TOO_SLOW = 0.75;
const SKIP_LATE_S = 0.6;
const NONREF_SETTLE_MS = 2000;
const HOLD_MS = 5000;
const HOLD_MAX_MS = 60000;

export function createCatchUp() {
  const state: CatchUpState = {
    behindUntil: 0, autoEvery: false, nonRef: false, nonRefAt: 0, nonRefOffAt: 0, nonRefHold: HOLD_MS, fast: false,
    skips: [],
  };
  const every = (whenSlow: WhenSlow) => whenSlow === 'every' || state.autoEvery;
  const behind = (now: number) => !!state.behindUntil && now < state.behindUntil;
  const setNonRef = (on: boolean, now: number) => {
    // Falling behind again soon after recovering keeps non-reference frames off for longer each time.
    if (on && state.nonRefOffAt && now - state.nonRefOffAt < HOLD_MS) {
      state.nonRefHold = Math.min(HOLD_MAX_MS, state.nonRefHold * 2);
    }
    state.nonRef = on;
    state.nonRefAt = now;
    if (!on) state.nonRefOffAt = now;
  };
  return {
    state,
    every,
    behind,
    markBehind(now: number) { state.behindUntil = now + BEHIND_MS; },
    clearBehind() { state.behindUntil = 0; },
    everyFrame: (now: number, playing: boolean, whenSlow: WhenSlow) => playing && every(whenSlow) && behind(now),
    setNonRef,
    setFast(on: boolean): boolean {
      if (state.fast === on) return false;
      state.fast = on;
      return true;
    },
    late(f: LateFacts): LateDecision {
      state.behindUntil = f.now + BEHIND_MS;
      const recentSkips = state.skips.filter((x) => f.now - x < SKIP_WINDOW_MS).length;
      // Skipping only helps near real time; far below it every keyframe jump lands too late. A remote stream's late
      // frames are a link stall, not slow decoding.
      const tooSlow = !f.remote && ((f.speed !== undefined && f.speed !== null && f.speed < TOO_SLOW)
        || recentSkips >= SKIPS_TOO_MANY);
      const out: LateDecision = { autoEvery: false, nonRef: null, fast: false, action: null };
      if (f.whenSlow === 'skip' && tooSlow && !state.autoEvery) {
        state.autoEvery = true;
        out.autoEvery = true;
      }
      if (f.whenSlow === 'skip' && !state.autoEvery && f.soft && !state.nonRef) {
        setNonRef(true, f.now);
        out.nonRef = true;
      } else if (state.nonRef && every(f.whenSlow)) {
        setNonRef(false, f.now);
        out.nonRef = false;
      }
      if (f.fastAllowed && f.soft && !state.fast) {
        state.fast = true;
        out.fast = true;
      }
      if (every(f.whenSlow)) out.action = 'wait';
      else if (!f.remote && f.lateBy > SKIP_LATE_S && !f.skipping
        && !(state.nonRef && f.now - state.nonRefAt < NONREF_SETTLE_MS)) out.action = 'skip';
      return out;
    },
    /** Caught up for a while: which of non-reference dropping and fast preview to turn off. */
    settle(now: number) {
      const since = (ms: number) => !state.behindUntil || now > state.behindUntil + ms;
      return { nonRef: state.nonRef && since(state.nonRefHold), fast: state.fast && since(HOLD_MS) };
    },
    skipped(now: number) {
      state.skips = [...state.skips.filter((x) => now - x < SKIP_WINDOW_MS), now].slice(-SKIPS_TOO_MANY);
    },
    nothingToSkip() { state.autoEvery = true; },
    /** A user seek, pause, rate or setting change: a new episode. Keyframe skips do not call this. */
    reset() {
      state.autoEvery = false;
      state.behindUntil = 0;
      state.skips = [];
    },
    snapshot: (whenSlow: WhenSlow) => ({
      mode: every(whenSlow) ? 'every' as const : 'skip' as const, nonRef: state.nonRef, fast: state.fast,
    }),
  };
}

export type CatchUp = ReturnType<typeof createCatchUp>;
