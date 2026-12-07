import { Lifetime } from '../session/lifetime';
import type { Cancel, ILifetime, LifetimeScheduler } from '../session/lifetime';
import type { TimerClock } from './types';

/**
 * One backend request (a seek the worker answers): it ends when the next request begins or the player is disposed,
 * and everything scheduled on it ends with it. A loop wrap bumps the presentation gen but keeps the request.
 */
export interface RequestEpoch {
  readonly id: number;
  /** The presentation gen the request began in: the gen the worker stamps on its replies. */
  readonly gen: number;
  readonly lifetime: ILifetime;
  /** Not ended, and no newer presentation since it began. */
  readonly current: boolean;
}

/** One decoder instance: retired when a newer one of its kind is made or the presentation moves on. */
export interface DecoderToken {
  readonly kind: string;
  readonly id: number;
  readonly gen: number;
}

export interface EpochTrackerOptions {
  /** The engine's clock (media/playback/clock.ts); else the global timers, looked up per call. */
  readonly clock?: TimerClock;
  readonly scheduler?: LifetimeScheduler;
}

/** One named timer: start() replaces a pending one; ends with its owner. */
export class TimerSlot {
  private cancel: Cancel | null = null;

  constructor(private readonly owner: ILifetime) {}

  get pending(): boolean {
    return this.cancel !== null && !this.owner.ended;
  }

  start(callback: () => void, ms: number): void {
    this.stop();
    const cancel = this.owner.timeout(() => {
      if (this.cancel === cancel) this.cancel = null;
      callback();
    }, ms);
    if (!this.owner.ended) this.cancel = cancel;
  }

  stop(): void {
    const { cancel } = this;
    this.cancel = null;
    cancel?.();
  }
}

class Request implements RequestEpoch {
  constructor(readonly id: number, readonly gen: number, readonly lifetime: Lifetime,
    private readonly tracker: EpochTracker) {}

  get current(): boolean {
    return !this.lifetime.ended && this.gen === this.tracker.presentation;
  }
}

const schedulerOf = (clock: TimerClock): LifetimeScheduler => ({
  setTimeout: (callback, ms) => clock.setTimer(callback, ms),
  clearTimeout: (handle) => clock.clearTimer(handle),
});

/**
 * The player's three identities (ADR 0011): the presentation gen (what is shown; DecoderPort and Compare followers
 * see it), the backend request epoch (what the worker is asked; late replies and timers of an older one drop), and
 * the decoder instance (an in-place WebCodecs recovery retires the old decoder's callbacks without a seek).
 */
export class EpochTracker {
  readonly root: Lifetime;
  private gen = 0;
  private requestSeq = 0;
  private active: Request;
  private readonly decoders = new Map<string, number>();
  private decoderSeq = 0;
  private readonly marks = new Map<string, number>();
  private readonly sequences = new Map<string, number>();
  private readonly slots = new Map<string, TimerSlot>();

  constructor(options: EpochTrackerOptions = {}) {
    this.root = new Lifetime(options.scheduler ?? (options.clock ? schedulerOf(options.clock) : undefined));
    this.active = new Request(0, this.gen, this.root.child(), this);
  }

  get presentation(): number {
    return this.gen;
  }

  /** Restores a gen (a player rebuilt from state); requests and decoders of another gen stop being current. */
  set presentation(gen: number) {
    this.gen = gen;
  }

  get disposed(): boolean {
    return this.root.ended;
  }

  /** A new picture sequence without a new backend request: the loop replay, for followers to resync on. */
  nextPresentation(): number {
    return ++this.gen;
  }

  isPresentation(gen: unknown): boolean {
    return gen === this.gen;
  }

  get request(): RequestEpoch {
    return this.active;
  }

  /** A new presentation and the request that asks the backend for it; the previous request ends. */
  beginRequest(): RequestEpoch {
    const previous = this.active;
    this.active = new Request(++this.requestSeq, this.nextPresentation(), this.root.child(), this);
    previous.lifetime.end();
    return this.active;
  }

  nextDecoder(kind: string): DecoderToken {
    const id = ++this.decoderSeq;
    this.decoders.set(kind, id);
    return { kind, id, gen: this.gen };
  }

  /** The newest decoder of its kind, in the presentation it was made in. */
  decoderLive(token: DecoderToken): boolean {
    return !this.root.ended && token.gen === this.gen && this.decoders.get(token.kind) === token.id;
  }

  /** Tags the current presentation; the tag lapses with the next one. */
  mark(name: string): void {
    this.marks.set(name, this.gen);
  }

  marked(name: string): boolean {
    return this.marks.get(name) === this.gen;
  }

  unmark(name: string): void {
    this.marks.delete(name);
  }

  /** The next id of a side channel's requests (fill, sharp): replies carry it, so an older one is told apart. */
  sequence(name: string): number {
    const id = (this.sequences.get(name) ?? 0) + 1;
    this.sequences.set(name, id);
    return id;
  }

  /** A named timer that lives until dispose. */
  timer(name: string): TimerSlot {
    let slot = this.slots.get(name);
    if (!slot) this.slots.set(name, slot = new TimerSlot(this.root));
    return slot;
  }

  /** A one-off timer that ends with the player. */
  timeout(callback: () => void, ms: number): Cancel {
    return this.root.timeout(callback, ms);
  }

  /** Ends every request, timer and guard; the presentation moves on so late decoder outputs and replies drop. */
  dispose(): void {
    if (this.root.ended) return;
    this.gen++;
    this.root.end();
  }
}
