// Budgets every encoded stream on this Extension Host shares: paused one-shot encodes, encode numbers, failed tone-mappers.

import { systemClock, type HostClock, type TimerHandle } from '../../platform/clock';

export const MAX_FILLS = 4;
export const MAX_SHARPS = 3;
/** An encoder that hangs before its first picture must not keep every other video's stills waiting. */
export const START_HOLD_MS = 5000;

/** A paused tile's one-shot encode waiting for a slot; the priority tile's goes first. */
export interface SlotJob {
  readonly priority: boolean;
  readonly run: () => void;
  cancelled: boolean;
}

/** At most `limit` one-shot encodes of one kind at once; the others wait their turn instead of being refused. */
export class JobSlots {
  private running = 0;
  private readonly queue: SlotJob[] = [];

  constructor(
    readonly limit: number,
    private readonly held: () => boolean = () => false,
  ) {}

  get active(): number {
    return this.running;
  }
  get waiting(): number {
    return this.queue.length;
  }

  add(job: SlotJob): void {
    this.queue.push(job);
    this.drain();
  }

  /** Drops a job that has not started. */
  drop(job: SlotJob): void {
    const i = this.queue.indexOf(job);
    if (i >= 0) this.queue.splice(i, 1);
  }

  /** A job that ran has ended. */
  release(): void {
    this.running = Math.max(0, this.running - 1);
    this.drain();
  }

  drain(): void {
    while (!this.held() && this.running < this.limit && this.queue.length) {
      const idx = this.queue.findIndex((q) => q.priority);
      const job = this.queue.splice(idx >= 0 ? idx : 0, 1)[0];
      if (!job || job.cancelled) continue;
      this.running++;
      job.run();
    }
  }
}

export class TranscodeHostState {
  // Same frame times from two encodes have different reference pictures (skipHeld, media/engine/packet-cache.ts).
  encodeSeq = 0;
  // libplacebo without a Vulkan device fails after ~1 s: later streams on this ffmpeg skip what failed.
  readonly badTonemaps = new WeakMap<object, Set<string>>();
  readonly fills: JobSlots;
  readonly sharps: JobSlots;
  /** Streams with no picture yet: paused one-shot encodes leave them the machine. */
  private readonly starting = new Map<object, TimerHandle>();

  constructor(
    maxFills: number = MAX_FILLS,
    maxSharps: number = MAX_SHARPS,
    private readonly clock: HostClock = systemClock,
  ) {
    const held = (): boolean => this.starting.size > 0;
    this.fills = new JobSlots(maxFills, held);
    this.sharps = new JobSlots(maxSharps, held);
  }

  starts(stream: object): void {
    this.clock.clear(this.starting.get(stream));
    this.starting.set(
      stream,
      this.clock.set(() => this.started(stream), START_HOLD_MS, true),
    );
  }

  /** It has a picture, or will not get one. */
  started(stream: object): void {
    this.clock.clear(this.starting.get(stream));
    if (!this.starting.delete(stream) || this.starting.size) return;
    this.sharps.drain();
    this.fills.drain();
  }

  nextEncode(): number {
    return ++this.encodeSeq;
  }

  /** The tone-mappers that failed on this ffmpeg installation (one set per located tools object). */
  badTonemapFor(tools: unknown): Set<string> {
    if (!tools || typeof tools !== 'object') return new Set();
    let bad = this.badTonemaps.get(tools);
    if (!bad) {
      bad = new Set();
      this.badTonemaps.set(tools, bad);
    }
    return bad;
  }
}

/** The one this Extension Host's streams share unless a test hands a stream its own. */
export const transcodeHostState = new TranscodeHostState();
