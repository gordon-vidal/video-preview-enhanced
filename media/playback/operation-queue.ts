import type { PictureAnchor } from './anchor';
import type { Gen, Have, PortReceipt, Want, WantPosition } from './decoder-port';
import {
  appendStep,
  appendSteps,
  IDLE,
  idle,
  navigate,
  nextMove,
  NO_STEPS,
  type Navigation,
  type StepRuns,
} from './navigation';

export const ACK_TIMEOUT_MS = 10_000;
export const HOLD_MAX_MS = 8000;

interface Controls {
  readonly playing: boolean;
  readonly rate: number;
  readonly loop: boolean;
  readonly follow: string | null;
  readonly hidden: boolean;
}

export interface SeekPos {
  readonly frame: number;
  readonly land?: number;
  readonly now?: boolean;
  readonly anchor?: PictureAnchor;
}

export interface OpRequest extends Controls {
  readonly pos?: SeekPos | null;
  /** A paused step of this many pictures, after the moves before it land. */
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

/** A seek waiting to be sent: its logical request is fixed when it is asked, so a later seek visibly supersedes it. */
interface HeldSeek extends SeekPos {
  readonly request: number;
}

/** Where a logical request stands: landed (with its receipt), still on its way, or superseded and never to land. */
export type RequestStatus = LandedPos | 'pending' | 'superseded';

interface InFlight {
  readonly want: Want;
  readonly sentAt: number;
  readonly retries: number;
}

const controlsOf = (c: Controls): Controls => ({
  playing: c.playing,
  rate: c.rate,
  loop: c.loop,
  follow: c.follow,
  hidden: c.hidden,
});

const sameControls = (a: Controls, b: Controls): boolean =>
  a.playing === b.playing && a.rate === b.rate && a.loop === b.loop && a.follow === b.follow && a.hidden === b.hidden;

/**
 * One tile's attempts: the controls asked last, and one ordered navigation (navigation.ts) sent a move at a time. A
 * controls change goes out at once and keeps the move on its way; it never drops or reorders a move held behind it.
 */
export class OperationQueue {
  private readonly holdMaxMs: number;
  private readonly ackTimeoutMs: number;
  private readonly nextGen: () => Gen;
  private requestedControlsGen: Gen | null = null;
  private acknowledgedControlsGen: Gen | null = null;
  private requestedPos: { readonly frame: number; readonly gen: Gen } | null = null;
  private acknowledgedPos: LandedPos | null = null;
  private inFlight: InFlight | null = null;
  /** The moves not sent yet. */
  private nav: Navigation<HeldSeek> = IDLE;
  /** Since when a held seek waits for the move in flight. */
  private heldSince = 0;
  /** The picture the last move landed on while more were held: the next step counts from it. */
  private from: PortReceipt | null = null;
  private requests = 0;
  private controls: Controls | null = null;
  private sent: Controls | null = null;
  /** The controls asked last wait for steps (Play after them): a poll sends them once the steps land. */
  private owed = false;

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
    if (this.nav.seek) return this.nav.seek.frame;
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

  /** The last landed position, with the receipt that answered it. */
  get landed(): LandedPos | null {
    return this.acknowledgedPos;
  }

  /** The logical request asked last: right after enqueue of a seek, that seek's. */
  get lastRequest(): number {
    return this.requests;
  }

  /** Whether `request` landed (the latest landing), is held or on its way, or was superseded or cancelled. */
  status(request: number): RequestStatus {
    if (this.acknowledgedPos?.request === request) return this.acknowledgedPos;
    return this.nav.seek?.request === request || this.unlanded()?.request === request ? 'pending' : 'superseded';
  }

  get lastRequestedFrame(): number | null {
    return this.nav.seek?.frame ?? this.requestedPos?.frame ?? null;
  }

  get controlsAcked(): boolean {
    return this.requestedControlsGen === null || this.acknowledgedControlsGen === this.requestedControlsGen;
  }

  get hasPendingPos(): boolean {
    return !idle(this.nav) || !!this.unlanded();
  }

  /** A move the decoder has not applied yet: one held here, or one sent that `have` does not answer. */
  unapplied(have: Have): boolean {
    const pos = this.unlanded();
    return !idle(this.nav) || (!!pos && have.applied.pos !== pos.gen);
  }

  /** The moves not landed, in order: a held seek supersedes the move on its way, else that move leads the held ones. */
  remaining(): Navigation<SeekPos> {
    const u = this.unlanded();
    if (!u || this.nav.seek) return this.nav;
    if (u.step)
      return Object.freeze({ seek: null, steps: appendSteps(appendStep(NO_STEPS, u.step.steps), this.nav.steps) });
    const seek: SeekPos = {
      frame: u.frame,
      ...(u.land ? { land: u.land } : {}),
      ...(u.anchor ? { anchor: u.anchor } : {}),
    };
    return Object.freeze({ seek, steps: this.nav.steps });
  }

