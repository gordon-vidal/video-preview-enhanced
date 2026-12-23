import { anchorOfReceipt, PICTURE_PTS_SLACK_S, samePicture } from './anchor';
import type { AckEvent, DecoderPort, FollowerClock, Gen, Have, PortReceipt, Want, WantPosition } from './decoder-port';

type DecoderControls = Pick<
  DecoderPort,
  | 'portFacts'
  | 'portInfo'
  | 'play'
  | 'pause'
  | 'setRate'
  | 'setLoop'
  | 'setHidden'
  | 'seekFrame'
  | 'seekTime'
  | 'stepFrame'
  | 'setFollowerMode'
> & { onPresented(listener: (receipt: PortReceipt) => void): () => void };

interface Request {
  readonly want: Want;
  readonly clock: FollowerClock | null;
}

interface PendingPosition extends WantPosition {
  /** The decoder generation after the send, and (a step) before it. */
  readonly decoderGen: Gen;
  readonly fromGen: Gen;
  /** The decoder's op after the send: a seek or step anyone else asks of it since supersedes this one. */
  readonly op: number;
  /** The sink revision on stage when the seek was sent. */
  readonly revision: number;
  /** A step's picture to count from, pinned at its first send: a retry never counts from where the first one went. */
  readonly base: PortReceipt | null;
  /** seek: absolute; base: a step seeking its base first; step: stepping; clamped: no picture that way. */
  readonly phase: 'seek' | 'base' | 'step' | 'clamped';
}

/** Receipts of one sink name its pictures exactly; a base from an earlier decoder may be rounded differently. */
const samePts = (a: PortReceipt, b: PortReceipt) =>
  a.sink === b.sink ? a.pts === b.pts : Math.abs(a.pts - b.pts) <= PICTURE_PTS_SLACK_S;

/** Whether a settled, non-quick picture on stage answers `pending` while its decoder is in generation `gen`. */
function answers(pending: PendingPosition, stage: PortReceipt, gen: Gen, startT: number): boolean {
  const fresh = stage.revision > pending.revision;
  const base = pending.base;
  if (pending.phase === 'step') {
    const moved = !base || !samePts(stage, base);
    // A step served from memory had its picture in hand: its base never answers it, not even redrawn by a later
    // decode. A decoded step may end on its base: there was no picture that way.
    const decoded = pending.decoderGen !== pending.fromGen && stage.gen !== pending.fromGen;
    return fresh && stage.gen === gen && (moved || decoded);
  }
  if (pending.phase !== 'seek') {
    return (
      (!base || samePts(stage, base)) && (!fresh || pending.phase === 'clamped' || stage.gen === pending.decoderGen)
    );
  }
  if (fresh) return stage.gen === pending.decoderGen;
  return pending.anchor ? samePicture(anchorOfReceipt(stage, startT), pending.anchor) : stage.frame === pending.frame;
}

/**
 * Whether the decoder no longer works on a move it was sent: a step, once anyone else's op replaced it; a seek, once a
 * newer decoder generation replaced it and settled (shown again, a decoder re-seeks by itself: nothing goes over that).
 */
function superseded(p: PendingPosition, now: Pick<Have['facts'], 'gen' | 'op' | 'pendingSeek'>): boolean {
  return p.step ? p.op !== now.op : p.decoderGen !== now.gen && !now.pendingSeek;
}

