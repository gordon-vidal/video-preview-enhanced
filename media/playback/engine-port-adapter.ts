import {
  seekableOf,
  type AckEvent,
  type DecoderPort,
  type FollowerClock,
  type Gen,
  type Have,
  type PictureQuality,
  type Position,
  type Want,
} from './decoder-port';

/** What the adapter reads of a VideoSink PresentationReceipt (media/engine/video-sink.ts): the picture now on stage. */
export interface PresentedPicture {
  readonly pts: number;
  readonly frame: number | null;
  readonly quality: PictureQuality;
  /** The decoder generation that drew it. */
  readonly gen: Gen;
  /** Rises by one with every presentation of the port's sink. */
  readonly revision: number;
}

type Moves = 'play' | 'pause' | 'setRate' | 'setLoop' | 'setHidden' | 'seekFrame' | 'stepFrame' | 'setFollowerMode';
type DecoderControls = Pick<DecoderPort, 'portFacts' | 'portInfo' | Moves> & {
  onPresented(listener: (picture: PresentedPicture) => void): () => void;
};

interface Request {
  readonly want: Want;
  readonly clock: FollowerClock | null;
}

interface PendingPosition {
  readonly pos: Position;
  readonly decoderGen: Gen;
  readonly positionGen: Gen;
  /** The sink revision on stage when it was sent. */
  readonly revision: number;
  readonly from?: number;
  readonly stays?: boolean;
}

function checkPosition(pos: Position): void {
  if (pos.kind === 'seek' && !(Number.isSafeInteger(pos.frame) && pos.frame >= 0)) {
    throw new RangeError('Invalid playback frame');
  } else if (pos.kind === 'step' && !(Number.isSafeInteger(pos.delta) && pos.delta !== 0)) {
    throw new RangeError('Invalid frame step');
  } else if (pos.kind !== 'seek' && pos.kind !== 'step') {
    throw new RangeError('Invalid playback position');
  }
}

export class EnginePortAdapter {
  private request: Request | null = null;
  private configured: Request | null = null;
  private controls: Gen | null = null;
  private position: PendingPosition | null = null;
  private appliedPos: Gen | null = null;
  private appliedFrame: number | null = null;
  private stage: PresentedPicture | null = null;
  private opened = false;
  private resyncGen: Gen | null = null;
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly decoder: DecoderControls,
    private readonly ack: (event: AckEvent) => void,
  ) {
    this.unsubscribe = decoder.onPresented((picture) => {
      this.stage = picture;
    });
  }

  setWant(want: Want, clock?: FollowerClock): void {
    if (this.closed) throw new Error('Decoder port is closed');
    if (want.follow !== null && !clock) {
      throw new Error('Follower playback requires a clock');
    }
    if (!(Number.isFinite(want.rate) && want.rate > 0)) throw new RangeError('Invalid playback rate');
    const pos = want.pos;
    if (pos) checkPosition(pos);
    if (pos && !seekableOf(this.decoder)) throw new Error('Decoder position is unavailable for this source');
    this.request = { want, clock: want.follow === null ? null : (clock ?? null) };
    if (this.opened) this.reconcile(true);
  }

  have(): Have {
    return {
      facts: this.decoder.portFacts(),
      applied: { controls: this.controls, pos: this.appliedPos, posFrame: this.appliedFrame },
    };
  }

  reconcile(open: boolean): void {
    if (open) this.opened = true;
    const request = this.request;
    if (!request || !open) return;
    const { want, clock } = request;
    const d = this.decoder;

    const previous = this.configured;
    if (previous?.want.gen !== want.gen) {
      if (previous ? previous.want.hidden !== want.hidden : want.hidden) this.setHidden(want.hidden);
      if (!previous || previous.want.rate !== want.rate) d.setRate(want.rate);
      if (!previous || previous.want.loop !== want.loop) d.setLoop(want.loop);
      if (previous?.want.follow !== want.follow || (clock && previous?.clock !== clock)) d.setFollowerMode(clock);
      this.configured = request;
    }

    const facts = d.portFacts();
    const resyncing = this.resyncing(facts);

    let landed = false;
    const pos = seekableOf(d) ? want.pos : null;
    if (pos && pos.gen !== this.appliedPos && !want.hidden) {
      const again = this.position?.pos.gen === pos.gen ? this.position : null;
      if (resyncing && !again) return;
      const resyncIsTheSeek = resyncing && again?.pos.kind === 'seek';
      const sentAgain = pos.kind === 'step' && again?.pos.kind === 'step' && pos.attempt !== again.pos.attempt;
      const same = again && (again.positionGen === facts.positionGen || resyncIsTheSeek);
      const kept = same && !sentAgain ? { ...again, decoderGen: facts.gen, positionGen: facts.positionGen } : null;
      const pending = (this.position = kept ?? this.issue(want.playing, pos, again));
      if (!want.playing && d.portFacts().playing) d.pause();
      const frame = this.answer(pending);
      if (frame === null) return;
      landed = true;
      this.appliedPos = pos.gen;
      this.appliedFrame = frame;
      this.position = null;
      this.ack({ operation: 'position', gen: pos.gen, frame });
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

  private setHidden(hidden: boolean): void {
    const d = this.decoder;
    const before = d.portFacts().gen;
    d.setHidden(hidden);
    const after = d.portFacts();
    this.resyncGen = !hidden && after.pendingSeek && after.gen !== before ? after.gen : null;
  }

  private resyncing(facts: Have['facts']): boolean {
    if (!facts.pendingSeek || facts.gen !== this.resyncGen) this.resyncGen = null;
    return this.resyncGen !== null;
  }

  /** A step sent again steps from the picture it first stepped from, never twice; it plays once its picture answers. */
  private issue(playing: boolean, pos: Position, again: PendingPosition | null): PendingPosition {
    const d = this.decoder;
    const before = d.portFacts();
    const revision = this.stage?.revision ?? 0;
    if (before.playing && (!playing || pos.kind === 'step')) d.pause();
    const from = pos.kind === 'step' ? (again ? again.from : this.stage?.pts) : undefined;
    const stays = pos.kind === 'step' && !d.stepFrame(pos.delta, from);
    if (pos.kind !== 'step') d.seekFrame(pos.frame);
    if (playing && !before.playing && pos.kind !== 'step') d.play();
    const { gen, positionGen } = d.portFacts();
    return { pos, decoderGen: gen, positionGen, revision, ...(from === undefined ? {} : { from }), stays };
  }

  /**
   * The frame that answers a pending position: a settled, non-quick picture of its decoder generation presented after
   * it, or (no redraw) a seek's exact target or a step with nowhere to go. A nominal frame never answers a step.
   */
  private answer(pending: PendingPosition): number | null {
    const have = this.decoder.portFacts();
    if (have.pendingSeek) return null;
    // A source without pictures (audio only) has no receipt to wait for: its settled position answers.
    if (this.decoder.portInfo()?.stepAdjacency === 'unavailable')
      return Number.isFinite(have.frame) ? have.frame : null;
    const stage = this.stage;
    if (!stage || stage.quality === 'quick' || stage.frame === null || have.stale) return null;
    const { pos } = pending;
    const same = pos.kind === 'seek' ? stage.frame === pos.frame : pending.stays === true;
    const answers = stage.revision > pending.revision ? stage.gen === pending.decoderGen : same;
    return answers ? stage.frame : null;
  }

  dispose(): void {
    this.closed = true;
    this.unsubscribe();
    this.request = null;
    this.configured = null;
    this.controls = null;
    this.position = null;
    this.stage = null;
    this.resyncGen = null;
  }
}
