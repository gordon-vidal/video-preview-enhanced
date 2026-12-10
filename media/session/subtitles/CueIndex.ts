import { cueText, type TextCue } from './cue';

export function upperBound(cues: readonly { readonly start: number }[], t: number): number {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((cues[mid]?.start ?? Infinity) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const keyOf = (c: TextCue): string => `${c.start.toFixed(3)}|${c.end.toFixed(3)}|${cueText(c)}`;

/** The running maximum of end times keeps lookups correct when cues overlap. */
export class CueIndex {
  private readonly cues: TextCue[];
  private readonly keys: Set<string>;
  private maxEnd: Float64Array | null = null;

  constructor(cues: readonly TextCue[] = []) {
    this.cues = cues.slice().sort((a, b) => a.start - b.start);
    this.keys = new Set(this.cues.map(keyOf));
  }

  get size(): number {
    return this.cues.length;
  }

  /** False when the cue is already known. */
  add(cue: TextCue): boolean {
    const k = keyOf(cue);
    if (this.keys.has(k)) return false;
    this.keys.add(k);
    this.cues.splice(upperBound(this.cues, cue.start), 0, cue);
    this.maxEnd = null;
    return true;
  }

  /** start <= t < end, in start order. */
  at(t: number): TextCue[] {
    const c = this.cues;
    if (!c.length) return [];
    let maxEnd = this.maxEnd;
    if (!maxEnd) {
      maxEnd = new Float64Array(c.length);
      let mx = -Infinity;
      for (let i = 0; i < c.length; i++) {
        mx = Math.max(mx, c[i]?.end ?? -Infinity);
        maxEnd[i] = mx;
      }
      this.maxEnd = maxEnd;
    }
    const out: TextCue[] = [];
    for (let i = upperBound(c, t) - 1; i >= 0 && (maxEnd[i] ?? -Infinity) > t; i--) {
      const cue = c[i];
      if (cue && cue.end > t) out.push(cue);
    }
    return out.reverse();
  }
}
