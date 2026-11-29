// Picture subtitles (PGS, DVB, DVD): the pictures of one track, and their pixels as RGBA.
import type { BitmapCue, BitmapRect } from './cue';
import { upperBound } from './CueIndex';

/** What a decoder sends: a picture, or a span marker (no rects) when a new read began. */
export interface BitmapPacket {
  readonly span: number;
  readonly gen?: number;
  readonly start?: number;
  readonly end?: number | null;
  readonly rects?: readonly BitmapRect[] | null;
  readonly frame?: readonly number[];
}

/** Percent of the picture. */
export interface BitmapBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Palette bitmap to RGBA bytes (straight alpha, as ImageData wants); indices past the palette are transparent. */
export function bitmapRgba(r: BitmapRect): Uint8ClampedArray<ArrayBuffer> {
  const n = r.w * r.h;
  const out = new Uint8ClampedArray(n * 4);
  const pal = r.palette;
  const lut = new Uint32Array(256); // RGBA bytes as one little-endian word
  for (let i = 0; i < Math.min(256, pal.length); i++) {
    const v = pal[i] ?? 0;
    lut[i] = (((v >>> 24) & 0xff) << 24 | (v & 0xff) << 16 | ((v >>> 8) & 0xff) << 8 | ((v >>> 16) & 0xff)) >>> 0;
  }
  const bm = r.bitmap;
  const little = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  if (little) {
    const words = new Uint32Array(out.buffer);
    for (let i = 0; i < n; i++) words[i] = lut[bm[i] ?? 0] ?? 0;
  } else {
    for (let i = 0; i < n; i++) {
      const v = lut[bm[i] ?? 0] ?? 0;
      out[i * 4] = v & 0xff; out[i * 4 + 1] = (v >>> 8) & 0xff; out[i * 4 + 2] = (v >>> 16) & 0xff; out[i * 4 + 3] = v >>> 24;
    }
  }
  return out;
}

/** Where rect r goes, in percent of the picture (the subtitle canvas is stretched over it). */
export function bitmapBox(r: Pick<BitmapRect, 'x' | 'y' | 'w' | 'h'>, frame: readonly number[]): BitmapBox {
  const fw = frame[0] || 1;
  const fh = frame[1] || 1;
  return { left: (r.x / fw) * 100, top: (r.y / fh) * 100, width: (r.w / fw) * 100, height: (r.h / fh) * 100 };
}

/** Seconds of past pictures kept, and at most this many bitmap bytes. */
const KEEP_S = 30;
const KEEP_BYTES = 64 << 20;

const keyOf = (c: BitmapCue): string => `${c.start.toFixed(3)}|${c.rects.map((r) => `${r.x},${r.y},${r.w}x${r.h}`).join(';')}`;

/**
 * The pictures of one track for one span (a contiguous read: a packet of a newer span drops everything before). The
 * latest picture that started shows until its end or the next cue; past pictures go as time goes on.
 */
export class BitmapCueIndex {
  private list: BitmapCue[] = [];
  private readonly keys = new Set<string>();
  private spanNow = -Infinity;
  private genNow = -Infinity;
  private byteCount = 0;

  get size(): number { return this.list.length; }
  get span(): number { return this.spanNow; }
  /** The newest decoder generation heard: a decoder past it has seeked and has nothing to show yet. */
  get gen(): number { return this.genNow; }
  get bytes(): number { return this.byteCount; }
  get cues(): readonly BitmapCue[] { return this.list; }

  /** True when the packet changes the span, generation or pictures. */
  add(p: BitmapPacket): boolean {
    if (p.span < this.spanNow) return false;
    const newSpan = p.span > this.spanNow;
    const newGen = typeof p.gen === 'number' && p.gen > this.genNow;
    if (newSpan) { this.reset(); this.spanNow = p.span; }
    if (newGen) this.genNow = p.gen;
    const advanced = newSpan || newGen;
    if (!p.rects || typeof p.start !== 'number' || !Number.isFinite(p.start)) return advanced;
    const cue: BitmapCue = {
      kind: 'bitmap', start: p.start, end: typeof p.end === 'number' ? p.end : null, rects: p.rects,
      frame: [Number(p.frame?.[0]) || 1, Number(p.frame?.[1]) || 1], span: p.span, gen: p.gen ?? 0,
    };
    const k = keyOf(cue);
    if (this.keys.has(k)) return advanced;
    this.keys.add(k);
    this.list.splice(upperBound(this.list, cue.start), 0, cue);
    for (const r of cue.rects) this.byteCount += r.w * r.h;
    return true;
  }

  /** When picture i stops showing (Infinity: not known yet). */
  endOf(i: number): number {
    const c = this.list[i];
    if (!c) return -Infinity;
    const next = this.list[i + 1]?.start ?? Infinity;
    return Math.min(c.end ?? Infinity, next);
  }

  /** The picture showing at t: [] or [cue]. */
  at(t: number): BitmapCue[] {
    const i = upperBound(this.list, t) - 1;
    const c = this.list[i];
    return c && c.rects.length && t < this.endOf(i) ? [c] : [];
  }

  /** Drops pictures that ended more than KEEP_S before t, and the oldest ones over the byte budget. */
  prune(t: number): void {
    let n = 0;
    let bytes = this.byteCount;
    while (n < this.list.length - 1 && (this.endOf(n) < t - KEEP_S || bytes > KEEP_BYTES)) {
      for (const r of this.list[n]?.rects ?? []) bytes -= r.w * r.h;
      n++;
    }
    if (!n) return;
    for (const c of this.list.splice(0, n)) this.keys.delete(keyOf(c));
    this.byteCount = bytes;
  }

  private reset(): void {
    this.list = [];
    this.keys.clear();
    this.byteCount = 0;
  }
}
