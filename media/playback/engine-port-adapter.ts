import type { AckEvent, DecoderPort, FollowerClock, Gen, Have, Want } from './decoder-port';

type DecoderControls = Pick<DecoderPort, 'portFacts' | 'play' | 'pause' | 'setRate' | 'setLoop' | 'setHidden'
  | 'seekFrame' | 'setFollowerMode'>;

interface Request {
  readonly want: Want;
  readonly clock: FollowerClock | null;
}

interface PendingPosition {
  readonly gen: Gen;
  readonly frame: number;
  readonly land?: number;
  readonly decoderGen: Gen;
  readonly shownCount: number;
}

/** Bridges the tick-driven decoder APIs to generation-acknowledged requests. */
export class EnginePortAdapter {
  private request: Request | null = null;
  private configured: Request | null = null;
  private controls: Gen | null = null;
  private position: PendingPosition | null = null;
  private appliedPos: Gen | null = null;
  private opened = false;
  private seekable = true;
  private closed = false;

  constructor(private readonly decoder: DecoderControls, private readonly ack: (event: AckEvent) => void) {}

  setWant(want: Want, clock?: FollowerClock): void {
    if (this.closed) throw new Error('Decoder port is closed');
    if (want.follow !== null && !clock) {
      throw new Error('Follower playback requires a clock');
    }
    if (!(Number.isFinite(want.rate) && want.rate > 0)) throw new RangeError('Invalid playback rate');
    if (want.pos && !(Number.isSafeInteger(want.pos.frame) && want.pos.frame >= 0)) {
      throw new RangeError('Invalid playback frame');
    }
    this.request = { want, clock: want.follow === null ? null : clock ?? null };
    if (this.opened) this.reconcile(true, this.seekable);
  }

  have(): Have {
    return {
      facts: this.decoder.portFacts(),
      applied: { controls: this.controls, pos: this.appliedPos },
    };
  }

  reconcile(open: boolean, seekable = true): void {
    if (open) { this.opened = true; this.seekable = seekable; }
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
        if (before.playing && !want.playing) d.pause();
        d.seekFrame(pos.frame, false, pos.land ?? 0);
        if (want.playing && !before.playing) d.play();
        this.position = { ...pos, decoderGen: d.portFacts().gen, shownCount: before.shownCount };
      }
      const have = d.portFacts();
      const pending = this.position;
      if (have.shown === null || have.pendingSeek || have.stale
        || (have.shown !== pending.frame && have.shownCount <= pending.shownCount)) return;
      landed = true;
      this.appliedPos = pos.gen;
      this.position = null;
      this.ack({ operation: 'position', gen: pos.gen, frame: have.shown });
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

  dispose(): void {
    this.closed = true;
    this.request = null;
    this.configured = null;
    this.controls = null;
    this.position = null;
  }
}
