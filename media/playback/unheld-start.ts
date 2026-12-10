'use strict';

import type { PcmChunk } from './pcm-queue';

/** Chunks this close in media time follow each other (decoders round their timestamps). */
const JOIN_S = 0.005;
/** Measured at 60 Hz ticks: under 15 ms ahead at a tick the sound runs dry, under 40 ms buffer sources fade between pieces. */
const STEADY_S = 0.04;
const STEADY_MS = 300;
/** Sound may lag its picture this much (EBU R37: up to 60 ms late goes unnoticed). */
const MAX_LAG_S = 0.06;
const SHED_S = 2 * STEADY_S;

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

export interface UnheldTick {
  readonly now: number;
  readonly heard: number;
  readonly sounding: boolean;
  readonly need: (at: number) => number;
}

/**
 * Sound whose clock never waits for it (a Compare follower's) starts on the clock once the watermark is queued. Else, so
 * that no piece that only just made it fades in and out alone, it starts `lag` behind (shifting its anchor), enough that
 * the lowest lead in STEADY_MS would have kept STEADY_S queued, up to MAX_LAG_S; back on the clock after SHED_S ahead.
 */
export class UnheldStart {
  private readonly leads: { ms: number; lead: number }[] = [];
  private since: number | null = null;
  lag = 0;

  constructor(private readonly stop: () => void) {}

  reset(): void {
    this.leads.length = 0;
    this.since = null;
    this.lag = 0;
  }

  /** Where scheduling goes on from, or null for no sound this tick (silent, or `stop`ped to go back on the clock). */
  step(chunks: readonly PcmChunk[], tick: UnheldTick, anchor: { audioT: number }, nowMs: number): number | null {
    if (tick.sounding) {
      if (!this.lag || this.lowestLead(chunks, tick, nowMs) < SHED_S) return Math.max(tick.now - this.lag, tick.heard);
      this.stop();
      anchor.audioT -= this.lag;
      this.lag = 0;
      return null;
    }
    const lag = this.lagFor(chunks, tick, nowMs);
    if (lag === null) return null;
    anchor.audioT += lag - this.lag;
    this.reset();
    this.lag = lag;
    return Math.max(tick.now - lag, tick.heard);
  }

  private lagFor(chunks: readonly PcmChunk[], tick: UnheldTick, nowMs: number): number | null {
    const from = Math.max(tick.now, tick.heard);
    const next = chunks.find((c) => !c.src && c.t + c.dur > from + 1e-9);
    const at = next ? Math.max(from, next.t) : from;
    const end = next ? contiguousEnd(chunks, at) : from;
    if (end - at >= tick.need(at) - 1e-9) return 0;
    const lag = Math.max(0, STEADY_S - this.lowestLead(chunks, tick, nowMs));
    const start = tick.now - lag;
    return lag > MAX_LAG_S || start < tick.heard || contiguousEnd(chunks, start) <= start + 1e-9 ? null : lag;
  }

  private lowestLead(chunks: readonly PcmChunk[], tick: UnheldTick, nowMs: number): number {
    const queued = contiguousEnd(chunks, Math.max(tick.heard, chunks[0]?.t ?? tick.now));
    this.since ??= nowMs;
    this.leads.push({ ms: nowMs, lead: queued - tick.now });
    const fresh = this.leads.findIndex((l) => l.ms >= nowMs - STEADY_MS);
    this.leads.splice(0, fresh);
    return nowMs - this.since < STEADY_MS ? -Infinity : Math.min(...this.leads.map((l) => l.lead));
  }
}
