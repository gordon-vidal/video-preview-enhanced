import type { AppliedPosition, Gen, Have, Position, Want } from './decoder-port';

export const ACK_TIMEOUT_MS = 10_000;
const HOLD_MAX_MS = 8000;

interface Step {
  readonly delta: number;
  readonly frame: number;
}

interface Picture {
  readonly frame: number;
  readonly rel?: number;
}

/** `rel`: a seek's picture, seconds from the clip start; `then`: its step on landing; a step's `frame`: its slot. */
export type PositionRequest =
  | {
      readonly kind: 'seek';
      readonly frame: number;
      readonly rel?: number;
      readonly now?: boolean;
      readonly then?: Step;
    }
  | ({ readonly kind: 'step' } & Step);

const pictureOf = ({ frame, rel }: Picture): Picture => (rel === undefined ? { frame } : { frame, rel });

type SeekRequest = Extract<PositionRequest, { readonly kind: 'seek' }>;

const seekTo = (at: Picture): SeekRequest => ({ kind: 'seek', ...pictureOf(at) });

/** `next` after `held`, both unsent: a seek supersedes, steps add up (behind a held seek too) or cancel out. */
export function composePosition(held: PositionRequest | null, next: PositionRequest): PositionRequest | null {
  if (!held || next.kind === 'seek') return next;
  const delta = (held.kind === 'step' ? held.delta : (held.then?.delta ?? 0)) + next.delta;
  if (held.kind === 'step') return delta ? { ...next, delta } : null;
  return delta ? { ...held, then: { delta, frame: next.frame } } : seekTo(held);
}

const stepAfter = (pos: PositionRequest): Step | null => (pos.kind === 'step' ? pos : (pos.then ?? null));

const slotOf = (pos: PositionRequest): number => (pos.kind === 'seek' && pos.then ? pos.then.frame : pos.frame);

export interface OpRequest {
  readonly pos?: PositionRequest | null;
  readonly playing: boolean;
  readonly rate: number;
  readonly loop: boolean;
  readonly follow: string | null;
  readonly hidden: boolean;
}