  /** The steps still to land, in order: the one in flight, then those held. */
  get pendingSteps(): StepRuns {
    return appendSteps(appendStep(NO_STEPS, this.unlanded()?.step?.steps ?? 0), this.nav.steps);
  }

  /** The seek held behind the move in flight, as asked: where it goes, the way it lands, its picture. */
  get heldSeek(): SeekPos | null {
    const held = this.nav.seek;
    if (!held) return null;
    const { request: _asked, ...seek } = held;
    return seek;
  }

  get inFlightGen(): { readonly controls: Gen | null; readonly pos: Gen | null } {
    return { controls: this.inFlight?.want.gen ?? null, pos: this.inFlight?.want.pos?.gen ?? null };
  }

  clearPosition(): void {
    this.requestedPos = null;
    this.nav = IDLE;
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
    this.sent = null;
  }

  /**
   * The controls asked last, and a seek or step after the moves before it; returns the Want to send now, if any.
   * `amendable`: the decoder takes more pictures into the step on its way (DecoderFacts.amendable).
   */
  enqueue(req: OpRequest, now: number, decoderPending = false, amendable = false): Want | null {
    if (req.step !== undefined && (!Number.isSafeInteger(req.step) || req.playing)) {
      throw new RangeError('A step is a whole number of paused pictures');
    }
    const grown = amendable && req.step ? this.grow(req, req.step) : null;
    if (grown) return grown;
    const before = this.nav;
    if (req.step !== undefined) this.nav = navigate(before, { kind: 'step', steps: req.step });
    else if (req.pos) this.nav = navigate(before, { kind: 'seek', seek: { ...req.pos, request: ++this.requests } });
    if (idle(before) && !idle(this.nav)) this.from = null;
    if (req.pos && !before.seek) this.heldSince = now;
    this.controls = controlsOf(req);
    return this.next(now, !!this.unlanded() || decoderPending);
  }

  poll(have: Have, now: number): OpPollResult {
    const acked = this.acknowledge(have);
    const result = (dispatch: Want | null, retried = false, timedOut = false): OpPollResult => ({
      ...acked,
      dispatch,
      retried,
      timedOut,
    });
    const unlanded = this.unlanded();
    const next = this.next(now, !!unlanded || have.facts.pendingSeek, this.owed);
    if (next) return result(next);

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
      if (!this.nav.seek) this.nav = IDLE;
      return result(null, false, true);
    }
    return result(null);
  }

  /**
   * `k` more pictures into the step on its way, sent at once: the same request under a new generation, so a landing of
   * the shorter step answers nothing. Null when it has to wait instead: only a step the same way joins (navigation.ts),
   * with nothing held before it and the decoder in sight. It keeps its deadline and its one retry.
   */
  private grow(req: Controls, k: number): Want | null {
    const cur = this.inFlight;
    const pos = this.unlanded();
    if (!cur || !pos?.step || !idle(this.nav) || req.hidden || cur.want.hidden) return null;
    const { steps, from } = pos.step;
    if (Math.sign(steps) !== Math.sign(k)) return null;
    this.controls = controlsOf(req);
    this.owed = false;
    return this.dispatch(this.controls, cur.sentAt, cur.retries, (gen) => ({
      ...pos,
      gen,
      frame: Math.max(0, pos.frame + k),
      step: { steps: steps + k, from },
    }));
  }

  cancel(): void {
    this.inFlight = null;
    this.nav = IDLE;
    this.controls = null;
    this.sent = null;
    this.owed = false;
  }

  dispose(): void {
    this.cancel();
    this.requestedControlsGen = null;
    this.acknowledgedControlsGen = null;
    this.requestedPos = null;
    this.acknowledgedPos = null;
  }

  /** The next attempt: the head move once it is due, else the controls asked last. */
  private next(now: number, posPending: boolean, controls = true): Want | null {
    const c = this.controls;
    if (!c) return null;
    if (this.moveDue(c, now, posPending)) return this.move(c, now);
    return controls ? this.sendControls(c, now) : null;
  }

  /**
   * A step goes once the move before it landed; a paused seek waits for that too, bounded, while Play and a seek asked
   * for now go at once. A hidden decoder applies no position and re-seeks by itself once shown: the moves wait for
   * that, a seek asked for now included.
   */
  private moveDue(c: Controls, now: number, posPending: boolean): boolean {
    const { seek, steps } = this.nav;
    if (c.hidden || this.sent?.hidden) {
      if (seek?.now) this.nav = Object.freeze({ seek: { ...seek, now: false }, steps });
      return false;
    }
    if (!seek) return steps.length > 0 && !posPending;
    return !!seek.now || c.playing || !posPending || now - this.heldSince > this.holdMaxMs;
  }

