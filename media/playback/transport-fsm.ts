'use strict';

import type { AnchorWhy } from './media-clock';

/**
 * When a tile's pictures fall behind the clock under "show every frame":
 * - 'mute': the sound fades out and stops driving the clock; the pictures run at their own pace (every frame) and the
 *   sound comes back (from where the clock is then, never from earlier) once they keep up again.
 * - 'hold': the sound stops at the sample it reached and the clock goes back to the picture; the sound goes on from
 *   that same sample once the clock reaches it again (no sample twice, none skipped, but a gap at every hold).
 */
export type SlowTilePolicy = 'mute' | 'hold';

export const SLOW_TILE_DEFAULT: SlowTilePolicy = 'mute';

export function slowTilePolicy(value: unknown): SlowTilePolicy {
  return value === 'hold' ? 'hold' : SLOW_TILE_DEFAULT;
}

export type TransportState = 'paused' | 'playing' | 'buffering' | 'catching-up' | 'ended';

export type TransportEvent =
  | { readonly type: 'play'; readonly at: number }
  | { readonly type: 'pause' }
  /** A jump the viewer asked for (seek, step, loop, scrub): sound from before it may be heard again. */
  | { readonly type: 'seek'; readonly to: number; readonly playing: boolean }
  /** Same timeline, new anchor (a seek landing, the first picture, a rate change, a held follower). */
  | { readonly type: 'reanchor'; readonly at: number; readonly why: AnchorWhy }
  /** The pictures are behind the clock; shownT: the picture shown (null for a Compare follower: no own clock). */
  | { readonly type: 'slow'; readonly shownT: number | null }
  | { readonly type: 'caught-up' }
  /** The Compare group this tile sounds for plays below real time (a start ramping up, a held tile): GroupCadence. */
  | { readonly type: 'group-slow' }
  | { readonly type: 'group-real-time' }
  | { readonly type: 'underrun' }
  | { readonly type: 'refilled' }
  | { readonly type: 'ended' };

/** What the engine does for an event, in this order: mute, forget, stop, anchor. */
export interface TransportEffect {
  /** true / false: the sound stops / starts driving the clock and playing; null: unchanged. */
  readonly mute: boolean | null;
  /** A jump: the heard sound no longer bounds where the next sound may start. */
  readonly forgetHeard: boolean;
  /** Fade out what is scheduled (what was heard so far bounds the next start). */
  readonly stopAudio: boolean;
  readonly anchor: { readonly t: number; readonly why: AnchorWhy } | null;
}

const NONE: TransportEffect = Object.freeze({ mute: null, forgetHeard: false, stopAudio: false, anchor: null });
const fx = (o: Partial<TransportEffect>): TransportEffect => Object.freeze({ ...NONE, ...o });

/**
 * The one authority over starting, stopping and re-anchoring the sound (pure: no clock, no I/O; table-tested).
 * Every path that used to call stopAudio() and anchor() goes through an event here, so whether sound may be heard
 * twice is decided in one place: only 'seek' forgets what was heard.
 */
export class TransportFsm {
  private s: TransportState = 'paused';
  private muted = false;
  private groupSlow = false;

  constructor(readonly onSlowTile: SlowTilePolicy = SLOW_TILE_DEFAULT) {}

  get state(): TransportState {
    return this.s;
  }

  /**
   * The sound is muted ('mute') while this tile catches up, or while its Compare group plays below real time. Only
   * GroupCadence ends the group's part: a play, a seek or a pause leave it to the next measurement.
   */
  get soundMuted(): boolean {
    return this.muted || this.groupSlow;
  }

  dispatch(e: TransportEvent): TransportEffect {
    const was = this.soundMuted;
    const effect = this.apply(e);
    const now = this.soundMuted;
    if (was === now) return effect;
    return fx({ ...effect, mute: now, stopAudio: effect.stopAudio || now });
  }

  private apply(e: TransportEvent): TransportEffect {
    switch (e.type) {
      case 'play':
        this.s = 'playing';
        this.muted = false;
        return fx({ anchor: { t: e.at, why: 'play' } });
      case 'pause':
        if (this.s !== 'paused') {
          this.s = 'paused';
          this.muted = false;
        }
        return fx({ stopAudio: true });
      case 'seek':
        this.s = e.playing ? 'playing' : 'paused';
        this.muted = false;
        return fx({ forgetHeard: true, stopAudio: true, anchor: { t: e.to, why: 'seek' } });
      case 'reanchor':
        return fx({ stopAudio: true, anchor: { t: e.at, why: e.why } });
      case 'slow':
        return this.slow(e.shownT);
      case 'caught-up':
        if (this.s !== 'catching-up') return NONE;
        this.s = 'playing';
        this.muted = false;
        return NONE;
      case 'group-slow':
        // 'hold': the group hold (sync lockstep) already stops the clock, and the sound with it.
        if (this.onSlowTile === 'mute') this.groupSlow = true;
        return NONE;
      case 'group-real-time':
        this.groupSlow = false;
        return NONE;
      case 'underrun':
        if (this.s === 'playing') this.s = 'buffering';
        return NONE;
      case 'refilled':
        if (this.s !== 'buffering') return NONE;
        this.s = 'playing';
        return NONE;
      case 'ended':
        this.s = 'ended';
        this.muted = false;
        return fx({ stopAudio: true });
    }
  }

  /** Sent only while playing: the engine's own playing flag is the authority on that, not this state. */
  private slow(shownT: number | null): TransportEffect {
    const anchor = shownT === null ? null : { t: shownT, why: 'source' as const };
    if (this.onSlowTile === 'hold') {
      // A follower's clock is its leader's: the group hold (sync lockstep) waits for it, nothing to do here.
      if (anchor === null) return NONE;
      this.s = 'catching-up';
      return fx({ stopAudio: true, anchor });
    }
    this.s = 'catching-up';
    this.muted = true;
    // Muted already: the clock follows the pictures, the sound stays off.
    return fx({ anchor });
  }
}

/** A start (play, seek) holds the clock until this much sound is queued from its target. */
export const START_S = 0.1;
/** After the sound ran dry, it resumes only with this much queued: a trickle would chatter (fade in, out, in...). */
export const RESUME_S = 0.3;
/** A hold without new sound gives up after this long: the clock goes on without it. */
export const DRY_MS = 500;

/**
 * How much contiguous sound must be queued before a held clock goes on: START_S or RESUME_S, but never more than what
 * is left of the clip, and nothing once the input ended (a short clip or a tail then plays out instead of hanging).
 */
export function watermark(o: {
  readonly start: boolean;
  readonly remainingS: number;
  readonly endOfInput: boolean;
}): number {
  if (o.endOfInput) return 0;
  const need = o.start ? START_S : RESUME_S;
  return Math.max(0, Math.min(need, Number.isFinite(o.remainingS) ? o.remainingS : need));
}

export type BufferStep = 'hold' | 'go' | 'give-up';

/** A held clock: wait for the watermark, go when it is queued, give up after DRY_MS without new sound. */
export function bufferStep(o: {
  readonly queuedS: number;
  readonly need: number;
  readonly sinceProgressMs: number;
}): BufferStep {
  if (o.queuedS >= o.need - 1e-9) return 'go';
  return o.sinceProgressMs > DRY_MS ? 'give-up' : 'hold';
}
