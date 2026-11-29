import type { Gen, Have, Want } from './decoder-port';
import { HOLD_MAX_MS } from './seek-planner';

/** Time before an unacknowledged decoder operation is retried once (ADR 0007 Rule 4). */
export const ACK_TIMEOUT_MS = 10_000;

export interface OpRequest {
  readonly pos?: { readonly frame: number; readonly land?: number; readonly now?: boolean } | null;
  readonly playing: boolean;
  readonly rate: number;
  readonly loop: boolean;
  readonly follow: string | null;
  readonly hidden: boolean;
}

export interface OpPollResult {
  readonly ackedPos: { readonly gen: Gen; readonly frame: number } | null;
  readonly ackedControls: Gen | null;
  readonly dispatch: Want | null;
  readonly retried: boolean;
  readonly timedOut: boolean;
}

interface InFlight {
  readonly want: Want;
  readonly sentAt: number;
  readonly retries: number;
}

interface QueuedOp {
  readonly req: OpRequest;
  readonly since: number;
}

/**
 * Per-tile operation queue (ADR 0007): serializes and coalesces all decoder intents
 * (seek, play/pause, rate, loop, follow, hidden), keeps requested vs acknowledged
 * generations strictly separate, and enforces bounded ack timeouts.
 */
export class OperationQueue {
  private readonly holdMaxMs: number;
  private readonly ackTimeoutMs: number;
  private readonly nextGen: () => Gen;
  private requestedControlsGen: Gen | null = null;
  private acknowledgedControlsGen: Gen | null = null;
  private requestedPos: { readonly frame: number; readonly gen: Gen } | null = null;
  private acknowledgedPos: { readonly frame: number; readonly gen: Gen } | null = null;
  private inFlight: InFlight | null = null;
  private queued: QueuedOp | null = null;
  private lastControls: Omit<OpRequest, 'pos'> | null = null;

  constructor(opts: {
    nextGen: () => Gen;
    holdMaxMs?: number;
    ackTimeoutMs?: number;
  }) {
    this.nextGen = opts.nextGen;
    this.holdMaxMs = opts.holdMaxMs ?? HOLD_MAX_MS;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? ACK_TIMEOUT_MS;
  }

  /** Latest requested frame that has not yet been acknowledged, or null once landed. */
  maskedTarget(): number | null {
    if (this.queued?.req.pos) return this.queued.req.pos.frame;
    if (this.requestedPos && this.acknowledgedPos?.gen !== this.requestedPos.gen) {
      return this.requestedPos.frame;
    }
    return null;
  }

  get landedGen(): Gen | null {
    return this.acknowledgedPos?.gen ?? null;
  }

  get landedFrame(): number | null {
    return this.acknowledgedPos?.frame ?? null;
  }

  get lastRequestedFrame(): number | null {
    if (this.queued?.req.pos) return this.queued.req.pos.frame;
    return this.requestedPos?.frame ?? null;
  }

  get controlsAcked(): boolean {
    return this.requestedControlsGen === null || this.acknowledgedControlsGen === this.requestedControlsGen;
  }

  get hasPendingPos(): boolean {
    if (this.queued?.req.pos) return true;
    const pos = this.inFlight?.want.pos;
    return !!pos && this.acknowledgedPos?.gen !== pos.gen;
  }

  get hasHeld(): boolean {
    return this.queued !== null;
  }

  get inFlightGen(): { readonly controls: Gen | null; readonly pos: Gen | null } {
    return { controls: this.inFlight?.want.gen ?? null, pos: this.inFlight?.want.pos?.gen ?? null };
  }

  /** Clears the remembered position when a tile moves outside its clip. */
  clearPosition(): void {
    this.requestedPos = null;
    this.queued = null;
    if (this.inFlight?.want.pos) {
      this.inFlight = { ...this.inFlight, want: { ...this.inFlight.want, pos: null } };
    }
  }

  /** Records a presentation advance from the decoder so seeking back to a prior target is not skipped. */
  notePosition(frame: number | null): void {
    if (this.hasPendingPos) return;
    if (frame === null) {
      this.requestedPos = null;
    } else if (this.requestedPos) {
      this.requestedPos = { frame, gen: this.requestedPos.gen };
    } else {
      this.requestedPos = { frame, gen: this.acknowledgedPos?.gen ?? 0 };
    }
  }

  /** Records that the decoder stopped itself (end/error) so a subsequent Play/Retry dispatches playing: true. */
  noteStopped(): void {
    this.lastControls = null;
  }

