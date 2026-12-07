export interface LeadStart {
  /** The first frame decoded. */
  readonly index: number;
  /** Its time (seconds), on the frame grid. */
  readonly t: number;
}

export interface SlotPlacement {
  /** Extra slots the previous picture (or, for the first, this one) must still fill. */
  readonly hold: number;
}

const rateOf = (fps: number): number => (fps > 0 && Number.isFinite(fps) ? fps : 30);

/** Where a decode with `frames` pictures of lead before frame `idx` starts: frame-aligned, never before 0. */
export function leadStart(idx: number, frames: number, fps: number): LeadStart {
  const at = Math.max(0, Math.floor(idx));
  const lead = Number.isFinite(frames) && frames > 0 ? Math.floor(frames) : 0;
  const index = Math.max(0, at - lead);
  return { index, t: index / rateOf(fps) };
}

/** Pictures of lead a page may ask for in a seek (`back`): a whole number, 0 when absent or invalid. */
export function backFrames(back: unknown, cap = 256): number {
  return typeof back === 'number' && Number.isFinite(back) && back >= 1 ? Math.min(cap, Math.floor(back)) : 0;
}

/** Slot `i` of a run that starts at `base`: (startIdx + i) / fps when `base` is on the frame grid, so labels are exact. */
export function slotTime(base: number, i: number, fps: number): number {
  const rate = rateOf(fps);
  const idx = Math.round(base * rate);
  return Math.abs(base * rate - idx) < 1e-6 ? (idx + i) / rate : base + i / rate;
}

const slotOf = (d: number, fps: number): number => Math.floor(d * fps + 0.5 + 1e-6);

/**
 * Constant-rate slots for a run started `leadSlots` frames before its target (src/nativepts.js Resampler otherwise).
 * The target picture (the first at or after `target`, as an exact seek lands) always takes slot `leadSlots`, and from
 * there slots follow it exactly as a run started at the target would: the picture on the target's label is the same.
 * Lead pictures go on the grid counted back from the target. `src` is seconds from the stream origin (NaN unknown).
 */
export class LeadResampler {
  private readonly fps: number;
  private next = 0;
  private first = NaN;
  private anchor = 0;

  constructor(fps: number, private readonly leadSlots: number, private readonly target: number) {
    this.fps = rateOf(fps);
  }

  place(seconds: number, src: number): SlotPlacement | null {
    if (!Number.isFinite(seconds)) { this.next++; return { hold: 0 }; }
    if (Number.isFinite(this.first)) return this.take(this.anchor + slotOf(seconds - this.first, this.fps));
    const known = Number.isFinite(src) && Number.isFinite(this.target);
    if (known && src < this.target - 0.0005) {
      return this.take(Math.min(this.leadSlots - 1, this.leadSlots + slotOf(src - this.target, this.fps)));
    }
    // Without source times the run is counted from its first picture, as a plain Resampler does.
    this.first = seconds;
    this.anchor = known ? Math.max(this.next, this.leadSlots) : this.next;
    return this.take(this.anchor);
  }

  private take(slot: number): SlotPlacement | null {
    if (slot < this.next) return null;
    const hold = slot - this.next;
    this.next = slot + 1;
    return { hold };
  }
}