  /**
   * The controls asked last go at once, paused while Play waits for the steps (a show or a rate change never waits for
   * them). A paused move on its way keeps its generation: the decoder never hears it twice, and the moves after it
   * count from where it lands, and it keeps its deadline and its one retry. A hide suspends it, never drops it, and
   * Play waits for it as for the steps. A playing seek rides along while Play stays asked; it is not carried into a
   * pause, which the decoder must apply at once.
   */
  private sendControls(c: Controls, now: number): Want | null {
    const cur = this.inFlight;
    const pos = this.unlanded();
    const playingSeek = !!cur?.want.playing;
    this.owed = c.playing && (this.nav.steps.length > 0 || (!!pos && !playingSeek));
    const want = this.owed ? { ...c, playing: false } : c;
    if (this.sent && sameControls(this.sent, want)) return null;
    const unlanded = playingSeek && !want.playing ? null : pos;
    // A hidden page may never poll: the wait of a move kept over a hide starts again at the show.
    if (unlanded && cur) return this.dispatch(want, cur.want.hidden ? now : cur.sentAt, cur.retries, () => unlanded);
    return this.dispatch(want, now, 0, null);
  }

  /** The acknowledgements of the attempt in flight: a landing names its receipt. */
  private acknowledge(have: Have): { ackedPos: LandedPos | null; ackedControls: Gen | null } {
    const cur = this.inFlight;
    if (!cur) return { ackedPos: null, ackedControls: null };
    const pos = cur.want.pos;
    const landed = pos && have.applied.pos === pos.gen && this.acknowledgedPos?.gen !== pos.gen;
    const ackedPos = landed ? this.land(pos, have) : null;
    const controls = have.applied.controls === cur.want.gen && this.acknowledgedControlsGen !== cur.want.gen;
    if (controls) this.acknowledgedControlsGen = cur.want.gen;
    const posDone = !pos || this.acknowledgedPos?.gen === pos.gen;
    if (posDone && this.acknowledgedControlsGen === cur.want.gen) this.inFlight = null;
    return { ackedPos, ackedControls: controls ? cur.want.gen : null };
  }

  /** Sends the head move; it plays only when nothing follows it. */
  private move(c: Controls, now: number): Want | null {
    const head = nextMove(this.nav);
    if (!head) return null;
    this.nav = head.rest;
    const { move } = head;
    const playing = c.playing && move.kind === 'seek' && idle(this.nav);
    const pos = move.kind === 'seek' ? this.seekTo(move.seek) : this.stepTo(move.steps);
    this.owed = playing !== c.playing;
    return this.dispatch({ ...c, playing }, now, 0, pos);
  }

  /** The answering receipt names the landed picture; only a port without pictures falls back to its facts. */
  private land(pos: WantPosition, have: Have): LandedPos {
    const receipt = have.landed ?? null;
    const frame = receipt?.frame ?? have.facts.shown ?? pos.frame;
    this.acknowledgedPos = { gen: pos.gen, request: pos.request ?? null, frame, receipt };
    // A step's frame was only its guess: two pictures can share a frame number.
    if (pos.step && this.requestedPos?.gen === pos.gen) this.requestedPos = { frame, gen: pos.gen };
    if (!idle(this.nav)) this.from = receipt;
    return this.acknowledgedPos;
  }

  /** The in-flight position not yet landed. */
  private unlanded(): WantPosition | null {
    const pos = this.inFlight?.want.pos ?? null;
    return pos && this.acknowledgedPos?.gen !== pos.gen ? pos : null;
  }

  private seekTo(pos: HeldSeek): (gen: Gen) => WantPosition {
    return (gen) => ({
      frame: pos.frame,
      gen,
      request: pos.request,
      ...(pos.land ? { land: pos.land } : {}),
      ...(pos.anchor ? { anchor: pos.anchor } : {}),
    });
  }

  private stepTo(steps: number): (gen: Gen) => WantPosition {
    const from = this.from;
    const at = from?.frame ?? this.acknowledgedPos?.frame ?? this.requestedPos?.frame ?? 0;
    const request = ++this.requests;
    return (gen) => ({ frame: Math.max(0, at + steps), gen, request, step: { steps, from } });
  }

  private dispatch(c: Controls, now: number, retries: number, position: ((gen: Gen) => WantPosition) | null): Want {
    const gen = this.nextGen();
    const pos = position ? position(gen) : null;
    const want: Want = { gen, pos, ...controlsOf(c) };
    this.requestedControlsGen = gen;
    if (pos) this.requestedPos = { frame: pos.frame, gen: pos.gen };
    this.sent = controlsOf(c);
    this.inFlight = { want, sentAt: now, retries };
    return want;
  }
}
