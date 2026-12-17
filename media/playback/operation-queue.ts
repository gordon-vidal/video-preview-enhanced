import type { PictureAnchor } from './anchor';
import type { Gen, Have, PortReceipt, Want, WantPosition } from './decoder-port';

export const ACK_TIMEOUT_MS = 10_000;
export const HOLD_MAX_MS = 8000;

interface Controls {
  readonly playing: boolean;
  readonly rate: number;
  readonly loop: boolean;
  readonly follow: string | null;
  readonly hidden: boolean;
}

export interface OpRequest extends Controls {
  readonly pos?: {
    readonly frame: number;
    readonly land?: number;
    readonly now?: boolean;
    readonly anchor?: PictureAnchor;
  } | null;
  /** A paused step of this many pictures, after the position before it lands. */
  readonly step?: number;
}

/** A landed position: its logical request, and the receipt that answered it (null: a port without pictures). */
export interface LandedPos {
  readonly gen: Gen;
  readonly request: number | null;
  readonly frame: number;
  readonly receipt: PortReceipt | null;
}

export interface OpPollResult {
  readonly ackedPos: LandedPos | null;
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

/** The position of a send, given the send's generation. */
type PositionOf = (gen: Gen) => WantPosition;

/** Steps waiting for the position before them: their signed sum, sent from the picture it lands on. */
interface HeldSteps {
  readonly by: number;
  readonly controls: Controls;
  readonly from: PortReceipt | null;
}

export class OperationQueue {
  private readonly holdMaxMs: number;
  private readonly ackTimeoutMs: number;
  private readonly nextGen: () => Gen;
  private requestedControlsGen: Gen | null = null;
  private acknowledgedControlsGen: Gen | null = null;
  private requestedPos: { readonly frame: number; readonly gen: Gen } | null = null;
  private acknowledgedPos: LandedPos | null = null;
  private inFlight: InFlight | null = null;
  private queued: QueuedOp | null = null;
  private steps: HeldSteps | null = null;
  private requests = 0;
  private lastControls: Controls | null = null;

  constructor(opts: {
    nextGen: () => Gen;
    holdMaxMs?: number;
    ackTimeoutMs?: number;
  }) {
    this.nextGen = opts.nextGen;
    this.holdMaxMs = opts.holdMaxMs ?? HOLD_MAX_MS;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? ACK_TIMEOUT_MS;
  }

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
    return !!this.queued?.req.pos || !!this.steps?.by || !!this.unlanded();
  }

  /** An absolute position sent or held and not landed yet. */
  get positionPending(): boolean {
    const u = this.unlanded();
    return !!this.queued?.req.pos || (!!u && !u.step);
  }

  /** The signed pictures still to step: the step in flight and those held behind a position. */
  get pendingSteps(): number {
    return (this.unlanded()?.step?.steps ?? 0) + (this.steps?.by ?? 0);
  }

  /** The newest position held behind one in flight (a play held behind a step has none). */
  get heldFrame(): number | null {
    return this.queued?.req.pos?.frame ?? null;
  }

  get inFlightGen(): { readonly controls: Gen | null; readonly pos: Gen | null } {
    return { controls: this.inFlight?.want.gen ?? null, pos: this.inFlight?.want.pos?.gen ?? null };
  }

  clearPosition(): void {
    this.requestedPos = null;
    this.queued = null;
    this.steps = null;
    if (this.inFlight?.want.pos) {
      this.inFlight = { ...this.inFlight, want: { ...this.inFlight.want, pos: null } };
    }
  }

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

  noteStopped(): void {
    this.lastControls = null;
  }

