export interface FrameBudgetInput {
  /** The page's frame memory in bytes (media/engine/mem-budget.ts, or a Compare grid's share). */
  readonly frames: number;
  readonly hidden?: boolean;
  /** A remote stream's host keeps a short seek history: the pictures kept here are its steps back. */
  readonly remote?: boolean;
  readonly paused?: boolean;
  /** -1: stepping back, the kept pictures are what comes next. */
  readonly dir?: number;
  /** Caps the pictures kept behind (MB); 0 keeps none. */
  readonly overrideMB?: number;
}

export interface FrameBudget {
  readonly total: number;
  /** Bytes for pictures already passed (the frame store). */
  readonly behind: number;
  /** Bytes for read-ahead. */
  readonly ahead: number;
}

// playing: a short tail of pictures just shown, so Play -> Pause -> step back lands in memory.
const BEHIND_SHARE = { local: 0.5, remote: 0.65, back: 0.75, playing: 0.2 } as const;

/** Splits the frame memory between read-ahead and the pictures kept for steps back. */
export function resolveFrameBudget(o: FrameBudgetInput): FrameBudget {
  const total = o.hidden || !(o.frames > 0) || !Number.isFinite(o.frames) ? 0 : Math.floor(o.frames);
  let behind = 0;
  if (total) {
    const share = !o.paused
      ? BEHIND_SHARE.playing
      : (o.dir ?? 1) < 0
        ? Math.max(BEHIND_SHARE.back, o.remote ? BEHIND_SHARE.remote : 0)
        : o.remote
          ? BEHIND_SHARE.remote
          : BEHIND_SHARE.local;
    behind = Math.round(total * share);
    if (o.overrideMB !== undefined && o.overrideMB >= 0) behind = Math.min(behind, Math.round(o.overrideMB * 1e6));
  }
  return { total, behind, ahead: total - behind };
}
