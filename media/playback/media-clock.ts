'use strict';

import type { Clock, TimeSource } from './clock';

export type AnchorWhy = 'seek' | 'play' | 'wake' | 'rate' | 'source';

export interface AnchorEvent {
  mediaT: number;
  at: number;
  rate: number;
  why: AnchorWhy;
}

export interface ClockSource extends TimeSource {
  /** Whether this source would own the clock if anchored now at `rate`. */
  master(rate: number): boolean;
  /** The source's time extrapolated from its last anchor, also after it stopped owning the clock. */
  anchoredMediaTime(): number | null;
}

type Listener = (e: AnchorEvent) => void;

export class MediaClock {
  private mediaT = 0;
  private at = 0;
  private r = 1;
  private onAudio = false;
  private held: number | null = null;
  private follower: (() => number) | null = null;
  private gen = 0;
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly clock: Clock,
    private readonly source: ClockSource | (() => ClockSource | null) | null,
    private readonly report: (error: unknown) => void = () => {},
  ) {}

  private src(): ClockSource | null {
    return typeof this.source === 'function' ? this.source() : this.source;
  }

  get rate(): number { return this.r; }

  master(): 'audio' | 'timer' { return this.onAudio ? 'audio' : 'timer'; }

  anchor(mediaT: number, why: AnchorWhy, rate = this.r): void {
    this.mediaT = mediaT;
    this.at = this.clock.now();
    this.r = rate;
    this.onAudio = !!this.src()?.master(rate);
    const e = { mediaT, at: this.at, rate, why };
    // A listener that anchors again supersedes this event: the rest hear only the newer one.
    const gen = ++this.gen;
    for (const cb of [...this.listeners]) {
      if (gen !== this.gen) return;
      try { cb(e); } catch (error) { this.report(error); }
    }
  }

  // Sampled on the master this clock is anchored on, so a handoff reads the outgoing clock until syncMaster.
  mediaNow(): number {
    if (this.held !== null) return this.held;
    if (this.follower) return this.follower();
    const audio = this.onAudio ? this.src()?.anchoredMediaTime() ?? null : null;
    return audio ?? this.mediaT + ((this.clock.now() - this.at) / 1000) * this.r;
  }

  setRate(rate: number): void {
    if (rate !== this.r) this.anchor(this.mediaNow(), 'rate', rate);
  }

  hold(t: number): void { this.held = t; }

  releaseHold(): void { this.held = null; }

  follow(fn: (() => number) | null): void { this.follower = fn; }

  /** Re-anchors at `mediaT` (sampled on the outgoing master) when the source gained, lost or stopped the clock. */
  syncMaster(mediaT = this.mediaNow()): boolean {
    const source = this.src();
    const want = !!source?.master(this.r);
    if (this.onAudio === want && !(want && !source?.running())) return false;
    this.anchor(mediaT, 'source');
    return true;
  }

  onAnchor(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }
}
