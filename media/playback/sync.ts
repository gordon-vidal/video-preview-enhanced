import type { Clock } from './clock';
import { presentation } from './timeline';

// A lagging follower that shows no progress for this long stops holding the group (a seek that never lands).
export const LOCK_STALL_MS = 3000;

/** What a decoder reports for lockstep (media/engine.js syncState). */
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

export function followerTime(clockTime: number, clockOffset: number, tileOffset: number, tileRate: number,
  nudge = presentation.followerNudge): number {
  return clockTime - clockOffset + tileOffset + nudge / tileRate;
}

/** The clock's time relative to its start: its picture once its seek is done, else its running time. */
export function clockPosition(cs: Pick<TileSync, 'startT' | 'shownT' | 'seekTarget'>, now: () => number): number {
  return (cs.shownT !== null && cs.seekTarget === null ? cs.shownT : now()) - (cs.startT || 0);
}

export function clockIdOf(tiles: readonly string[], clockId?: string | null): string | undefined {
  return clockId && tiles.includes(clockId) ? clockId : tiles[0];
}

/** The tile a decoder follows: the clock in Compare, nobody for the clock or a single video. */
export function leaderOf(tiles: readonly string[], clockId: string | null | undefined, id: string): string | null {
  const cid = clockIdOf(tiles, clockId);
  return tiles.length >= 2 && id !== cid ? cid ?? null : null;
}

/** The tile that is heard: the adapter's sound source, else the tab's sound tile, else the clock. */
export function soundIdOf(tiles: readonly string[], o: { source?: string | null; soundId?: string | null;
  clockId?: string | null }): string | null {
  if (o.source && tiles.includes(o.source)) return o.source;
  if (o.soundId && tiles.includes(o.soundId)) return o.soundId;
  return clockIdOf(tiles, o.clockId) ?? null;
}

type StepTile = {
  gen: number; seekTarget: number | null; pauseT: number; shownT: number | null; eof: boolean; current?: boolean;
} & ({ nextQueuedT: number | null } | { queue: { t: number }[] });

/**
 * A follower already decoding for this step gets to show its picture before a correction. A picture shown before the
 * tile's last seek or jump (current false) does not continue into its queue: it is never kept, whatever its time.
 */
export function followerSeekAction(tile: StepTile, target: number, early: number, stepGen?: number):
  'wait' | 'keep' | 'seek' {
  const next = 'nextQueuedT' in tile ? tile.nextQueuedT : tile.queue[0]?.t ?? null;
  const shownFits = tile.shownT !== null && tile.shownT <= target + early + 1e-6;
  if (tile.gen === stepGen && (tile.seekTarget !== null
    || (next !== null ? next <= tile.pauseT + early : shownFits && !tile.eof))) return 'wait';
  if (tile.seekTarget === null && shownFits && tile.current !== false
    && (next !== null ? next > target + early : tile.eof)) return 'keep';
  return 'seek';
}

/** How far a playing follower is behind its due time, or null when it does not lag (done, waiting for its time). */
export function lagOf(st: TileSync, due: number): number | null {
  if (st.eof && st.nextQueuedT === null) return null;
  // Its next picture is not due yet (after a seek, a gap, another frame grid): it shows what is due.
  if (st.seekTarget === null && st.nextQueuedT !== null && st.nextQueuedT > due + 0.25 / st.fps) return null;
  const lag = st.seekTarget !== null || st.shownT === null ? Infinity : due - st.shownT;
  return lag > Math.max(0.12, 2 / st.fps) ? lag : null;
}

