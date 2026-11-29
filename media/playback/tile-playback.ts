import type { Decoder, DecoderKind, Gen } from './decoder-port';
import { ACK_TIMEOUT_MS, OperationQueue } from './operation-queue';
import { JOIN_LATENCY_MS, JoinTiming } from './sync';
import type { TileFrame, TimelineSec } from './timeline';
import type { EndReason } from './transport';

/** Max time a tile may stay in Opening before retrying once / failing (ADR 0007 Rule 4). */
export const OPENING_TIMEOUT_MS = 15_000;
/** Max time a tile may hold a prerolled frame without joining before retrying / marking behind. */
export const HOLDING_TIMEOUT_MS = 12_000;
/** Max consecutive preroll attempts before surfacing the visible 'behind' state (ADR 0007 Rule 4). */
export const MAX_PREROLL_ATTEMPTS = 5;

const SEED_LATENCY_MS: Readonly<Record<DecoderKind, number>> = Object.freeze({
  webcodecs: 120,
  wasm: JOIN_LATENCY_MS,
  native: 350,
  remote: 450,
  frames: 120,
  fake: JOIN_LATENCY_MS,
});

/**
 * Where one tile's decoder is in its life (ADR 0007). Every non-terminal waiting state
 * (opening, prerolling, holding, joining) carries a timestamp and retry/attempt bound.
 */
export type TileLifecycle =
  | { readonly kind: 'opening'; readonly restart: boolean; readonly since: number; readonly retries: number }
  | { readonly kind: 'prerolling'; readonly frame: TileFrame; readonly targetSec: TimelineSec; readonly gen: Gen;
      readonly sentAt: number; readonly attempts: number; readonly ackRetries: number }
  | { readonly kind: 'holding'; readonly frame: TileFrame; readonly targetSec: TimelineSec; readonly since: number;
      readonly attempts: number }
  | { readonly kind: 'joining'; readonly gen: Gen; readonly sentAt: number; readonly retries: number }
  | { readonly kind: 'waiting-range' }
  | { readonly kind: 'running' }
  | { readonly kind: 'behind'; readonly since: number }
  | { readonly kind: 'ended'; readonly frame: number; readonly reason: EndReason }
  | { readonly kind: 'failed'; readonly reason?: string };

export interface TileOptions {
  readonly nextGen: () => Gen;
  readonly now: number;
  readonly ackTimeoutMs?: number;
}

/** One tile's decoder, operation queue, and lifecycle. A failed tile keeps its record without a decoder. */
export class TilePlayback {
  lifecycle: TileLifecycle;
  readonly queue: OperationQueue;

  constructor(readonly id: string, readonly port: Decoder | null, options: TileOptions, restart = false) {
    this.lifecycle = { kind: 'opening', restart, since: options.now, retries: 0 };
    this.queue = new OperationQueue({
      nextGen: options.nextGen,
      ackTimeoutMs: options.ackTimeoutMs ?? ACK_TIMEOUT_MS,
    });
  }

  get opening(): boolean { return this.lifecycle.kind === 'opening'; }

  /** A new decoder for a tile on screen already: it starts over from its file's start, wherever the tile was. */
  get restarting(): boolean { return this.lifecycle.kind === 'opening' && this.lifecycle.restart; }

  get failed(): boolean { return this.lifecycle.kind === 'failed'; }

  get behind(): boolean { return this.lifecycle.kind === 'behind'; }

  /** Opening or joining: the group's commands wait until the core has positioned it. */
  get waiting(): boolean {
    const k = this.lifecycle.kind;
    return k === 'opening' || k === 'prerolling' || k === 'holding' || k === 'joining'
      || k === 'waiting-range' || k === 'behind';
  }

  get joining(): boolean {
    const k = this.lifecycle.kind;
    return k === 'prerolling' || k === 'holding' || k === 'joining' || k === 'waiting-range';
  }

  /** Shows a loading ring while waiting for a decoder picture. */
  get loading(): boolean {
    const k = this.lifecycle.kind;
    return k === 'opening' || k === 'prerolling' || k === 'holding' || k === 'joining';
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

  dispose(): void {
    this.queue.dispose();
  }
}

/** Join timing survives a tile's decoder restarts: it measures the clip's decoder kind on this machine. */
export class JoinTimings {
  private readonly byTile = new Map<string, JoinTiming>();

  of(id: string, kind?: DecoderKind): JoinTiming {
    let t = this.byTile.get(id);
    if (!t) this.byTile.set(id, t = new JoinTiming(kind ? SEED_LATENCY_MS[kind] : JOIN_LATENCY_MS));
    return t;
  }
}