  /** Submits a new intent. Returns the Want to send immediately, or null if held while a paused seek is in flight. */
  enqueue(req: OpRequest, now: number, decoderPending = false): Want | null {
    const pos = req.pos ?? null;
    const inFlightPos = this.inFlight?.want.pos ?? null;
    const posPending = (!!inFlightPos && this.acknowledgedPos?.gen !== inFlightPos.gen) || decoderPending;

    // If only controls are passed and nothing differs from the last dispatched controls, keep any held seek intact.
    if (!pos && this.lastControls && this.sameControls(this.lastControls, req)) {
      return null;
    }

    // While a seek is in flight (including a decoder-internal re-seek after show), hold newer paused seeks.
    if (pos && !pos.now && !req.playing && posPending) {
      const since = this.queued ? this.queued.since : now;
      this.queued = { req, since };
      if (this.inFlight?.want.playing) {
        // Pause the in-flight playing seek without superseding its position gen.
        const pauseWant: Want = { ...this.inFlight.want, gen: this.nextGen(), playing: false };
        this.requestedControlsGen = pauseWant.gen;
        this.lastControls = { playing: false, rate: req.rate, loop: req.loop, follow: req.follow, hidden: req.hidden };
        this.inFlight = { ...this.inFlight, want: pauseWant };
        return pauseWant;
      }
      return null;
    }

    // Flushing or immediate dispatch cancels any earlier held request (latest wins).
    this.queued = null;
    return this.dispatch(req, now, 0);
  }

  /** Reconciles decoder acknowledgements and dispatches any held request once ready (or retries on timeout). */
  poll(have: Have, now: number): OpPollResult {
    let ackedPos: { readonly gen: Gen; readonly frame: number } | null = null;
    let ackedControls: Gen | null = null;
    const cur = this.inFlight;

    if (cur) {
      const pos = cur.want.pos;
      if (pos && have.applied.pos === pos.gen && this.acknowledgedPos?.gen !== pos.gen) {
        const frame = have.facts.shown ?? pos.frame;
        this.acknowledgedPos = { gen: pos.gen, frame };
        ackedPos = this.acknowledgedPos;
      }
      if (have.applied.controls === cur.want.gen && this.acknowledgedControlsGen !== cur.want.gen) {
        this.acknowledgedControlsGen = cur.want.gen;
        ackedControls = cur.want.gen;
      }
      const posDone = !pos || this.acknowledgedPos?.gen === pos.gen;
      const ctrlDone = this.acknowledgedControlsGen === cur.want.gen;
      if (posDone && ctrlDone) this.inFlight = null;
    }

    // Promote held paused request once the in-flight seek lands, play starts, or HOLD_MAX_MS elapses.
    if (this.queued) {
      const posPending = (!!this.inFlight?.want.pos && this.acknowledgedPos?.gen !== this.inFlight.want.pos.gen)
        || have.facts.pendingSeek;
      const expired = now - this.queued.since > this.holdMaxMs;
      if (!posPending || this.queued.req.playing || expired) {
        const next = this.queued.req;
        this.queued = null;
        return { ackedPos, ackedControls, dispatch: this.dispatch(next, now, 0), retried: false, timedOut: false };
      }
    }

    // Bounded ack timeout (ADR 0007 Rule 4): retry once, then report timedOut.
    if (this.inFlight && now - this.inFlight.sentAt >= this.ackTimeoutMs) {
      if (this.inFlight.retries < 1) {
        const prev = this.inFlight;
        const retryReq: OpRequest = {
          pos: prev.want.pos && this.acknowledgedPos?.gen !== prev.want.pos.gen
            ? { frame: prev.want.pos.frame, land: prev.want.pos.land, now: true }
            : null,
          playing: prev.want.playing,
          rate: prev.want.rate,
          loop: prev.want.loop,
          follow: prev.want.follow,
          hidden: prev.want.hidden,
        };
        const want = this.dispatch(retryReq, now, prev.retries + 1);
        return { ackedPos, ackedControls, dispatch: want, retried: true, timedOut: false };
      }
      this.inFlight = null;
      return { ackedPos, ackedControls, dispatch: null, retried: false, timedOut: true };
    }

    return { ackedPos, ackedControls, dispatch: null, retried: false, timedOut: false };
  }

  /** Cancels any pending or held operations (e.g. on superseding intent or reset). */
  cancel(): void {
    this.inFlight = null;
    this.queued = null;
    this.lastControls = null;
  }

  dispose(): void {
    this.cancel();
    this.requestedControlsGen = null;
    this.acknowledgedControlsGen = null;
    this.requestedPos = null;
    this.acknowledgedPos = null;
  }

  private dispatch(req: OpRequest, now: number, retries: number): Want {
    const gen = this.nextGen();
    const pos = req.pos
      ? { frame: req.pos.frame, gen, ...(req.pos.land ? { land: req.pos.land } : {}) }
      : null;
    const want: Want = {
      gen,
      pos,
      playing: req.playing,
      rate: req.rate,
      loop: req.loop,
      follow: req.follow,
      hidden: req.hidden,
    };
    this.requestedControlsGen = gen;
    if (pos) this.requestedPos = { frame: pos.frame, gen };
    this.lastControls = {
      playing: req.playing,
      rate: req.rate,
      loop: req.loop,
      follow: req.follow,
      hidden: req.hidden,
    };
    this.inFlight = { want, sentAt: now, retries };
    return want;
  }

  private sameControls(a: Omit<OpRequest, 'pos'>, b: OpRequest): boolean {
    return a.playing === b.playing && a.rate === b.rate && a.loop === b.loop
      && a.follow === b.follow && a.hidden === b.hidden;
  }
}
