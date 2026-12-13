import { FALLBACK_FPS } from './frameRate';
import type { Clock } from './clock';
import { presentation, timelineSec, type TimelineLoop, type TimelineSec } from './timeline';

export const LOCK_STALL_MS = 3000;

export interface TileSync {
  startT: number | null;
  shownT: number | null;
  pauseT: number;
  seekTarget: number | null;
  nextQueuedT: number | null;
  eof: boolean;
  gen: number;
  fps: number;
  shownCount?: number;
  current?: boolean;
}

export function followerTime(
  clockTime: number,
  clockOffset: number,
  tileOffset: number,
  tileRate: number,
  nudge = presentation.followerNudge,
): number {
  return clockTime - clockOffset + tileOffset + nudge / tileRate;
}

export function clockPosition(cs: Pick<TileSync, 'startT' | 'shownT' | 'seekTarget'>, now: () => number): number {
  return (cs.shownT !== null && cs.seekTarget === null ? cs.shownT : now()) - (cs.startT || 0);
}

export function clockIdOf(tiles: readonly string[], clockId?: string | null): string | undefined {
  return clockId && tiles.includes(clockId) ? clockId : tiles[0];
}

export function leaderOf(tiles: readonly string[], clockId: string | null | undefined, id: string): string | null {
  const cid = clockIdOf(tiles, clockId);
  return tiles.length >= 2 && id !== cid ? (cid ?? null) : null;
}

export function soundIdOf(
  tiles: readonly string[],
  o: { source?: string | null; soundId?: string | null; clockId?: string | null },
): string | null {
  if (o.source && tiles.includes(o.source)) return o.source;
  if (o.soundId && tiles.includes(o.soundId)) return o.soundId;
  return clockIdOf(tiles, o.clockId) ?? null;
}

/** How far (s) a follower's picture may trail its clock and still count as in step. */
export const syncTolS = (fps: number): number => Math.max(0.12, 2 / fps);

/** Further behind than this (s), a follower seeks to its clock instead of catching up by playing on. */
export const LATE_S = 0.5;

/** Catching up within LATE_S, a follower shows its pictures at most this many times faster than the playback rate. */
export const NUDGE_RATE_MAX = 1.5;

export type CatchUpStep = 'in-sync' | 'nudge' | 'seek';

/**
 * The one catch-up rule for a playing follower whose picture trails its clock by `lagS` (Infinity: it has none): in
 * step, a bounded nudge (FollowerPacer), or a direct seek (PlaybackCore.correctDrift). No lag lets it fast-forward.
 */
export function catchUpStep(lagS: number, fps: number): CatchUpStep {
  if (!(lagS > syncTolS(fps))) return 'in-sync';
  return lagS > LATE_S ? 'seek' : 'nudge';
}

export function lagOf(st: TileSync, due: number): number | null {
  if (st.eof && st.nextQueuedT === null) return null;
  // Its next picture is not due yet (after a seek, a gap, another frame grid): it shows what is due.
  if (st.seekTarget === null && st.nextQueuedT !== null && st.nextQueuedT > due + 0.25 / st.fps) return null;
  const lag = st.seekTarget !== null || st.shownT === null ? Infinity : due - st.shownT;
  return lag > syncTolS(st.fps) ? lag : null;
}

/**
 * The latest picture a playing follower may show this tick, on its own timeline. Further than LATE_S behind its clock
 * it shows nothing more and waits to be sought (a sequential decoder would otherwise play the whole gap through).
 * Within it, a paced position runs at NUDGE_RATE_MAX times the playback rate from its picture, never past its clock.
 * Inactive (paused, a seek or jump landing, not a follower) it is reset: a seek's picture always lands.
 */
export class FollowerPacer {
  private pos: { t: number; ms: number } | null = null;

  reset(): void {
    this.pos = null;
  }