export interface OpPollResult {
  readonly ackedPos: AppliedPosition | null;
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
  readonly stepFrom: Picture | null;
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
  private acknowledgedPos: AppliedPosition | null = null;
  private stage: Picture | null = null;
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
    if (this.queued?.req.pos) return slotOf(this.queued.req.pos);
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
    if (this.queued?.req.pos) return slotOf(this.queued.req.pos);
    return this.requestedPos?.frame ?? null;
  }

  unresolved(have?: Have | null): PositionRequest | null {
    const pending = this.ownPending ? (this.inFlight?.want.pos ?? null) : null;
    const sent = pending && have?.applied.pos?.gen === pending.gen ? null : pending;
    const held = this.queued?.req.pos ?? null;
    if (!sent && !held) return null;
    const base = sent ? this.owedFrom(sent, have?.stepFrom) : this.restingOn(pending, have);
    if (base === undefined) return null;
    const pos = held ? composePosition(base, held) : base;
    return pos?.kind === 'seek' ? pos : null;
  }

  private restingOn(applied: Position | null, have?: Have | null): PositionRequest | null {
    const landed = applied && have?.applied.pos;
    const at = have?.stage ?? landed ?? this.stage;
    return at ? seekTo(at) : null;
  }

  private owedFrom(sent: Position, stepFrom?: Picture & { readonly gen: Gen }): PositionRequest | undefined {
    if (sent.kind === 'seek') return seekTo(sent);
    const from = stepFrom?.gen === sent.gen ? stepFrom : this.inFlight?.stepFrom;
    if (!from) return undefined;
    return (
      composePosition(seekTo(from), {
        kind: 'step',
        delta: sent.delta,
        frame: this.requestedPos?.frame ?? from.frame,
      }) ?? undefined
    );
  }

  get controlsAcked(): boolean {
    return this.requestedControlsGen === null || this.acknowledgedControlsGen === this.requestedControlsGen;
  }

  get hasPendingPos(): boolean {
    return !!this.queued?.req.pos || this.ownPending;
  }

  private get ownPending(): boolean {
    const pos = this.inFlight?.want.pos;
    return !!pos && this.acknowledgedPos?.gen !== pos.gen;
  }

  get heldSeek(): number | null {
    const pos = this.queued?.req.pos;
    return pos?.kind === 'seek' && !pos.then ? pos.frame : null;
  }

  get holdsStep(): boolean {
    const pos = this.queued?.req.pos;
    return !!pos && stepAfter(pos) !== null;
  }

  get inFlightGen(): { readonly controls: Gen | null; readonly pos: Gen | null } {
    return { controls: this.inFlight?.want.gen ?? null, pos: this.inFlight?.want.pos?.gen ?? null };
  }

  clearPosition(): void {
    this.requestedPos = null;
    this.stage = null;
    this.queued = null;
    if (this.inFlight?.want.pos) {
      this.inFlight = { ...this.inFlight, want: { ...this.inFlight.want, pos: null } };
    }
  }

  notePosition(frame: number | null, rel?: number): void {
    if (this.hasPendingPos) return;
    this.stage = frame === null ? null : pictureOf({ frame, rel });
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
    // Controls alone: the same ones change nothing; others keep the position in flight and the one held behind it.
    const controls = pos ? undefined : this.controlsOnly(req, now, this.ownPending || decoderPending);
    if (controls !== undefined) return controls;
    if (pos && this.holds(pos, req.playing, decoderPending)) {
      const since = this.queued ? this.queued.since : now;
      const held = composePosition(this.queued?.req.pos ?? null, pos);
      this.queued = held && { req: { ...req, pos: held }, since };
      if (!held) return this.controlsOnly(req, now, true) ?? null;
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

  /** Paused positions wait behind a seek in flight; a step never behind the decoder's own: it counts from the stage. */
  private holds(pos: PositionRequest, playing: boolean, decoderPending: boolean): boolean {
    if (playing || (pos.kind === 'seek' && pos.now)) return false;
    return this.ownPending || (pos.kind === 'step' ? this.queued !== null : decoderPending);
  }

  poll(have: Have, now: number): OpPollResult {
    let ackedPos: { readonly gen: Gen; readonly frame: number } | null = null;
    let ackedControls: Gen | null = null;
    const cur = this.inFlight;

    if (cur) {
      const pos = cur.want.pos;
      const applied = have.applied.pos;
      if (pos && applied?.gen === pos.gen && this.acknowledgedPos?.gen !== pos.gen) {
        this.acknowledgedPos = applied;
        this.stage = pictureOf(applied);
        ackedPos = applied;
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
      const posPending = this.ownPending || have.facts.pendingSeek;
      // A held step waits for the picture it steps from: sent sooner it would step from the wrong one.
      const expired =
        this.queued.req.pos?.kind !== 'step' && !this.queued.req.hidden && now - this.queued.since > this.holdMaxMs;
      if (!posPending || (this.queued.req.playing && !this.holdsStep) || expired) {
        const next = this.queued.req;
        this.queued = null;
        return { ackedPos, ackedControls, dispatch: this.dispatch(next, now, 0), retried: false, timedOut: false };
      }
    }

    // A hidden tile applies no position: hidden time is no waiting time (show starts the clock again).
    if (this.inFlight && !this.inFlight.want.hidden && now - this.inFlight.sentAt >= this.ackTimeoutMs) {
      if (this.inFlight.retries < 1) {
        const prev = this.inFlight;
        const owed = this.ownPending ? prev.want.pos : null;
        const controls = controlsOf(prev.want);
        // A step goes again as itself (its generation): the decoder steps from the same picture, never twice.
        const seek = owed?.kind === 'seek' ? { ...seekTo(owed), now: true } : null;
        const retry = prev.retries + 1;
        const want =
          owed?.kind === 'step'
            ? this.send({ ...controls, gen: this.nextGen(), pos: { ...owed, attempt: retry } }, now, retry)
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
    this.stage = null;
  }

  refuse(want: Want): void {
    if (this.inFlight?.want !== want) return;
    const unmoved = this.stage;
    this.cancel();
    this.stage = unmoved;
    this.requestedControlsGen = this.acknowledgedControlsGen;
    this.requestedPos = this.acknowledgedPos;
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
    const shown = this.lastControls?.hidden === true && !req.hidden;
    if (this.queued) {
      this.queued = { req: { ...this.queued.req, ...controlsOf(req) }, since: shown ? now : this.queued.since };
    }
    const playing = req.playing && !this.holdsStep; // a held step keeps the decoder paused until it is sent
    const want = { ...controlsOf(req), playing, gen: this.nextGen(), pos: this.inFlight?.want.pos ?? null };
    this.send(want, shown ? now : (this.inFlight?.sentAt ?? now), this.inFlight?.retries ?? 0);
    this.lastControls = controlsOf(req);
    return want;
  }

  private dispatch(req: OpRequest, now: number, retries: number): Want {
    const gen = this.nextGen();
    const next = req.pos ?? null;
    const then = next?.kind === 'seek' ? (next.then ?? null) : null;
    let pos: Position | null = null;
    if (next?.kind === 'seek') pos = { kind: 'seek', ...pictureOf(next), gen };
    else if (next) pos = { kind: 'step', delta: next.delta, gen };
    if (then) this.queued = { req: { ...req, pos: { kind: 'step', ...then } }, since: now };
    const from = next?.kind === 'step' ? this.stage : null;
    const want = this.send({ ...controlsOf(req), playing: req.playing && !then, gen, pos }, now, retries, next?.frame);
    if (this.inFlight) this.inFlight = { ...this.inFlight, stepFrom: from };
    this.lastControls = controlsOf(req);
    return want;
  }

  private send(want: Want, now: number, retries: number, frame = this.requestedPos?.frame): Want {
    const stepFrom = want.pos?.kind === 'step' ? (this.inFlight?.stepFrom ?? null) : null;
    this.requestedControlsGen = want.gen;
    if (want.pos && frame !== undefined) this.requestedPos = { frame, gen: want.pos.gen };
    this.lastControls = controlsOf(want);
    this.inFlight = { want, sentAt: now, retries, stepFrom };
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