export class EnginePortAdapter {
  private request: Request | null = null;
  private configured: Request | null = null;
  private controls: Gen | null = null;
  private position: PendingPosition | null = null;
  private appliedPos: Gen | null = null;
  private landed: PortReceipt | null = null;
  private stage: PortReceipt | null = null;
  /** The visibility the decoder was last told. */
  private hidden = false;
  private opened = false;
  private seekable = true;
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly decoder: DecoderControls,
    private readonly ack: (event: AckEvent) => void,
  ) {
    this.unsubscribe = decoder.onPresented((receipt) => {
      this.stage = receipt;
    });
  }

  setWant(want: Want, clock?: FollowerClock): void {
    if (this.closed) throw new Error('Decoder port is closed');
    if (want.follow !== null && !clock) {
      throw new Error('Follower playback requires a clock');
    }
    if (!(Number.isFinite(want.rate) && want.rate > 0)) throw new RangeError('Invalid playback rate');
    if (want.pos && !(Number.isSafeInteger(want.pos.frame) && want.pos.frame >= 0)) {
      throw new RangeError('Invalid playback frame');
    }
    if (want.pos?.anchor && !Number.isFinite(want.pos.anchor.pts)) throw new RangeError('Invalid picture time');
    const steps = want.pos?.step?.steps;
    if (steps !== undefined && !(Number.isSafeInteger(steps) && steps !== 0)) throw new RangeError('Invalid step');
    this.request = { want, clock: want.follow === null ? null : (clock ?? null) };
    if (this.opened) this.reconcile(true, this.seekable);
    else this.configure(this.request, false);
  }

  have(): Have {
    return {
      facts: this.decoder.portFacts(),
      applied: { controls: this.controls, pos: this.appliedPos },
      landed: this.landed,
      stage: this.stage,
    };
  }

  reconcile(open: boolean, seekable = true): void {
    if (open) {
      this.opened = true;
      this.seekable = seekable;
    }
    const request = this.request;
    if (!request || !open) return;
    const { want } = request;
    const d = this.decoder;
    if (want.pos && !seekable) throw new Error('Decoder position is unavailable for this source');

    this.configure(request, true);

    let landed = false;
    const pos = want.pos;
    if (pos && pos.gen !== this.appliedPos && !want.hidden) {
      const before = d.portFacts();
      let p = this.position;
      // A step is never sent again for its decoder's new generation: that would count it twice. Superseded by a seek or
      // step it did not send, it goes again from its base.
      if (!p || p.gen !== pos.gen || superseded(p, before)) {
        if (before.playing && !want.playing) d.pause();
        p = this.position = this.send(pos);
        if (want.playing && !before.playing) d.play();
      }
      let answer = this.answer(p);
      if (answer && p.phase === 'base') {
        p = this.position = this.step(p);
        answer = this.answer(p);
      }
      if (!answer) return;
      landed = true;
      this.appliedPos = pos.gen;
      this.landed = answer.receipt;
      this.position = null;
      this.ack({ operation: 'position', gen: pos.gen, frame: answer.frame, receipt: answer.receipt });
      if (this.request !== request || this.closed) return;
    }

    if ((this.controls !== want.gen || landed) && d.portFacts().playing !== want.playing) {
      if (want.playing) d.play();
      else d.pause();
    }
    if (this.controls !== want.gen) {
      this.controls = want.gen;
      this.ack({ operation: 'controls', gen: want.gen });
    }
  }

  /**
   * The rate, Loop and follower clock reach a decoder still opening, as the latest Want names them. Its visibility
   * waits until it is open: an unopened engine drops a hide.
   */
  private configure(request: Request, open: boolean): void {
    const { want, clock } = request;
    const d = this.decoder;
    if (open && this.hidden !== want.hidden) {
      this.hidden = want.hidden;
      d.setHidden(want.hidden);
    }
    const previous = this.configured;
    if (previous?.want.gen === want.gen) return;
    if (!previous || previous.want.rate !== want.rate) d.setRate(want.rate);
    if (!previous || previous.want.loop !== want.loop) d.setLoop(want.loop);
    if (previous?.want.follow !== want.follow || (clock && previous?.clock !== clock)) d.setFollowerMode(clock);
    this.configured = request;
  }

  private send(pos: WantPosition): PendingPosition {
    const d = this.decoder;
    const stage = this.stage;
    const sent = { revision: stage?.revision ?? 0, fromGen: d.portFacts().gen };
    const step = pos.step;
    if (!step) {
      this.seek(pos);
      return { ...pos, ...sent, ...this.after(), base: null, phase: 'seek' };
    }
    const prior = this.position;
    const retry = pos.request !== undefined && prior?.request === pos.request && !!prior.step;
    const grown = retry ? this.grow(prior, pos, step.steps) : null;
    if (grown) return grown;
    // No base to seek back to: the step already sent goes on under the retry's generation, never a second time.
    if (retry && !prior.base) return { ...prior, gen: pos.gen, op: d.portFacts().op };
    const base = retry ? prior.base : (step.from ?? stage);
    if (!base || (!retry && stage && samePts(stage, base))) return this.step({ ...pos, ...sent, base, phase: 'step' });
    d.seekTime(base.pts - (d.portInfo()?.startT ?? 0), false, false, 0);
    return { ...pos, ...sent, ...this.after(), base, phase: 'base' };
  }

  private seek({ anchor, frame, land = 0 }: WantPosition): void {
    if (anchor) this.decoder.seekTime(anchor.pts, false, false, land);
    else this.decoder.seekFrame(frame, false, land);
  }

  /**
   * The step on its way grown to `steps`: the decoder is asked for the difference, and with no picture further that way
   * lands where it already goes. Null when it did not grow, or has to go again from its base.
   */
  private grow(prior: PendingPosition, pos: WantPosition, steps: number): PendingPosition | null {
    const more = prior.phase === 'step' ? steps - (prior.step?.steps ?? 0) : 0;
    if (more === 0 || superseded(prior, this.decoder.portFacts())) return null;
    this.decoder.stepFrame(more);
    return { ...prior, ...pos, ...this.after() };
  }

  private step(pending: Omit<PendingPosition, 'decoderGen' | 'op'>): PendingPosition {
    const d = this.decoder;
    const sent = { revision: this.stage?.revision ?? 0, fromGen: d.portFacts().gen };
    const moved = d.stepFrame(pending.step?.steps ?? 0);
    return { ...pending, ...sent, ...this.after(), phase: moved ? 'step' : 'clamped' };
  }

  /** The decoder's generation and op right after a send. */
  private after(): Pick<PendingPosition, 'decoderGen' | 'op'> {
    const f = this.decoder.portFacts();
    return { decoderGen: f.gen, op: f.op };
  }

  /**
   * The receipt that answers a pending position, or null: a settled decoder with a non-quick picture on stage, either
   * presented after the send by the decoder generation it answers, or (no redraw) proven to be the selected picture:
   * the exact target of a seek, the base of a step's base seek, or the base of a step the decoder could not move.
   */
  private answer(pending: PendingPosition): { frame: number; receipt: PortReceipt | null } | null {
    const have = this.decoder.portFacts();
    if (have.pendingSeek) return null;
    const info = this.decoder.portInfo();
    // A source without pictures (audio only) has no receipt to wait for: its settled position answers.
    if (info?.stepAdjacency === 'unavailable')
      return Number.isFinite(have.frame) ? { frame: have.frame, receipt: null } : null;
    const stage = this.stage;
    if (!stage || stage.quality === 'quick' || stage.frame === null || have.stale) return null;
    return answers(pending, stage, have.gen, info?.startT ?? 0) ? { frame: stage.frame, receipt: stage } : null;
  }

  dispose(): void {
    this.closed = true;
    this.unsubscribe();
    this.request = null;
    this.configured = null;
    this.controls = null;
    this.position = null;
    this.landed = null;
    this.stage = null;
  }
}