  limit(o: { active: boolean; clockT: number; shownT: number | null; ms: number; rate: number; fps: number }): number {
    if (!o.active || o.shownT === null) {
      this.pos = null;
      return Infinity;
    }
    const last = this.pos ?? { t: o.shownT, ms: o.ms };
    const ran = (Math.max(0, o.ms - last.ms) / 1000) * NUDGE_RATE_MAX * Math.max(0.01, o.rate);
    const t = Math.max(o.shownT, Math.min(last.t + ran, o.clockT));
    this.pos = { t, ms: o.ms };
    return o.clockT - o.shownT > LATE_S ? -Infinity : t + 0.25 / (o.fps > 0 ? o.fps : FALLBACK_FPS);
  }
}

/** Behind by more frames than this (or seeking, or without a picture), a running follower is off the group's cadence. */
export const CADENCE_LAG_FRAMES = 2;
/** Over a window of this many frame periods, the clock ran at real time if it advanced CADENCE_MIN of it. */
export const CADENCE_WINDOW_FRAMES = 4;
export const CADENCE_MIN = 0.9;
/** A gate closed by slow Compare playback opens again once the clock ran this many frames at real time, all in step. */
export const CADENCE_SUSTAIN_FRAMES = 8;

export function onCadence(st: TileSync, due: number): boolean {
  if (st.eof && st.nextQueuedT === null) return true;
  if (st.seekTarget !== null || st.shownT === null) return false;
  if (st.nextQueuedT !== null && st.nextQueuedT > due + 0.25 / st.fps) return true;
  return due - st.shownT <= CADENCE_LAG_FRAMES / st.fps;
}

/** Ready to start at real time: on its picture with the next one decoded. */
export function readyToRun(st: TileSync): boolean {
  return st.seekTarget === null && st.shownT !== null && (st.nextQueuedT !== null || st.eof);
}

/**
 * Whether a Compare group plays at real time, from what its clock and its tiles actually do: the sound tile is heard
 * only while it does (onSlowTile 'mute'). A start opens at once when every tile is ready to run, so a quick start adds
 * no delay; any tile off cadence, or a moving clock that runs below CADENCE_MIN, closes it; it opens again after
 * CADENCE_SUSTAIN_FRAMES of real-time clock with every tile in step. A clock standing still is no evidence: nothing
 * plays then.
 */
export class GroupCadence {
  private open = true;
  private ref: { sec: number; ms: number } | null = null;
  private runSec = 0;
  private leadIn = true;
  private standMs = 0;
  private jumped: { sec: number; ms: number } | null = null;

  get realTime(): boolean {
    return this.open;
  }

  reset(): boolean {
    this.open = true;
    this.ref = null;
    this.runSec = 0;
    this.leadIn = true;
    this.jumped = null;
    return true;
  }

  start(ready: boolean): boolean {
    this.reset();
    if (!ready) this.open = false;
    return this.open;
  }

  step(o: { ms: number; sec: number; rate: number; fps: number; offCadence: boolean }): boolean {
    const frame = 1 / (o.fps > 0 ? o.fps : FALLBACK_FPS);
    const ref = this.ref;
    const wall = ref ? ((o.ms - ref.ms) / 1000) * Math.max(0.01, o.rate) : 0;
    const ran = ref ? o.sec - ref.sec : 0;
    // A jump (a seek, a loop wrap) says nothing about the cadence, nor does the wait on its first picture after it.
    if (ref && (ran < -frame || ran > wall + CADENCE_WINDOW_FRAMES * frame)) {
      this.ref = { sec: o.sec, ms: o.ms };
      this.leadIn = true;
      this.standMs = o.ms;
      this.jumped = { sec: o.sec, ms: o.ms };
      return this.open;
    }
    if (o.offCadence && !this.afterJump(o, frame)) {
      this.open = false;
      this.runSec = 0;
      this.ref = { sec: o.sec, ms: o.ms };
      this.standMs = o.ms;
      return this.open;
    }
    if (!ref) {
      this.ref = { sec: o.sec, ms: o.ms };
      this.standMs = o.ms;
      return this.open;
    }
    if (this.leadIn) {
      if (ran <= 0) {
        this.standMs = o.ms;
        return this.open;
      }
      this.leadIn = false;
      const began = Math.min(this.standMs, o.ms - (frame * 1000) / Math.max(0.01, o.rate));
      this.ref = { sec: ref.sec, ms: Math.max(ref.ms, began) };
      return this.open;
    }
    if (wall < CADENCE_WINDOW_FRAMES * frame) return this.open;
    this.ref = { sec: o.sec, ms: o.ms };
    // The clock follows the shown picture: over a window it may read up to a frame short at full speed.
    if (ran < CADENCE_MIN * wall - frame) {
      if (ran > frame / 2) {
        this.open = false;
        this.runSec = 0;
      }
      return this.open;
    }
    if (!this.open) {
      this.runSec += ran;
      if (this.runSec >= CADENCE_SUSTAIN_FRAMES * frame - 1e-9) this.open = true;
    }
    return this.open;
  }

