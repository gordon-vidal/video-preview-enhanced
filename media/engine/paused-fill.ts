import type { SideChannel, TimerSlot } from './epoch';
import type { IncomingPacket, PacketCache } from './packet-cache';

/** One fill asks for this much video. */
const SPAN_S = 2;
/** The page's packets should reach this far behind the paused picture. */
const REACH_S = 1.5;
const CHECK_MS = 250;
const RETRY_BUSY_MS = 2000;
const RETRY_FAILED_MS = 30_000;

/** The picture the player is paused on (absolute seconds), and the clip's first. */
export interface PausedPicture {
  readonly shownT: number;
  readonly startT: number;
}

export type FillCommand =
  | { readonly type: 'fill'; readonly id: number; readonly from: number; readonly to: number }
  | { readonly type: 'fillMore'; readonly id: number }
  | { readonly type: 'fillStop' };

export interface FillBatch {
  readonly id: number;
  readonly video: readonly IncomingPacket[];
  readonly done?: boolean;
  readonly error?: string;
}

export interface PausedFillOptions {
  readonly epochs: {
    timer(name: SideChannel): Pick<TimerSlot, 'pending' | 'start' | 'stop'>;
    sequence(name: SideChannel): number;
  };
  /** Asked on every use: the page can replace or drop its packet cache at any time. */
  readonly cache: () => Pick<PacketCache, 'add' | 'close' | 'find'> | null | undefined;
  readonly remote: () => boolean;
  readonly playing: () => boolean;
  /** null while there is nothing to fill behind: playing, hidden, seeking, or not decoded from packets. */
  readonly paused: () => PausedPicture | null;
  readonly fps: () => number;
  readonly post: (command: FillCommand) => void;
  readonly now: () => number;
  /** Seconds from the clip's first picture, for the log. */
  readonly rel: (t: number) => number;
  readonly log: (message: string) => void;
}

interface Fill {
  readonly id: number;
  readonly run: string;
  readonly from: number;
  readonly to: number;
  readonly startedMs: number;
  frames: number;
  lastT: number;
}

/** Asks a Live transcode's host for the packets just behind the paused picture, so steps back need no host seek. */
export class PausedFill {
  private fill: Fill | null = null;
  private retryAt = 0;

  constructor(private readonly options: PausedFillOptions) {}

  /** A check already due is not pushed back: a run of steps keeps the fill ahead of it. */
  schedule(): void {
    const check = this.options.epochs.timer('fill');
    if (!this.options.remote() || !this.options.cache() || check.pending) return;
    check.start(() => this.ask(), CHECK_MS);
  }

  onBatch(m: FillBatch): void {
    const { fill, options } = this;
    const cache = options.cache();
    if (!fill || m.id !== fill.id || !cache) return;
    for (const p of m.video) {
      cache.add(fill.run, p);
      if (typeof p.t === 'number' && Number.isFinite(p.t) && p.t > fill.lastT) fill.lastT = p.t;
    }
    fill.frames += m.video.length;
    if (!m.done) {
      if (!options.playing()) options.post({ type: 'fillMore', id: fill.id });
      return;
    }
    this.fill = null;
    // A fill that stopped short must not claim frames it never sent, or a step back into them shows another frame.
    if (m.error || fill.lastT < fill.to - 1.5 / options.fps()) {
      cache.close(fill.run, Number.NEGATIVE_INFINITY);
      this.retryAt = options.now() + (m.error === 'busy' ? RETRY_BUSY_MS : RETRY_FAILED_MS);
      options.log(
        fill.frames
          ? `fill behind the paused frame: ${fill.frames} frames to ${this.at(fill.lastT)} s only (${m.error || 'ended early'})`
          : `fill behind the paused frame: none (${m.error || 'no frames'})`,
      );
      return;
    }
    cache.close(fill.run, fill.to);
    options.log(
      `fill behind the paused frame: ${fill.frames} frames from ${this.at(fill.from)} s held in ${Math.round(options.now() - fill.startedMs)} ms`,
    );
    this.schedule();
  }

  /** Playing or hidden: no further check, and the host stops a fill in flight. */
  cancel(): void {
    this.options.epochs.timer('fill').stop();
    if (!this.fill) return;
    this.fill = null;
    this.options.post({ type: 'fillStop' });
  }

  /** A seek: the host ends the fill by itself, so none is sent a stop, and a check already due still runs. */
  reset(): void {
    this.fill = null;
  }

  private ask(): void {
    const { epochs, fps, log, now, post } = this.options;
    const cache = this.options.cache();
    const paused = this.options.paused();
    if (this.fill || !cache || !paused || now() < this.retryAt) return;
    const range = this.missing(cache, paused, 1 / fps());
    if (!range) return;
    const id = epochs.sequence('fill');
    this.fill = {
      id,
      run: `fill:${id}`,
      ...range,
      startedMs: now(),
      frames: 0,
      lastT: Number.NEGATIVE_INFINITY,
    };
    log(`fill behind the paused frame: ${this.at(range.from)}-${this.at(range.to)} s asked from the host`);
    post({ type: 'fill', id, ...range });
  }

  /** What to ask for: up to the start of the GOPs held without a gap before the paused picture. */
  private missing(
    cache: Pick<PacketCache, 'find'>,
    { shownT, startT }: PausedPicture,
    frameS: number,
  ): { readonly from: number; readonly to: number } | null {
    const need = shownT - REACH_S;
    if (need <= startT + frameS / 2 || cache.find(need)) return null;
    let to = shownT;
    for (let i = 0; i < 64; i++) {
      const held = cache.find(to - 0.5 * frameS);
      if (!held || !(held.keyT < to - frameS / 4)) break;
      to = held.keyT;
    }
    const from = Math.max(startT, to - SPAN_S);
    return to - from < frameS / 2 ? null : { from, to };
  }

  private at(t: number): string {
    return this.options.rel(t).toFixed(3);
  }
}
