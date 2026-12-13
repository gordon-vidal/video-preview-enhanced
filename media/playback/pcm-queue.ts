'use strict';

/** Decoded sound as the sinks read it: AudioBuffer's shape, without needing an AudioContext to build one. */
export interface PcmBuffer {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly length: number;
  readonly duration: number;
  getChannelData(channel: number): Float32Array;
}

export class PcmBlock implements PcmBuffer {
  constructor(
    readonly planes: readonly Float32Array[],
    readonly sampleRate: number,
  ) {}

  get numberOfChannels(): number {
    return this.planes.length;
  }

  get length(): number {
    return this.planes[0]?.length ?? 0;
  }

  get duration(): number {
    return this.length / this.sampleRate;
  }

  getChannelData(channel: number): Float32Array {
    return this.planes[channel] ?? this.planes[0] ?? new Float32Array(0);
  }
}

/** One piece of decoded sound at media time `t`; `src` is the sink voice playing it (null: not scheduled). */
export interface PcmChunk {
  t: number;
  dur: number;
  buf: PcmBuffer;
  src: unknown;
  cutFrom?: PcmChunk;
}

// Container times are often rounded to the ms: a chunk within this of the previous end continues it exactly.
const SNAP_S = 0.005;
// Shorter chunks are joined (TrueHD's 40-sample frames): a voice each was up to 1200 a second.
const JOIN_BELOW_S = 0.05;
/** Chunks this close in media time follow each other. */
const CONTIGUOUS_S = 0.005;

/** The decoded sound of one tile, in media-time order: intake (snap, join), trimming and contiguity. */
export class PcmQueue {
  chunks: PcmChunk[] = [];

  get length(): number {
    return this.chunks.length;
  }

  first(): PcmChunk | undefined {
    return this.chunks[0];
  }

  last(): PcmChunk | undefined {
    return this.chunks[this.chunks.length - 1];
  }

  /** Where the decoded sound ends (media s), or undefined with none. */
  end(): number | undefined {
    const last = this.last();
    return last ? last.t + last.dur : undefined;
  }

  /**
   * Adds planes (already in Web Audio's channel layouts) decoded at `t`. Returns the new chunk, the chunk it was
   * joined to, or null for empty planes.
   */
  push(t: number, sampleRate: number, planes: readonly Float32Array[]): { chunk: PcmChunk; joined: boolean } | null {
    const n = planes[0]?.length ?? 0;
    if (!n) return null;
    const prev = this.last();
    if (prev && Math.abs(t - (prev.t + prev.dur)) < SNAP_S) t = prev.t + prev.dur;
    if (
      prev &&
      !prev.src &&
      t === prev.t + prev.dur &&
      prev.dur < JOIN_BELOW_S &&
      prev.buf.sampleRate === sampleRate &&
      prev.buf.numberOfChannels === planes.length
    ) {
      const n0 = prev.buf.length;
      const joined = planes.map((p, c) => {
        const d = new Float32Array(n0 + p.length);
        d.set(prev.buf.getChannelData(c));
        d.set(p, n0);
        return d;
      });
      prev.buf = new PcmBlock(joined, sampleRate);
      prev.dur = prev.buf.duration;
      return { chunk: prev, joined: true };
    }
    const buf = new PcmBlock(planes, sampleRate);
    const chunk: PcmChunk = { t, dur: buf.duration, buf, src: null };
    this.chunks.push(chunk);
    return { chunk, joined: false };
  }

  /** The end of the run of back-to-back chunks that covers (or starts at) media time `from`; `from` itself without. */
  contiguousEnd(from: number): number {
    let end = from;
    for (const c of this.chunks) {
      if (c.t + c.dur <= end) continue;
      if (c.t > end + CONTIGUOUS_S) break;
      end = c.t + c.dur;
    }
    return end;
  }

  /** Drops unscheduled chunks that ended before `t`, from the front. */
  trimBefore(t: number): void {
    let i = 0;
    while (i < this.chunks.length) {
      const c = this.chunks[i] as PcmChunk;
      if (c.t + c.dur >= t || c.src) break;
      i++;
    }
    if (i) this.chunks.splice(0, i);
  }

  clear(): void {
    this.chunks = [];
  }

  /** Replays `chunks` (a loop's cached sound): none of them is scheduled any more. */
  replace(chunks: readonly PcmChunk[]): void {
    for (const c of chunks) c.src = null;
    this.chunks = chunks.slice();
  }
}

function partFrom(chunk: PcmChunk, t: number): PcmChunk | null {
  const { sampleRate, numberOfChannels, length } = chunk.buf;
  const skip = Math.max(0, Math.round((t - chunk.t) * sampleRate));
  if (skip >= length) return null;
  const planes = Array.from({ length: numberOfChannels }, (_, c) => chunk.buf.getChannelData(c).subarray(skip));
  const buf = new PcmBlock(planes, sampleRate);
  return { t: chunk.t + skip / sampleRate, dur: buf.duration, buf, src: null, cutFrom: chunk };
}

/** Keeps what of `chunk` (just pushed to its queue) `kept` does not hold yet; whether it kept any of it. */
export function keepInOrder(kept: PcmChunk[], chunk: PcmChunk): boolean {
  // The last one kept again: a join grew it in place.
  if (kept[kept.length - 1] === chunk) return true;
  if (kept[kept.length - 1]?.cutFrom === chunk) kept.pop();
  const prev = kept[kept.length - 1];
  const end = prev ? prev.t + prev.dur : Number.NEGATIVE_INFINITY;
  if (chunk.t >= end - SNAP_S) {
    kept.push(chunk);
    return true;
  }
  const cut = partFrom(chunk, end);
  if (cut) kept.push(cut);
  return !!cut;
}
