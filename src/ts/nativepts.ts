import { fpsOr } from './frame-rate';

// Pictures pass through unchanged; one landing on an already filled slot is dropped, as -fps_mode cfr did.

/** One picture's stamp from the metadata filter: its frame number, PTS ticks (NaN for N/A) and rounded seconds. */
export interface Stamp {
  readonly n: number;
  readonly pts: number;
  readonly time: number;
}

/** Where a kept picture goes: `hold` extra slots the PREVIOUS picture must still be held. */
export interface Placement {
  readonly hold: number;
}

export type TimeBase = readonly [number, number];

export const STAMP_FD = 4;
export const STAMP_FILTER = String.raw`metadata=mode=add:key=vpe:value=1,metadata=mode=print:key=vpe:file=pipe\\:${STAMP_FD}:direct=1`;

const STAMP_RE = /^frame:\s*(\d+)\s+pts:\s*(-?\d+|N\/A)\s+pts_time:\s*(\S+)/;

export class StampParser {
  rest = '';

  push(chunk: string): Stamp[] {
    const text = this.rest + chunk;
    const lines = text.split('\n');
    this.rest = lines.pop() ?? '';
    const out: Stamp[] = [];
    for (const line of lines) {
      const m = STAMP_RE.exec(line);
      if (m) out.push({ n: Number(m[1]), pts: m[2] === 'N/A' ? NaN : Number(m[2]), time: Number(m[3]) });
    }
    return out;
  }
}

// pts_time has only six significant digits: use ticks x time base; pts_time only detects a time base the graph changed.
export function stampSeconds(stamp: Stamp, timeBase: TimeBase | null | undefined): number {
  const tb = Array.isArray(timeBase) ? timeBase[0] / timeBase[1] : NaN;
  const t = stamp.pts * tb;
  if (!Number.isFinite(t) || !Number.isFinite(stamp.time)) return NaN;
  return Math.abs(t - stamp.time) <= 1e-5 * Math.max(1, Math.abs(stamp.time)) ? t : NaN;
}

export function parseTimeBase(text: string | null | undefined): [number, number] | null {
  const m = /^(\d+)\/(\d+)$/.exec(String(text || ''));
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? [Number(m[1]), Number(m[2])] : null;
}

export class Resampler {
  fps: number;
  first = NaN;
  next = 0;

  constructor(fps: number) {
    this.fps = fpsOr(fps);
  }

  /** null: dropped. */
  place(seconds: number): Placement | null {
    if (!Number.isFinite(seconds)) {
      this.next++;
      return { hold: 0 };
    }
    if (!Number.isFinite(this.first)) {
      this.first = seconds;
      this.next = 1;
      return { hold: 0 };
    }
    const slot = Math.floor((seconds - this.first) * this.fps + 0.5 + 1e-6);
    if (slot < this.next) return null;
    const hold = slot - this.next;
    this.next = slot + 1;
    return { hold };
  }
}

export const SRC_UNKNOWN = -0x80000000;

export function encodeSrc(t: number, src: number): number {
  if (!Number.isFinite(src)) return SRC_UNKNOWN;
  const d = Math.round((src - t) * 1e6);
  return d > SRC_UNKNOWN && d <= 0x7fffffff ? d : SRC_UNKNOWN;
}

export function decodeSrc(t: number, word: number): number | null {
  return word === SRC_UNKNOWN ? null : t + word / 1e6;
}