/** One follower: its decoder, and its sync state only while it plays inside its clip. */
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
  let pacer: { sec: number; at: number; rate: number; frame: number; last: number } | null = null;

  const tilesOf = (key: string) => key.slice(0, key.lastIndexOf('|'));
  const pacedAt = (p: { sec: number; at: number; rate: number }, now: number) => p.sec + ((now - p.at) / 1000) * p.rate;

  return {
    /** The tile list or clock changed since the last setup: tilesChanged also resets the decoders' loop flag. */
    setup(tiles: readonly string[], clockId: string | undefined) {
      const tilesKey = tiles.join(',');
      const key = `${tilesKey}|${clockId}`;
      if (key === setupKey) return null;
      const tilesChanged = setupKey === null || tilesOf(setupKey) !== tilesKey;
      setupKey = key;
      for (const id of [...corrected.keys()]) if (!tiles.includes(id)) corrected.delete(id);
      return { tilesChanged };
    },
    setUpFor(tiles: readonly string[]) { return setupKey !== null && tilesOf(setupKey) === tiles.join(','); },
    invalidate() { setupKey = null; },

    /** True when the decoder's leader changed: the page then sets its follower mode. */
    follow(decoder: object, leader: string | null) {
      if ((roles.get(decoder) ?? null) === leader) return false;
      roles.set(decoder, leader);
      return true;
    },

    /** A paused, settled Compare tile on another frame than its target is sought there once per target. */
    correct(id: string, target: number, shown: number) {
      if (corrected.get(id) === target || !Number.isFinite(shown) || shown === target) return false;
      corrected.set(id, target);
      return true;
    },
    release(id: string) { corrected.delete(id); },
    reset() { setupKey = null; corrected.clear(); stalls.clear(); lockClock = null; lockGen = -1; pacer = null; },

    /**
     * Compare plays while the clock tile is outside its clip (its offset): the shared time runs on the page's clock
     * until the clock tile comes in. `frame` is the tab's frame; a frame the pacer did not publish re-anchors it.
     */
    pace(o: { active: boolean; frame: number; fps: number; rate: number }) {
      if (!o.active || !(o.fps > 0)) { pacer = null; return null; }
      const now = clock.now();
      if (!pacer || pacer.frame !== o.frame) pacer = { sec: o.frame / o.fps, at: now, rate: o.rate, frame: o.frame, last: 0 };
      else if (pacer.rate !== o.rate) pacer = { ...pacer, sec: pacedAt(pacer, now), at: now, rate: o.rate };
      pacer.last = pacedAt(pacer, now);
      return { sec: pacer.last, frame: Math.floor(pacer.last * o.fps + 1e-6) };
    },
    /** The pacer published `frame` (clamped by the timeline): later ticks measure from there. */
    paced(frame: number) { if (pacer) pacer.frame = frame; },
    /** The paced shared time of the last tick, while the tab is still on its frame (between ticks it does not run on). */
    pacedSec: (frame: number) => (pacer && pacer.frame === frame ? pacer.last : null),

    /** One sample of the clock per tick: every follower's time this tick comes from it. */
    begin(s: Sample | null) { sample = s; },
    end() { sample = undefined; },
    sample: () => sample ?? null,

    /** A follower's media time from the tick's sample, or from `live` outside a tick. */
    followerTimeOf(tile: { startT: number; tileOffset: number; fps: number }, live: () => Sample | null) {
      const s = sample === undefined ? live() : sample;
      if (!s) return null;
      return tile.startT + followerTime(s.clockRel, s.clockOffset, tile.tileOffset, tile.fps);
    },

    /**
     * While playing, a follower more than max(0.12 s, 2 frames) behind the clock's picture holds the clock on its
     * picture, and the heard tile with it. One that makes no progress for LOCK_STALL_MS stops holding.
     * Returns the time to hold the clock at, or null; `lagging` names the first follower that holds.
     */
    lockstep(o: LockstepInput | null): { holdAt: number | null; lagging: string | null } {
      if (!o) { stalls.clear(); return { holdAt: null, lagging: null }; }
      const { cs } = o;
      if (cs.startT === null) return { holdAt: null, lagging: null };
      if (o.clockKey !== lockClock || cs.gen !== lockGen) { lockClock = o.clockKey; lockGen = cs.gen; stalls.clear(); }
      let lagging: string | null = null;
      for (const f of o.followers) {
        const { st } = f;
        if (!st) { stalls.delete(f.key); continue; }
        if (st.startT === null) continue;
        const due = st.startT + followerTime(o.clockRel, o.clockOffset, f.tileOffset, st.fps);
        if (lagOf(st, due) === null) { stalls.delete(f.key); continue; }
        const mark = `${st.gen}|${st.shownCount}|${st.nextQueuedT}|${st.seekTarget}`;
        const seen = stalls.get(f.key);
        if (!seen || seen.mark !== mark) { stalls.set(f.key, { mark, since: o.now }); lagging ??= f.id; }
        else if (o.now - seen.since <= LOCK_STALL_MS) lagging ??= f.id;
      }
      // Not while the clock's own picture is about to jump: holding at the old picture would take its time back.
      if (lagging === null || cs.shownT === null || cs.seekTarget !== null || cs.current === false) {
        return { holdAt: null, lagging };
      }
      return { holdAt: cs.shownT, lagging };
    },
  };
}

export type Sync = ReturnType<typeof createSync>;