  /**
   * Within a jump's lead-in: until the clock ran CADENCE_WINDOW_FRAMES past it, or stood twice that long. A follower
   * started over at the jump (native ffmpeg: ~20 ms) is off cadence for a tick or two while it seeks.
   */
  private afterJump(o: { ms: number; sec: number; rate: number }, frame: number): boolean {
    const j = this.jumped;
    if (!j) return false;
    const window = CADENCE_WINDOW_FRAMES * frame;
    if (o.sec - j.sec < window && ((o.ms - j.ms) / 1000) * Math.max(0.01, o.rate) < 2 * window) return true;
    this.jumped = null;
    return false;
  }
}

/** The port of the tile the Compare group is heard through. */
export interface GatePort {
  setGroupGate?(realTime: boolean): void;
}

/**
 * Tells the sound tile whether its Compare group plays at real time (GroupCadence), once per change; a tile that
 * stops being the sound tile is let go open.
 */
export class SoundGate {
  private readonly cadence = new GroupCadence();
  private playing = false;
  private port: GatePort | null = null;
  private sent: boolean | null = null;

  constructor(private readonly report: (error: unknown) => void) {}

  /** A Compare start is heard at once only if `ready()`: every running tile can run at real time. */
  intent(group: boolean, ready: () => boolean, port: GatePort | null): void {
    if (!group) this.cadence.reset();
    else if (!this.playing) this.cadence.start(ready());
    this.playing = group;
    this.send(port, this.cadence.realTime);
  }

  step(o: Parameters<GroupCadence['step']>[0], port: GatePort | null): void {
    this.send(port, this.cadence.step(o));
  }

  private send(port: GatePort | null, realTime: boolean): void {
    if (port !== this.port) {
      if (this.port && this.sent === false) this.tell(this.port, true);
      this.port = port;
      this.sent = null;
    }
    if (!port || this.sent === realTime) return;
    this.sent = realTime;
    this.tell(port, realTime);
  }

  private tell(port: GatePort, realTime: boolean): void {
    try {
      port.setGroupGate?.(realTime);
    } catch (error) {
      this.report(error);
    }
  }
}

export interface FollowerView {
  key: object;
  id: string;
  st: TileSync | null;
  tileOffset: number;
}

export interface LockstepInput {
  clockKey: object;
  cs: TileSync;
  clockRel: number;
  clockOffset: number;
  followers: readonly FollowerView[];
  now: number;
}

export interface Sample {
  clockRel: number;
  clockOffset: number;
  virtual: boolean;
}

