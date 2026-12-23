import { bestEffort } from '../best-effort';
import type { HostClock, TimerHandle } from '../platform/clock';
import { PipeMeter, type InFlight } from './pipe-meter';

/** `first`: the picture a seek or an open waits for. `extra`: a paused tile's still or fill. `later`: reading far ahead. */
export type PipeRank = 'first' | 'play' | 'extra' | 'later';

export interface PipeNeed {
  readonly rank: PipeRank;
  /** Seconds the page can still play: the emptiest tile goes first. */
  readonly aheadS: number;
}

/** What a stream asks before it posts media. */
export interface PipePort {
  /**
   * True: post now. False: `turn` is called once, when it is this sender's turn. `need` is asked again while it waits:
   * a tile that had enough when it asked runs low, and starts to play.
   */
  admit(sender: object, need: () => PipeNeed, turn: () => void): boolean;
  /** The sender has nothing to post any more. */
  leave(sender: object): void;
  /** The largest reply that does not hold another sender's up for long. */
  batchBytes(sender: object): number;
  /** What the link carries; null: not measured yet. */
  kbps(): number | null;
}

interface Waiting {
  readonly need: () => PipeNeed;
  readonly turn: () => void;
}

/** What waits in the link's queue delays every seek by as much: this much time of it at most, past the round trip. */
const QUEUE_MS = 200;
const BATCH_MS = 80;
const MIN_WINDOW = 24 * 1024;
const FIRST_WINDOW = 128 * 1024;
const MIN_BATCH = 16 * 1024;
const MAX_BATCH = 128 * 1024;
/** A sender that asked this recently still shares the link: a tile with a full buffer asks about once a second. */
const SHARES_MS = 3000;
/** A message to a page that went away is never confirmed. */
const OVERDUE_MS = 6000;
const RANKS: Readonly<Record<PipeRank, number>> = { first: 0, play: 1, extra: 2, later: 3 };

const before = (a: PipeNeed, b: PipeNeed): boolean =>
  RANKS[a.rank] - RANKS[b.rank] < 0 || (a.rank === b.rank && a.aheadS < b.aheadS);

/**
 * The one connection every panel's messages to the remote window share. It carries them in order, so what is already
 * on it delays all that follows: this keeps little on it, and gives the free place to whoever needs it most.
 */
export class RemotePipe implements PipePort {
  private readonly meter = new PipeMeter();
  private readonly waiting = new Map<object, Waiting>();
  /** When each sender last asked. */
  private readonly senders = new Map<object, number>();
  private readonly watchers = new Set<() => void>();
  private readonly panels = new Set<object>();
  private timer: TimerHandle | null = null;
  private pumping = false;
  private disposed = false;

  constructor(private readonly clock: HostClock) {}

  kbps(): number | null {
    return this.meter.kbps(this.clock.now());
  }

  batchBytes(sender: object): number {
    // One reply is on the way at a time, so with a small one a lone stream spends the round trips on an idle link.
    if (this.alone(sender)) return MAX_BATCH;
    const kbps = this.kbps();
    if (kbps === null) return MIN_BATCH;
    return Math.round(Math.max(MIN_BATCH, Math.min(MAX_BATCH, (kbps / 8) * BATCH_MS)));
  }

  /** A posted message; `delivered` settles when the other end has it. */
  posted(bytes: number, delivered: PromiseLike<unknown>): void {
    if (this.disposed) return;
    const message = this.meter.sent(bytes, this.clock.now());
    delivered.then(
      () => this.settle(message, true),
      () => this.settle(message, false),
    );
  }

  admit(sender: object, need: () => PipeNeed, turn: () => void): boolean {
    this.waiting.delete(sender);
    if (this.disposed) return true;
    this.senders.set(sender, this.clock.now());
    if (this.hasRoom()) {
      const own = need();
      if (![...this.waiting.values()].some((w) => before(w.need(), own))) return true;
    }
    this.waiting.set(sender, { need, turn });
    this.arm();
    return false;
  }

  leave(sender: object): void {
    this.waiting.delete(sender);
    this.senders.delete(sender);
  }

  /** A panel on screen takes an equal part of the link; a hidden one sends nothing. */
  show(panel: object, visible: boolean): void {
    if (visible) this.panels.add(panel);
    else this.panels.delete(panel);
  }

  panelKbps(): number | null {
    const kbps = this.kbps();
    return kbps === null ? null : kbps / Math.max(1, this.panels.size);
  }

  /** Told after each delivery. */
  watch(fn: () => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  dispose(): void {
    this.disposed = true;
    this.clock.clear(this.timer);
    this.timer = null;
    this.waiting.clear();
    this.senders.clear();
    this.watchers.clear();
    this.panels.clear();
  }

  private alone(sender: object): boolean {
    // One-shot jobs do not say that they are done, and each holds its pictures.
    for (const [other, at] of this.senders) if (at < this.clock.now() - SHARES_MS) this.senders.delete(other);
    return ![...this.senders.keys()].some((other) => other !== sender);
  }

  private hasRoom(): boolean {
    const kbps = this.kbps();
    const window = kbps === null ? FIRST_WINDOW : Math.max(MIN_WINDOW, (kbps / 8) * (this.meter.rttMs + QUEUE_MS));
    return this.meter.inFlight < window;
  }

  private settle(message: InFlight, arrived: boolean): void {
    if (this.disposed) return;
    if (arrived) this.meter.arrived(message, this.clock.now());
    else this.meter.lost(message);
    this.pump();
    for (const fn of [...this.watchers]) bestEffort(fn);
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.waiting.size && this.hasRoom()) {
        let next: { sender: object; turn: () => void; need: PipeNeed } | null = null;
        for (const [sender, { need, turn }] of this.waiting) {
          const now = need();
          if (!next || before(now, next.need)) next = { sender, turn, need: now };
        }
        if (!next) break;
        this.waiting.delete(next.sender);
        bestEffort(next.turn);
      }
    } finally {
      this.pumping = false;
    }
  }

  private arm(): void {
    if (this.timer !== null) return;
    this.timer = this.clock.set(() => {
      this.timer = null;
      for (const m of this.meter.overdue(this.clock.now() - OVERDUE_MS)) this.meter.lost(m);
      this.pump();
      if (this.waiting.size) this.arm();
    }, OVERDUE_MS);
  }
}
