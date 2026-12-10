'use strict';

import type { PcmChunk } from './pcm-queue';

/** Chunks this close in media time follow each other (decoders round their timestamps). */
const JOIN_S = 0.005;
const STEADY_S = 0.03;
const STEADY_MS = 300;

/** The end of the run of back-to-back chunks that covers (or starts at) media time `from`; `from` itself without. */
export function contiguousEnd(chunks: readonly PcmChunk[], from: number): number {
  let end = from;
  for (const c of chunks) {
    if (c.t + c.dur <= end) continue;
    if (c.t > end + JOIN_S) break;
    end = c.t + c.dur;
  }
  return end;
}

/**
 * When sound whose clock does not wait for it (a Compare follower's is its leader's) may start while none plays: with
 * the watermark queued from the next piece due, or once it has kept STEADY_S ahead of the clock for STEADY_MS (a
 * decoder only just keeping up never reaches the watermark). Else each piece that only just made it would fade in and
 * out alone, many times a second.
 */
export class UnheldStart {
  private steadySince: number | null = null;

  reset(): void {
    this.steadySince = null;
  }

  mayStart(chunks: readonly PcmChunk[], from: number, need: (at: number) => number, nowMs: number): boolean {
    const next = chunks.find((c) => !c.src && c.t + c.dur > from + 1e-9);
    const at = next ? Math.max(from, next.t) : from;
    const end = next ? contiguousEnd(chunks, at) : from;
    const go =
      end - at >= need(at) - 1e-9 || (end - from >= STEADY_S && nowMs - (this.steadySince ?? nowMs) >= STEADY_MS);
    this.steadySince = go || end - from < STEADY_S ? null : (this.steadySince ?? nowMs);
    return go;
  }
}
