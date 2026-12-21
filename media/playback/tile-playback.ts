import { anchorOfReceipt, type PictureAnchor } from './anchor';
import { IDLE, navigate, type Navigation } from './navigation';
import type { Decoder, DecoderKind, Gen, Have } from './decoder-port';
import { ACK_TIMEOUT_MS, OperationQueue, type LandedPos, type SeekPos } from './operation-queue';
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

/** A picture of the clip: its time from the clip's first picture, and the frame it names to callers that count frames. */
interface Picture {
  readonly anchor: PictureAnchor;
  readonly frame: number;
  /** Its decoder knew a later picture: on the last frame number, Play plays on to it (unset: none known). */
  readonly later?: boolean;
}

/**
 * A seek owed to the next decoder: the picture to put it on (null: the tab's request, read when it resumes) and, for a
 * label without a picture of its own, the way the seek asked lands (+1 the next picture, -1 the one before).
 */
export interface OwedSeek {
  readonly picture: Picture | null;
  readonly land: number;
}

/**
 * One clip's course through its tile, across the decoders it is given: a decoder replaced for the same clip hands back
 * the moves it did not land and the next one resumes them once. A new clip in the tile is a new course.
 */
export class TileCourse {
  /** The picture the last landed position showed; history once Play or a newer request replaces it. */
  confirmed: Picture | null = null;
  /** What the next decoder owes: a seek, then the steps. Null: nothing beyond the tab's request. */
  owed: Navigation<OwedSeek> | null = null;

  confirm(picture: Picture | null): void {
    this.confirmed = picture;
    this.owed = null;
  }

  /** Steps asked while no decoder can take them. */
  step(k: number): void {
    this.owed = navigate(this.owed ?? IDLE, { kind: 'step', steps: k });
  }

  /**
   * A retired decoder's moves not landed, in order: steps count from the picture it rested on paused, else the one
   * confirmed last.
   */
  reclaim(left: Navigation<SeekPos>, rested: Picture | null): void {
    const seek = left.seek;
    const owed: OwedSeek = seek
      ? { picture: seek.anchor ? { anchor: seek.anchor, frame: seek.frame } : null, land: seek.land ?? 0 }
      : { picture: rested ?? this.confirmed, land: 0 };
    this.owed = Object.freeze({ seek: owed, steps: left.steps });
  }

  /** The owed movement, handed to a decoder once. */
  take(): Navigation<OwedSeek> | null {
    const owed = this.owed;
    this.owed = null;
    return owed;
  }
}

export interface TileOptions {
  readonly nextGen: () => Gen;
  readonly now: number;
  readonly ackTimeoutMs?: number;
  /** A decoder replacing another for the same clip. */
  readonly restart?: boolean;
}

/** One decoder's attempt at a tile's course: its lifecycle and its operation queue end with the decoder. */
export class TilePlayback {
  lifecycle: TileLifecycle;
  readonly queue: OperationQueue;
  /** The settled, non-quick picture the decoder shows paused with no move on its way; null while it plays. */
  private rested: Picture | null = null;

  constructor(
    readonly id: string,
    readonly port: Decoder | null,
    readonly course: TileCourse,
    options: TileOptions,
  ) {
    this.lifecycle = { kind: 'opening', restart: options.restart ?? false, since: options.now, retries: 0 };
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

  /**
   * A landing is newer than the picture the decoder rested on before it. What it rests on now is read from the same
   * `have`: a settled page ticks no more, so no later observation would.
   */
  land(pos: LandedPos, have: Have, startT: number): void {
    this.rested = null;
    this.course.confirm(pos.receipt ? { anchor: anchorOfReceipt(pos.receipt, startT), frame: pos.frame } : null);
    this.observe(have, startT);
  }

  /** The tab counts frames anew: the pictures stay, only the frame that names them changes. */
  renumber(frame: number): void {
    const { course } = this;
    if (course.confirmed) course.confirmed = { ...course.confirmed, frame };
    if (this.rested) this.rested = { ...this.rested, frame };
  }

  /**
   * What the decoder shows paused: a replacement resumes it, a picture no landing confirmed after Play and Pause
   * included. A move on its way keeps the picture it counts from.
   */
  observe(have: Have, startT: number): void {
    const { facts: f, stage } = have;
    if (f.playing !== false) {
      this.rested = null;
      return;
    }
    if (this.queue.hasPendingPos || f.pendingSeek || f.stale) return;
    if (!stage || stage.quality === 'quick' || stage.frame === null || stage.gen !== f.gen) return;
    const r = this.rested;
    const anchor = anchorOfReceipt(stage, startT);
    const same = r?.anchor.pts === anchor.pts;
    if (same && r.later === f.laterPicture) return;
    // The receipt keeps the number it was drawn under: the same picture keeps the one renumber() gave it.
    this.rested = { anchor, frame: same ? r.frame : stage.frame, later: f.laterPicture };
  }

  /** The decoder is replaced: what it did not land goes back to the course (an opening one never took any). */
  retire(): TileCourse {
    if (!this.opening) this.course.reclaim(this.queue.remaining(), this.rested);
    return this.course;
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
