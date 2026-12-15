import {
  seekableOf,
  type Decoder,
  type DecoderKind,
  type FollowerClock,
  type Gen,
  type Have,
  type Want,
} from './decoder-port';
import {
  ACK_TIMEOUT_MS,
  composePosition,
  OperationQueue,
  type OpRequest,
  type PositionRequest,
} from './operation-queue';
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

export interface TileOptions {
  readonly nextGen: () => Gen;
  readonly now: number;
  readonly ackTimeoutMs?: number;
  readonly opensAt?: PositionRequest | null;
}

export class TilePlayback {
  lifecycle: TileLifecycle;
  readonly queue: OperationQueue;
  /** An opening decoder's position until its first picture: where it opens, then the positions asked meanwhile. */
  private reopen: PositionRequest | null = null;

  constructor(
    readonly id: string,
    readonly port: Decoder | null,
    options: TileOptions,
    restart = false,
  ) {
    this.lifecycle = { kind: 'opening', restart, since: options.now, retries: 0 };
    this.reopen = options.opensAt ?? null;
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

  /** A first decoder still opening that has been sent no position yet. */
  get fresh(): boolean {
    return this.opening && !this.restarting && this.queue.lastRequestedFrame === null;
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

  /** What to send the decoder now, if anything; a live source is asked no position: it would be owed and retried. */
  request(req: OpRequest, now: number, decoderPending?: boolean): Want | null {
    const pos = this.port && !seekableOf(this.port) ? null : req.pos;
    return this.queue.enqueue({ ...req, pos }, now, decoderPending);
  }

  /** Hands `want` to the decoder: one it refuses as it is sent is owed no more. */
  apply(want: Want, clock?: FollowerClock): void {
    try {
      this.port?.setWant(want, clock);
    } catch (error) {
      this.queue.refuse(want);
      throw error;
    }
  }

  /** A position asked while the decoder opens, taken onto the one it opens at. */
  reopenAt(pos?: PositionRequest | null): void {
    if (this.opening && pos) this.reopen = composePosition(this.reopen, pos);
  }

  /** Where a replacement reopens: the opening position, the queue's owed one, else at rest the exact picture shown. */
  carryOver(have?: Have | null, resting: number | null = null): PositionRequest | null {
    if (this.opening) return this.reopen ?? this.queue.unresolved(have);
    const owed = this.queue.unresolved(have);
    if (owed) return owed;
    const stage = have?.stage;
    return stage && stage.frame === resting ? { kind: 'seek', frame: stage.frame, pts: stage.pts } : null;
  }

  /** The tile runs from here on a fresh queue; returns its opening position if it steps on or names its picture. */
  resume(): PositionRequest | null {
    const pos = this.opening ? this.reopen : null;
    this.reopen = null;
    this.lifecycle = { kind: 'running' };
    this.queue.cancel();
    return pos?.kind === 'seek' && (pos.then || pos.pts !== undefined) ? pos : null;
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