  /** Returns the Want to send now, or null when held behind a paused seek in flight. */
  enqueue(req: OpRequest, now: number, decoderPending = false): Want | null {
    const pos = req.pos ?? null;
    const inFlightPos = this.unlanded();
    const posPending = !!inFlightPos || decoderPending;
    if (req.step !== undefined) return this.enqueueStep(req, now, posPending);
    if (pos) this.steps = null;

    // If only controls are passed and nothing differs from the last dispatched controls, keep any held seek intact.
    if (!pos && this.lastControls && this.sameControls(this.lastControls, req)) {
      return null;
    }

    // While a seek is in flight (including a decoder-internal re-seek after show), hold newer paused seeks; play waits
    // for a step in flight and for steps held behind a seek.
    if (pos ? !pos.now && !req.playing && posPending : req.playing && (!!inFlightPos?.step || !!this.steps)) {
      return this.hold(req, now);
    }
    this.queued = null;
    return this.dispatch(req, now, 0, pos ? this.seekTo(pos) : this.carried(req, inFlightPos));
  }

  /** Holds a paused seek behind the one in flight, or Play behind steps; a playing seek in flight is paused. */
  private hold(req: OpRequest, now: number): Want | null {
    // Play never replaces a held seek that steps wait for: the caller asks again once they are sent.
    if (!req.pos && this.steps && this.queued?.req.pos) return null;
    this.queued = { req, since: this.queued ? this.queued.since : now };
    if (!this.inFlight?.want.playing) return null;
    // Pause the in-flight playing seek without superseding its position gen.
    const pauseWant: Want = { ...this.inFlight.want, gen: this.nextGen(), playing: false };
    this.requestedControlsGen = pauseWant.gen;
    this.lastControls = { playing: false, rate: req.rate, loop: req.loop, follow: req.follow, hidden: req.hidden };
    this.inFlight = { ...this.inFlight, want: pauseWant };
    return pauseWant;
  }

  /** rate, loop and hidden keep a step in flight, and the seek that steps wait for, under its own generation. */
  private carried(c: Controls, pos: WantPosition | null): PositionOf | null {
    return pos && !c.playing && (pos.step || this.steps) ? () => pos : null;
  }

  private enqueueStep(req: OpRequest, now: number, posPending: boolean): Want | null {
    const by = req.step ?? 0;
    if (!Number.isSafeInteger(by) || req.playing) throw new RangeError('A step is a whole number of paused pictures');
    if (this.queued?.req.playing) this.queued = null;
    if (posPending || this.queued) {
      this.steps = { by: (this.steps?.by ?? 0) + by, controls: req, from: this.steps?.from ?? null };
      return null;
    }
    return by === 0 ? null : this.dispatch(req, now, 0, this.stepTo(by, null));
  }

  poll(have: Have, now: number): OpPollResult {
    let ackedPos: LandedPos | null = null;
    let ackedControls: Gen | null = null;
    const cur = this.inFlight;
    const result = (dispatch: Want | null, retried = false, timedOut = false): OpPollResult => ({
      ackedPos,
      ackedControls,
      dispatch,
      retried,
      timedOut,
    });

    if (cur) {
      const pos = cur.want.pos;
      if (pos && have.applied.pos === pos.gen && this.acknowledgedPos?.gen !== pos.gen) ackedPos = this.land(pos, have);
      if (have.applied.controls === cur.want.gen && this.acknowledgedControlsGen !== cur.want.gen) {
        this.acknowledgedControlsGen = cur.want.gen;
        ackedControls = cur.want.gen;
      }
      const posDone = !pos || this.acknowledgedPos?.gen === pos.gen;
      const ctrlDone = this.acknowledgedControlsGen === cur.want.gen;
      if (posDone && ctrlDone) this.inFlight = null;
    }

    const unlanded = this.unlanded();
    // Play pressed behind held steps plays from where they land.
    if (this.queued && !(this.steps && this.queued.req.playing)) {
      const posPending = !!unlanded || have.facts.pendingSeek;
      const expired = now - this.queued.since > this.holdMaxMs;
      if (!posPending || (this.queued.req.playing && !unlanded?.step) || expired) {
        const next = this.queued.req;
        this.queued = null;
        return result(this.dispatch(next, now, 0, this.seekTo(next.pos)));
      }
    } else if (this.steps && !unlanded && !have.facts.pendingSeek) {
      const { by, controls, from } = this.steps;
      this.steps = null;
      return result(by === 0 ? null : this.dispatch(controls, now, 0, this.stepTo(by, from)));
    }

    // A hidden port applies no position: the wait starts once it is shown again.
    if (this.inFlight?.want.hidden && this.inFlight.want.pos) this.inFlight = { ...this.inFlight, sentAt: now };
    else if (this.inFlight && now - this.inFlight.sentAt >= this.ackTimeoutMs) {
      if (this.inFlight.retries < 1) {
        // A retry is the same request (a step keeps its base) under a new generation.
        const again = unlanded && ((gen: Gen) => ({ ...unlanded, gen }));
        return result(this.dispatch(this.inFlight.want, now, this.inFlight.retries + 1, again), true);
      }
      this.inFlight = null;
      // Steps never apply to a picture their position did not reach.
      if (!this.queued) this.steps = null;
      return result(null, false, true);
    }
    return result(null);
  }

