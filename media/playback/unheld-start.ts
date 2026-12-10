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
 * Sound whose clock never waits for it (a Compare follower's) starts on the clock at the watermark, else late, once
 * STEADY_S is queued there: enough that the lowest lead in STEADY_MS kept STEADY_S queued, and MAX_LAG_S at once after
 * it ran dry; on the clock again after SHED_S ahead. Late voices outlive re-anchors and ends.
 */
export class UnheldStart {
  private readonly leads: { ms: number; lead: number }[] = [];
  private since: number | null = null;
  private started = false;
  lag = 0;

  constructor(private readonly stop: () => void) {}

  reset(): void {
    this.leads.length = 0;
    this.since = null;
    this.started = false;
    this.lag = 0;
  }

  reanchor(sounding: boolean, from: { mediaT: number; audioT: number } | null, mediaT: number, audioT: number): number {
    if (sounding && this.lag && from) return from.audioT + (mediaT - from.mediaT);
    this.reset();
    return audioT;
  }

  playsOut(o: { playing: boolean; nextWhen: number | null; currentTime: number }): number | null {
    if (!this.lag || o.playing || o.nextWhen === null) return null;
    return o.nextWhen <= o.currentTime + this.lag + JOIN_S ? o.nextWhen : null;
  }

  /** Where scheduling goes on from, or null for no sound this tick (silent, or `stop`ped to go back on the clock). */
  step(chunks: readonly PcmChunk[], tick: UnheldTick, anchor: { audioT: number }, nowMs: number): number | null {
    const lowest = this.lowestLead(chunks, tick, nowMs);
    if (tick.sounding) {
      if (!this.lag || lowest < SHED_S) return Math.max(tick.now - this.lag, tick.heard);
      this.stop();
      anchor.audioT -= this.lag;
      this.lag = 0;
      this.started = false;
      return null;
    }
    const lag = this.lagFor(chunks, tick, lowest);
    if (lag === null) return null;
    anchor.audioT += lag - this.lag;
    this.lag = lag;
    this.started = true;
    return Math.max(tick.now - lag, tick.heard);
  }

  private lagFor(chunks: readonly PcmChunk[], tick: UnheldTick, lowest: number): number | null {
    const from = Math.max(tick.now, tick.heard);
    const next = chunks.find((c) => !c.src && c.t + c.dur > from + 1e-9);
    const at = next ? Math.max(from, next.t) : from;
    const end = next ? contiguousEnd(chunks, at) : from;
    if (end - at >= tick.need(at) - 1e-9) return 0;
    if (lowest === -Infinity && !this.started) return null;
    const lag = this.started ? MAX_LAG_S : Math.min(MAX_LAG_S, Math.max(0, STEADY_S - lowest));
    const start = Math.max(tick.now - lag, tick.heard);
    return contiguousEnd(chunks, start) - start >= STEADY_S - 1e-9 ? lag : null;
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