export function createSync({ clock }: { clock: Clock }) {
  let setupKey: string | null = null;
  const corrected = new Map<string, number>();
  const roles = new WeakMap<object, string | null>();
  const stalls = new Map<object, { mark: string; since: number }>();
  let lockClock: object | null = null;
  let lockGen = -1;
  let sample: Sample | null | undefined;
  let pacer: { sec: number; at: number; rate: number; frame: number } | null = null;

  const tilesOf = (key: string) => key.slice(0, key.lastIndexOf('|'));
  const pacedAt = (p: { sec: number; at: number; rate: number }, now: number) => p.sec + ((now - p.at) / 1000) * p.rate;

  return {
    /** tilesChanged also resets the decoders' loop flag. */
    setup(tiles: readonly string[], clockId: string | undefined) {
      const tilesKey = tiles.join(',');
      const key = `${tilesKey}|${clockId}`;
      if (key === setupKey) return null;
      const tilesChanged = setupKey === null || tilesOf(setupKey) !== tilesKey;
      setupKey = key;
      for (const id of [...corrected.keys()]) if (!tiles.includes(id)) corrected.delete(id);
      return { tilesChanged };
    },
    setUpFor(tiles: readonly string[]) {
      return setupKey !== null && tilesOf(setupKey) === tiles.join(',');
    },
    invalidate() {
      setupKey = null;
    },

    follow(decoder: object, leader: string | null) {
      if ((roles.get(decoder) ?? null) === leader) return false;
      roles.set(decoder, leader);
      return true;
    },

    correct(id: string, target: number, shown: number) {
      if (corrected.get(id) === target || !Number.isFinite(shown) || shown === target) return false;
      corrected.set(id, target);
      return true;
    },
    release(id: string) {
      corrected.delete(id);
    },
    reset() {
      setupKey = null;
      corrected.clear();
      stalls.clear();
      lockClock = null;
      lockGen = -1;
      pacer = null;
    },

    pace(o: { active: boolean; frame: number; fps: number; rate: number; now?: number }) {
      if (!o.active || !(o.fps > 0)) {
        pacer = null;
        return null;
      }
      const now = o.now ?? clock.now();
      if (!pacer || pacer.frame !== o.frame) pacer = { sec: o.frame / o.fps, at: now, rate: o.rate, frame: o.frame };
      else if (pacer.rate !== o.rate) pacer = { ...pacer, sec: pacedAt(pacer, now), at: now, rate: o.rate };
      const sec = pacedAt(pacer, now);
      return { sec, frame: Math.floor(sec * o.fps + 1e-6) };
    },
    paced(frame: number) {
      if (pacer) pacer.frame = frame;
    },
    pacedSec: (frame: number, fps: number) => (pacer && pacer.frame === frame && fps > 0 ? frame / fps : null),

    /** One sample of the clock per tick: every follower's time this tick comes from it. */
    begin(s: Sample | null) {
      sample = s;
    },
    end() {
      sample = undefined;
    },
    sample: () => sample ?? null,

    followerTimeOf(tile: { startT: number; tileOffset: number; fps: number }, live: () => Sample | null) {
      const s = sample === undefined ? live() : sample;
      if (!s) return null;
      return tile.startT + followerTime(s.clockRel, s.clockOffset, tile.tileOffset, tile.fps);
    },

    /** offCadence: a follower is off the group's cadence while the clock runs (GroupCadence). */
    lockstep(o: LockstepInput | null): { holdAt: number | null; lagging: string | null; offCadence: boolean } {
      if (!o) {
        stalls.clear();
        return { holdAt: null, lagging: null, offCadence: false };
      }
      const { cs } = o;
      if (cs.startT === null) return { holdAt: null, lagging: null, offCadence: false };
      if (o.clockKey !== lockClock || cs.gen !== lockGen) {
        lockClock = o.clockKey;
        lockGen = cs.gen;
        stalls.clear();
      }
      let lagging: string | null = null;
      let offCadence = false;
      for (const f of o.followers) {
        const { st } = f;
        if (!st) {
          stalls.delete(f.key);
          continue;
        }
        if (st.startT === null) continue;
        const due = st.startT + followerTime(o.clockRel, o.clockOffset, f.tileOffset, st.fps);
        if (!onCadence(st, due)) offCadence = true;
        const lag = lagOf(st, due);
        // Too far behind to catch up: it seeks (PlaybackCore.correctDrift); holding the group would only freeze it.
        if (lag === null || (Number.isFinite(lag) && catchUpStep(lag, st.fps) === 'seek')) {
          stalls.delete(f.key);
          continue;
        }
        const mark = `${st.gen}|${st.shownCount}|${st.nextQueuedT}|${st.seekTarget}`;
        const seen = stalls.get(f.key);
        if (!seen || seen.mark !== mark) {
          stalls.set(f.key, { mark, since: o.now });
          lagging ??= f.id;
        } else if (o.now - seen.since <= LOCK_STALL_MS) lagging ??= f.id;
      }
      // Not while the clock's own picture is about to jump: holding at the old picture would take its time back.
      const running = cs.shownT !== null && cs.seekTarget === null && cs.current !== false;
      offCadence &&= running;
      if (lagging === null || !running) return { holdAt: null, lagging, offCadence };
      return { holdAt: cs.shownT, lagging, offCadence: true };
    },
  };
}

