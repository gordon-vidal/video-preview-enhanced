export interface AudioChunkSpan {
  readonly t: number;
  readonly dur: number;
}

export type FollowerHoldOutcome = 'flowing' | 'hold' | 'held' | 'resume';

export const FOLLOW_HOLD_MS = 120;

export interface FollowerSound {
  readonly playing: unknown;
  anchor(t: number, why: 'source'): void;
  holdAt(t: number): void;
}
const BACKWARD_WRAP_S = 0.02;
const CONTIGUOUS_GAP_S = 0.05;

/**
 * Tracks whether a Compare follower's leader clock has stood still long enough to hold follower audio,
 * and signals when to re-anchor on resume. Short backward wraps (A-B loops, back-seeks) count as motion.
 */
export class FollowerHoldTracker {
  private lastT = 0;
  private sinceMs = 0;
  private active = false;
  private held = false;

  constructor(private readonly holdMs = FOLLOW_HOLD_MS) {}

  reset(): void {
    this.active = false;
    this.held = false;
  }

  /** One tick of a follower's sound: held while the leader's clock stands still, re-anchored when it goes on. */
  follow(host: FollowerSound, mediaT: number, nowMs: number): boolean {
    const out = this.step(!!host.playing, mediaT, nowMs);
    if (out === 'resume') host.anchor(mediaT, 'source');
    if (out === 'hold') host.holdAt(mediaT);
    return out === 'hold' || out === 'held';
  }

  step(playing: boolean, mediaT: number, nowMs: number): FollowerHoldOutcome {
    if (!playing) {
      this.reset();
      return 'flowing';
    }
    if (!this.active || mediaT > this.lastT + 1e-6 || mediaT < this.lastT - BACKWARD_WRAP_S) {
      const wasHeld = this.held;
      this.lastT = mediaT;
      this.sinceMs = nowMs;
      this.active = true;
      this.held = false;
      return wasHeld ? 'resume' : 'flowing';
    }
    if (!this.held && nowMs - this.sinceMs >= this.holdMs) {
      this.held = true;
      return 'hold';
    }
    return this.held ? 'held' : 'flowing';
  }
}

/** End of contiguous queued audio covering `fromT`, so quick A/B sound toggles resume without overlap. */
export function contiguousAudioEnd(fromT: number, chunks: readonly AudioChunkSpan[]): number {
  if (!Number.isFinite(fromT) || !chunks.length) return fromT;
  let end = fromT;
  for (const c of chunks) {
    if (c.t + c.dur <= end) continue;
    if (c.t > end + CONTIGUOUS_GAP_S) break;
    end = c.t + c.dur;
  }
  return end;
}
