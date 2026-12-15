import type { Gen, Have, Position, Want } from './decoder-port';
import { HOLD_MAX_MS } from './seek-planner';

export const ACK_TIMEOUT_MS = 10_000;

/** `then`: pictures a seek steps once it lands; a step's `frame`: the slot it is expected near. */
export type PositionRequest =
  | { readonly kind: 'seek'; readonly frame: number; readonly now?: boolean; readonly then?: number }
  | { readonly kind: 'step'; readonly delta: number; readonly frame: number };

/** `next` after `held`, both still unsent: a seek supersedes, steps add up, behind a held seek too. */
function composePosition(held: PositionRequest | null | undefined, next: PositionRequest): PositionRequest {
  if (!held || next.kind === 'seek') return next;
  if (held.kind === 'step') return { ...next, delta: held.delta + next.delta };
  return { ...held, then: (held.then ?? 0) + next.delta };
}

export interface OpRequest {
  readonly pos?: PositionRequest | null;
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

const controlsOf = (o: Omit<OpRequest, 'pos'>): Omit<OpRequest, 'pos'> => ({
  playing: o.playing,
  rate: o.rate,
  loop: o.loop,
  follow: o.follow,
  hidden: o.hidden,
});

interface InFlight {
  readonly want: Want;
  readonly sentAt: number;
  readonly retries: number;
}

interface QueuedOp {
  readonly req: OpRequest;
  readonly since: number;
}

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

  get holdsStep(): boolean {
    const pos = this.queued?.req.pos;
    return pos?.kind === 'step' || !!pos?.then;
  }

  get inFlightGen(): { readonly controls: Gen | null; readonly pos: Gen | null } {
    return { controls: this.inFlight?.want.gen ?? null, pos: this.inFlight?.want.pos?.gen ?? null };
  }

  clearPosition(): void {
    this.requestedPos = null;
    this.queued = null;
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
    const inFlightPos = this.inFlight?.want.pos ?? null;
    const posPending = (!!inFlightPos && this.acknowledgedPos?.gen !== inFlightPos.gen) || decoderPending;

    // Controls alone: the same ones change nothing; others keep the position in flight and the one held behind it.
    const controls = pos ? undefined : this.controlsOnly(req, now, posPending);
    if (controls !== undefined) return controls;

    // While a seek is in flight (including a decoder-internal re-seek after show), hold newer paused seeks.
    if (pos && !(pos.kind === 'seek' && pos.now) && !req.playing && posPending) {
      const since = this.queued ? this.queued.since : now;
      this.queued = { req: { ...req, pos: composePosition(this.queued?.req.pos, pos) }, since };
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

    this.queued = null;
    return this.dispatch(req, now, 0);
  }

  poll(have: Have, now: number): OpPollResult {
    let ackedPos: { readonly gen: Gen; readonly frame: number } | null = null;
    let ackedControls: Gen | null = null;
    const cur = this.inFlight;

    if (cur) {
      const pos = cur.want.pos;
      if (pos && have.applied.pos === pos.gen && this.acknowledgedPos?.gen !== pos.gen) {
        const frame = have.facts.shown ?? (pos.kind === 'seek' ? pos.frame : (this.requestedPos?.frame ?? 0));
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

    if (this.queued) {
      const posPending =
        (!!this.inFlight?.want.pos && this.acknowledgedPos?.gen !== this.inFlight.want.pos.gen) ||
        have.facts.pendingSeek;
      // A held step waits for the picture it steps from: sent sooner it would step from the wrong one.
      const expired = this.queued.req.pos?.kind !== 'step' && now - this.queued.since > this.holdMaxMs;
      if (!posPending || (this.queued.req.playing && !this.holdsStep) || expired) {
        const next = this.queued.req;
        this.queued = null;
        return { ackedPos, ackedControls, dispatch: this.dispatch(next, now, 0), retried: false, timedOut: false };
      }
    }

    if (this.inFlight && now - this.inFlight.sentAt >= this.ackTimeoutMs) {
      if (this.inFlight.retries < 1) {
        const prev = this.inFlight;
        const owed = prev.want.pos && this.acknowledgedPos?.gen !== prev.want.pos.gen ? prev.want.pos : null;
        const controls = controlsOf(prev.want);
        // A step goes again as itself (its generation): the decoder steps from the same picture, never twice.
        const seek = owed?.kind === 'seek' ? ({ kind: 'seek', frame: owed.frame, now: true } as const) : null;
        const retry = prev.retries + 1;
        const want =
          owed?.kind === 'step'
            ? this.send({ ...controls, gen: this.nextGen(), pos: owed }, now, retry)
            : this.dispatch({ ...controls, pos: seek }, now, retry);
        return { ackedPos, ackedControls, dispatch: want, retried: true, timedOut: false };
      }
      this.inFlight = null;
      this.queued = null;
      return { ackedPos, ackedControls, dispatch: null, retried: false, timedOut: true };
    }

    return { ackedPos, ackedControls, dispatch: null, retried: false, timedOut: false };
  }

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

  private controlsOnly(req: OpRequest, now: number, posPending: boolean): Want | null | undefined {
    if (this.lastControls && this.sameControls(this.lastControls, req)) return null;
    if (req.follow !== this.lastControls?.follow || !(this.queued || posPending)) return undefined;
    if (this.queued) this.queued = { ...this.queued, req: { ...this.queued.req, ...controlsOf(req) } };
    const playing = req.playing && !this.holdsStep; // a held step keeps the decoder paused until it is sent
    const want = { ...controlsOf(req), playing, gen: this.nextGen(), pos: this.inFlight?.want.pos ?? null };
    this.send(want, this.inFlight?.sentAt ?? now, this.inFlight?.retries ?? 0);
    this.lastControls = controlsOf(req);
    return want;
  }

  private dispatch(req: OpRequest, now: number, retries: number): Want {
    const gen = this.nextGen();
    const next = req.pos ?? null;
    let pos: Position | null = null;
    if (next?.kind === 'seek') {
      pos = { kind: 'seek', frame: next.frame, gen };
      if (next.then)
        this.queued = { req: { ...req, pos: { kind: 'step', delta: next.then, frame: next.frame } }, since: now };
    } else if (next && next.delta !== 0) pos = { kind: 'step', delta: next.delta, gen };
    return this.send({ ...controlsOf(req), gen, pos }, now, retries, next?.frame);
  }

  private send(want: Want, now: number, retries: number, frame = this.requestedPos?.frame): Want {
    this.requestedControlsGen = want.gen;
    if (want.pos && frame !== undefined) this.requestedPos = { frame, gen: want.pos.gen };
    this.lastControls = controlsOf(want);
    this.inFlight = { want, sentAt: now, retries };
    return want;
  }

  private sameControls(a: Omit<OpRequest, 'pos'>, b: OpRequest): boolean {
    return (
      a.playing === b.playing &&
      a.rate === b.rate &&
      a.loop === b.loop &&
      a.follow === b.follow &&
      a.hidden === b.hidden
    );
  }
}
