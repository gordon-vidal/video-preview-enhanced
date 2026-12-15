import type { AckEvent, DecoderPort, FollowerClock, Gen, Have, PictureQuality, Want } from './decoder-port';

/** What the adapter reads of a VideoSink PresentationReceipt (media/engine/video-sink.ts): the picture now on stage. */
export interface PresentedPicture {
  readonly frame: number | null;
  readonly quality: PictureQuality;
  /** The decoder generation that drew it. */
  readonly gen: Gen;
  /** Rises by one with every presentation of the port's sink. */
  readonly revision: number;
}

type DecoderControls = Pick<
  DecoderPort,
  'portFacts' | 'portInfo' | 'play' | 'pause' | 'setRate' | 'setLoop' | 'setHidden' | 'seekFrame' | 'setFollowerMode'
> & { onPresented(listener: (picture: PresentedPicture) => void): () => void };

interface Request {
  readonly want: Want;
  readonly clock: FollowerClock | null;
}

interface PendingPosition {
  readonly gen: Gen;
  readonly frame: number;
  readonly land?: number;
  readonly decoderGen: Gen;
  /** The sink revision on stage when the seek was sent. */
  readonly revision: number;
}

export class EnginePortAdapter {
  private request: Request | null = null;
  private configured: Request | null = null;
  private controls: Gen | null = null;
  private position: PendingPosition | null = null;
  private appliedPos: Gen | null = null;
  private stage: PresentedPicture | null = null;
  private opened = false;
  private seekable = true;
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
    if (want.pos && !(Number.isSafeInteger(want.pos.frame) && want.pos.frame >= 0)) {
      throw new RangeError('Invalid playback frame');
    }
    this.request = { want, clock: want.follow === null ? null : (clock ?? null) };
    if (this.opened) this.reconcile(true, this.seekable);
  }

  have(): Have {
    return {
      facts: this.decoder.portFacts(),
      applied: { controls: this.controls, pos: this.appliedPos },
    };
  }

  reconcile(open: boolean, seekable = true): void {
    if (open) {
      this.opened = true;
      this.seekable = seekable;
    }
    const request = this.request;
    if (!request || !open) return;
    const { want, clock } = request;
    const d = this.decoder;
    if (want.pos && !seekable) throw new Error('Decoder position is unavailable for this source');

    const previous = this.configured;
    if (previous?.want.gen !== want.gen) {
      if (previous ? previous.want.hidden !== want.hidden : want.hidden) d.setHidden(want.hidden);
      if (!previous || previous.want.rate !== want.rate) d.setRate(want.rate);
      if (!previous || previous.want.loop !== want.loop) d.setLoop(want.loop);
      if (previous?.want.follow !== want.follow || (clock && previous?.clock !== clock)) d.setFollowerMode(clock);
      this.configured = request;
    }

    let landed = false;
    const pos = want.pos;
    if (pos && pos.gen !== this.appliedPos && !want.hidden) {
      const before = d.portFacts();
      if (this.position?.gen !== pos.gen || this.position.decoderGen !== before.gen) {
        const revision = this.stage?.revision ?? 0;
        if (before.playing && !want.playing) d.pause();
        d.seekFrame(pos.frame, false, pos.land ?? 0);
        if (want.playing && !before.playing) d.play();
        this.position = { ...pos, decoderGen: d.portFacts().gen, revision };
      }
      const frame = this.answer(this.position);
      if (frame === null) return;
      landed = true;
      this.appliedPos = pos.gen;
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

  /**
   * The frame that answers a pending position, or null: a settled decoder with a non-quick picture on stage that was
   * presented after the seek by its decoder generation, or (no redraw) was already there showing the exact target.
   */
  private answer(pending: PendingPosition): number | null {
    const have = this.decoder.portFacts();
    if (have.pendingSeek) return null;
    // A source without pictures (audio only) has no receipt to wait for: its settled position answers.
    if (this.decoder.portInfo()?.stepAdjacency === 'unavailable')
      return Number.isFinite(have.frame) ? have.frame : null;
    const stage = this.stage;
    if (!stage || stage.quality === 'quick' || stage.frame === null || have.stale) return null;
    const answers =
      stage.revision > pending.revision ? stage.gen === pending.decoderGen : stage.frame === pending.frame;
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
  }
}