export type Sync = ReturnType<typeof createSync>;

export const JOIN_LATENCY_MS = 250;
const JOIN_LEAD_MAX_MS = 8000;

export class JoinTiming {
  private latencyMs: number;
  private factor = 1;

  constructor(
    initialMs = JOIN_LATENCY_MS,
    private readonly weight = 0.3,
  ) {
    this.latencyMs = initialMs;
  }

  leadMs(): number {
    return Math.min(JOIN_LEAD_MAX_MS, (2 * this.latencyMs + 100) * this.factor);
  }

  leadSec(rate: number): TimelineSec {
    return timelineSec((this.leadMs() / 1000) * Math.max(0.01, rate));
  }

  landed(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) this.latencyMs += this.weight * (ms - this.latencyMs);
  }

  missed(): void {
    this.factor = Math.min(this.factor * 2, JOIN_LEAD_MAX_MS);
  }

  joined(): void {
    this.factor = 1;
  }
}

export type JoinStep = 'wait' | 'join' | 'retry';

/** All arguments are in shared TimelineSec (ADR 0007 Rule 1). */
export function joinStep(
  targetSec: TimelineSec,
  dueSec: TimelineSec,
  leadSec: TimelineSec,
  landing: boolean,
  opts: { readonly tickSec?: number; readonly loop?: TimelineLoop | null } = {},
): JoinStep {
  const tickSec = Math.max(0.016, opts.tickSec ?? 1 / 30);
  // Never joins outside the catch-up band: a late join would play the gap through.
  const joinTol = Math.min(landing ? tickSec : Math.max(2 * tickSec, leadSec * 0.25), LATE_S);
  const loop = opts.loop ?? null;
  if (loop && loop.end > loop.start) {
    const span = loop.end - loop.start;
    if (targetSec < loop.start - tickSec || targetSec > loop.end + tickSec) return 'retry';
    const rawBehind = dueSec - targetSec;
    const behind = rawBehind >= 0 ? rawBehind : rawBehind + span;
    if (behind <= joinTol) return 'join';
    const ahead = targetSec >= dueSec ? targetSec - dueSec : targetSec + span - dueSec;
    const waitCap = Math.max(2 * leadSec + tickSec, span <= 2 * leadSec + tickSec ? span : 0);
    return ahead <= waitCap ? 'wait' : 'retry';
  }
  const delta = targetSec - dueSec;
  if (delta > 2 * leadSec + tickSec) return 'retry';
  if (delta > 0) return 'wait';
  const late = -delta;
  return late <= joinTol ? 'join' : 'retry';
}

export class DriftPolicy {
  constructor(private readonly lateS = LATE_S) {}

  /** catchUpStep's 'seek': the picture trails the clock by more than LATE_S. */
  late(o: { shownSec: TimelineSec | null; dueSec: TimelineSec | null }): boolean {
    if (o.shownSec === null || o.dueSec === null) return false;
    return o.dueSec - o.shownSec > this.lateS;
  }
}
