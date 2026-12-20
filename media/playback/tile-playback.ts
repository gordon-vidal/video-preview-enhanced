import { anchorOfReceipt, type PictureAnchor, type TileTarget } from './anchor';
import { NO_STEPS, type StepRuns } from './navigation';
import type { Decoder, DecoderKind, Gen } from './decoder-port';
import { ACK_TIMEOUT_MS, OperationQueue, type LandedPos } from './operation-queue';
import { JOIN_LATENCY_MS, JoinTiming } from './sync';
import type { TileFrame, TimelineSec } from './timeline';
import type { EndReason } from './transport';

export const OPENING_TIMEOUT_MS = 15_000;
export const HOLDING_TIMEOUT_MS = 12_000;
export const MAX_PREROLL_ATTEMPTS = 5;

const SEED_LATENCY_MS: Readonly<Record<DecoderKind, number>> = Object.freeze({
  webcodecs: 120,
  wasm: JOIN_LATENCY_MS,
  native: 350,
  remote: 450,
  frames: 120,
  fake: JOIN_LATENCY_MS,
});

export type TileLifecycle =
  | { readonly kind: 'opening'; readonly restart: boolean; readonly since: number; readonly retries: number }
  | {
      readonly kind: 'prerolling';
      readonly frame: TileFrame;
      readonly targetSec: TimelineSec;
      readonly gen: Gen;
      readonly sentAt: number;
      readonly attempts: number;
      readonly ackRetries: number;
    }
  | {
      readonly kind: 'holding';
      readonly frame: TileFrame;
      readonly targetSec: TimelineSec;
      readonly since: number;
      readonly attempts: number;
    }
  | { readonly kind: 'joining'; readonly gen: Gen; readonly sentAt: number; readonly retries: number }
  | { readonly kind: 'waiting-range' }
  | { readonly kind: 'running' }
  | { readonly kind: 'behind'; readonly since: number }
  | { readonly kind: 'ended'; readonly frame: number; readonly reason: EndReason }
  | { readonly kind: 'failed'; readonly reason?: string };

/** A tile's logical target, in pictures and time: what a replacement decoder is put on, never its own frame count. */
export interface RetainedTarget extends Pick<TileTarget, 'anchor'> {
  /** The frame the target names to callers that still count frames. */
  readonly frame: number;
  /** The steps still owed from the anchor, in order. */
  readonly steps: StepRuns;
}

export interface TileOptions {
  readonly nextGen: () => Gen;
  readonly now: number;
  readonly ackTimeoutMs?: number;
}

export class TilePlayback {
  lifecycle: TileLifecycle;
  readonly queue: OperationQueue;
  /** The picture the last landed position showed; a played or newer request makes it history. */
  committed: { readonly anchor: PictureAnchor; readonly frame: number } | null = null;
  /** A target carried over a restart or held while opening, until a position of the tile lands or replaces it. */
  retained: RetainedTarget | null = null;

  constructor(
    readonly id: string,
    readonly port: Decoder | null,
    options: TileOptions,
    restart = false,
  ) {
    this.lifecycle = { kind: 'opening', restart, since: options.now, retries: 0 };
    this.queue = new OperationQueue({
      nextGen: options.nextGen,
      ackTimeoutMs: options.ackTimeoutMs ?? ACK_TIMEOUT_MS,
    });
  }

  get opening(): boolean {
    return this.lifecycle.kind === 'opening';
  }

  get restarting(): boolean {
    return this.lifecycle.kind === 'opening' && this.lifecycle.restart;
  }

  get failed(): boolean {
    return this.lifecycle.kind === 'failed';
  }

  get behind(): boolean {
    return this.lifecycle.kind === 'behind';
  }

  get waiting(): boolean {
    const k = this.lifecycle.kind;
    return (
      k === 'opening' ||
      k === 'prerolling' ||
      k === 'holding' ||
      k === 'joining' ||
      k === 'waiting-range' ||
      k === 'behind'
    );
  }

  get joining(): boolean {
    const k = this.lifecycle.kind;
    return k === 'prerolling' || k === 'holding' || k === 'joining' || k === 'waiting-range';
  }

  get loading(): boolean {
    const k = this.lifecycle.kind;
    return k === 'opening' || k === 'prerolling' || k === 'holding' || k === 'joining';
  }

  get end(): { readonly frame: number; readonly reason: EndReason } | null {
    return this.lifecycle.kind === 'ended' ? this.lifecycle : null;
  }

  land(pos: LandedPos, startT: number): void {
    this.retained = null;
    this.committed = pos.receipt ? { anchor: anchorOfReceipt(pos.receipt, startT), frame: pos.frame } : null;
  }

  /** What the tile stands for, `requested` unless a retained target or (paused) the committed picture says more. */
  retain(requested: RetainedTarget, playing: boolean): RetainedTarget {
    const kept = this.retained;
    if (this.opening) return kept ?? requested;
    const on = kept ?? (!playing && !this.queue.positionPending ? this.committed : null) ?? requested;
    return { anchor: on.anchor, frame: on.frame, steps: playing ? NO_STEPS : this.queue.pendingSteps };
  }

  ended(frame: number, reason: EndReason): void {
    this.lifecycle = { kind: 'ended', frame, reason };
  }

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
    if (!t) this.byTile.set(id, (t = new JoinTiming(kind ? SEED_LATENCY_MS[kind] : JOIN_LATENCY_MS)));
    return t;
  }
}
