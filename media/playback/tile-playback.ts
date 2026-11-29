import type { Clock } from './clock';
import type { Decoder, Gen } from './decoder-port';
import { createSeekPlanner, type Landed, type SeekPlanner } from './seek-planner';
import { JoinTiming } from './sync';
import type { TileFrame, TimelineSec } from './timeline';
import type { EndReason } from './transport';

/**
 * Where one tile's decoder is in its life (ADR 0007). Opening covers a new decoder and a restarted one; the core
 * positions it once it is open. Prerolling, Holding, and WaitingRange are a join of a playing group: paused, never
 * holding the clock.
 */
export type TileLifecycle =
  | { readonly kind: 'opening'; readonly restart: boolean }
  | { readonly kind: 'prerolling'; readonly frame: TileFrame; readonly targetSec: TimelineSec; readonly gen: Gen; readonly sentAt: number }
  | { readonly kind: 'holding'; readonly frame: TileFrame; readonly targetSec: TimelineSec }
  | { readonly kind: 'waiting-range' }
  | { readonly kind: 'running' }
  | { readonly kind: 'ended'; readonly frame: number; readonly reason: EndReason }
  | { readonly kind: 'failed' };

export interface TileOptions {
  readonly clock: Clock;
  readonly onLanded: (e: Landed) => void;
}

/** One tile's decoder and the core's view of it. A failed tile keeps its record without a decoder. */
export class TilePlayback {
  lifecycle: TileLifecycle;
  /** The last target the core put this decoder at (null: outside its clip); undefined before any. */
  sought: number | null | undefined = undefined;
  private seekPlanner: SeekPlanner | null = null;

  constructor(readonly id: string, readonly port: Decoder | null, private readonly options: TileOptions, restart = false) {
    this.lifecycle = { kind: 'opening', restart };
  }

  get planner(): SeekPlanner {
    return this.seekPlanner ??= createSeekPlanner({ clock: this.options.clock, onLanded: this.options.onLanded });
  }

  get hasPlanner(): boolean { return this.seekPlanner !== null; }

  dropPlanner(): void { this.seekPlanner = null; }

  get opening(): boolean { return this.lifecycle.kind === 'opening'; }

  /** A new decoder for a tile on screen already: it starts over from its file's start, wherever the tile was. */
  get restarting(): boolean { return this.lifecycle.kind === 'opening' && this.lifecycle.restart; }

  get failed(): boolean { return this.lifecycle.kind === 'failed'; }

  /** Opening or joining: the group's commands wait until the core has positioned it. */
  get waiting(): boolean {
    const k = this.lifecycle.kind;
    return k === 'opening' || k === 'prerolling' || k === 'holding' || k === 'waiting-range';
  }

  get joining(): boolean {
    const k = this.lifecycle.kind;
    return k === 'prerolling' || k === 'holding' || k === 'waiting-range';
  }

  /** Shows a loading ring while waiting for a decoder picture. */
  get loading(): boolean {
    const k = this.lifecycle.kind;
    return k === 'opening' || k === 'prerolling' || k === 'holding';
  }

  get end(): { readonly frame: number; readonly reason: EndReason } | null {
    return this.lifecycle.kind === 'ended' ? this.lifecycle : null;
  }

  ended(frame: number, reason: EndReason): void {
    this.lifecycle = { kind: 'ended', frame, reason };
  }

  /** Moved again (a seek, a play from its end): no longer at its end. */
  clearEnd(): void {
    if (this.lifecycle.kind === 'ended') this.lifecycle = { kind: 'running' };
  }
}

/** Join timing survives a tile's decoder restarts: it measures the clip's decoder kind on this machine. */
export class JoinTimings {
  private readonly byTile = new Map<string, JoinTiming>();

  of(id: string): JoinTiming {
    let t = this.byTile.get(id);
    if (!t) this.byTile.set(id, t = new JoinTiming());
    return t;
  }
}
