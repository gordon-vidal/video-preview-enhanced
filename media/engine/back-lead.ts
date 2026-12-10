/** What the page knows when a paused seek may ask native ffmpeg for pictures before its target. */
export interface BackLeadRequest {
  /** The seek target (seconds). */
  readonly target: number;
  /** The picture on screen (seconds), or null before the first one. */
  readonly shown: number | null;
  readonly fps: number;
  /** Paused, not scrubbing, a local native decoder that keeps pictures for steps back. */
  readonly eligible: boolean;
  /** The frame store's budget (bytes) for pictures behind the playhead. */
  readonly budgetBytes: number;
  /** One picture's bytes. */
  readonly frameBytes: number;
}

export interface BackLeadPolicy {
  /** Pictures before the target on the first backward miss. */
  readonly first: number;
  /** Most pictures one seek may ask for. */
  readonly max: number;
  /** A target further back than this many pictures is a jump, not a step. */
  readonly nearFrames: number;
}

export const DEFAULT_BACK_LEAD_POLICY: BackLeadPolicy = { first: 8, max: 64, nearFrames: 64 };

/**
 * Plans how many pictures before a paused step-back target native ffmpeg decodes, so the steps that follow come
 * from the frame store instead of one ffmpeg start each. The lead doubles on each consecutive backward miss.
 */
export class BackLeadPlanner {
  private readonly policy: BackLeadPolicy;
  private run = -1;
  private lastTarget = Infinity;

  constructor(policy: Partial<BackLeadPolicy> = {}) {
    this.policy = { ...DEFAULT_BACK_LEAD_POLICY, ...policy };
  }

  /** Consecutive backward misses before the last plan (0 on the first); -1 when no streak is running. */
  get streak(): number {
    return this.run;
  }

  /** Pictures to ask for before `target`: 0 ends the streak (not a paused near step back, or no memory for them). */
  plan(r: BackLeadRequest): number {
    const fps = r.fps;
    if (!r.eligible || r.shown === null || !(fps > 0) || !Number.isFinite(r.target) || !Number.isFinite(r.shown))
      return this.stop();
    const steps = Math.ceil((r.shown - r.target) * fps - 1e-6);
    if (steps < 1 || steps > this.policy.nearFrames) return this.stop();
    const fit =
      r.frameBytes > 0 && Number.isFinite(r.budgetBytes) ? Math.floor(r.budgetBytes / r.frameBytes) : this.policy.max;
    const cap = Math.min(this.policy.max, fit);
    if (cap < 1) return this.stop();
    this.run = this.run >= 0 && r.target < this.lastTarget ? this.run + 1 : 0;
    this.lastTarget = r.target;
    const grown = this.policy.first * 2 ** Math.min(this.run, 30);
    return Math.max(1, Math.min(cap, Math.max(steps + 1, grown)));
  }

  reset(): void {
    this.stop();
  }

  private stop(): 0 {
    this.run = -1;
    this.lastTarget = Infinity;
    return 0;
  }
}