  cancel(): void {
    this.inFlight = null;
    this.queued = null;
    this.steps = null;
    this.lastControls = null;
  }

  dispose(): void {
    this.cancel();
    this.requestedControlsGen = null;
    this.acknowledgedControlsGen = null;
    this.requestedPos = null;
    this.acknowledgedPos = null;
  }

  /** The answering receipt names the landed picture; only a port without pictures falls back to its facts. */
  private land(pos: WantPosition, have: Have): LandedPos {
    const receipt = have.landed ?? null;
    const frame = receipt?.frame ?? have.facts.shown ?? pos.frame;
    this.acknowledgedPos = { gen: pos.gen, request: pos.request ?? null, frame, receipt };
    // A step's frame was only its guess: two pictures can share a frame number.
    if (pos.step && this.requestedPos?.gen === pos.gen) this.requestedPos = { frame, gen: pos.gen };
    if (this.steps) this.steps = { ...this.steps, from: receipt };
    return this.acknowledgedPos;
  }

  /** The in-flight position not yet landed. */
  private unlanded(): WantPosition | null {
    const pos = this.inFlight?.want.pos ?? null;
    return pos && this.acknowledgedPos?.gen !== pos.gen ? pos : null;
  }

  private seekTo(pos: OpRequest['pos']): PositionOf | null {
    if (!pos) return null;
    const request = ++this.requests;
    return (gen) => ({
      frame: pos.frame,
      gen,
      request,
      ...(pos.land ? { land: pos.land } : {}),
      ...(pos.anchor ? { anchor: pos.anchor } : {}),
    });
  }

  private stepTo(steps: number, from: PortReceipt | null): PositionOf {
    const at = from?.frame ?? this.acknowledgedPos?.frame ?? this.requestedPos?.frame ?? 0;
    const request = ++this.requests;
    return (gen) => ({ frame: Math.max(0, at + steps), gen, request, step: { steps, from } });
  }

  private dispatch(c: Controls, now: number, retries: number, position: PositionOf | null): Want {
    const gen = this.nextGen();
    const pos = position ? position(gen) : null;
    const want: Want = { gen, pos, playing: c.playing, rate: c.rate, loop: c.loop, follow: c.follow, hidden: c.hidden };
    this.requestedControlsGen = gen;
    if (pos) this.requestedPos = { frame: pos.frame, gen: pos.gen };
    this.lastControls = { playing: c.playing, rate: c.rate, loop: c.loop, follow: c.follow, hidden: c.hidden };
    if (c.playing) this.steps = null;
    this.inFlight = { want, sentAt: now, retries };
    return want;
  }

  private sameControls(a: Controls, b: OpRequest): boolean {
    return (
      a.playing === b.playing &&
      a.rate === b.rate &&
      a.loop === b.loop &&
      a.follow === b.follow &&
      a.hidden === b.hidden
    );
  }
}
