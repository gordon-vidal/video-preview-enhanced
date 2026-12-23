import { resolveFrameBudget } from './frame-budget';
import type { FrameBudgetInput } from './frame-budget';
import { frameBytes } from './frame-bytes';
import { FrameStore } from './frame-store';
import { PlayingTail } from './playing-tail';
import type { FrameLike, InvalidateReason, SpillCopyFn, StoredFrame, TimerClock, YuvBacking } from './types';

/** VideoFrames shown while playing that wait for a pause, within the decoder's surfaces the player may hold. */
const TAIL_FRAMES = 3;
/** Copies of pictures further before a seek target than this are wasted work: they would be evicted first. */
const NEAR_TARGET_S = 3;

/** A picture of the player's queue. */
export interface HistoryPicture extends StoredFrame {
  /** Its copy to memory is in flight: the copy owns the VideoFrame's fate. */
  readonly spilling?: boolean;
}

export interface ShownPictures {
  readonly t: number | null;
  /** The picture on screen when it was drawn from memory. */
  readonly planes?: HistoryPicture | null;
  /** What the player holds of the picture on screen: its planes, or its own clone of the VideoFrame. */
  readonly held?: HistoryPicture | null;
}

/** So many pictures back, or back to the picture a time covers. */
export type StepBackWant = { readonly steps: number } | { readonly to: number };

export interface StepHistoryOptions {
  readonly clock: TimerClock;
  readonly copy: SpillCopyFn;
  /** The store let go of a memory picture; the player decides whether another holder still needs its planes. */
  readonly onFree: (yuv: YuvBacking) => void;
  /** The player's frame memory and state now; the stepping direction is the history's own. */
  readonly memory: () => Omit<FrameBudgetInput, 'dir'>;
  /** The pictures waiting to be shown, live: passTo() takes the passed ones out. */
  readonly queue: () => HistoryPicture[];
  readonly requeue: (picture: HistoryPicture) => void;
  readonly shown: () => ShownPictures;
  readonly seekTarget: () => number | null;
  /** This clip's VideoFrames can be copied to memory. */
  readonly canCopy: () => boolean;
  /** The decoder leaves pictures out: none of them has a proven predecessor. */
  readonly skipping: () => boolean;
  /** A copy now would not slow playback. */
  readonly decoderIdle: () => boolean;
  /** media/playback/pts-landing.ts coveredBack. */
  readonly covers: (target: number, t: number, prevT: number | undefined) => boolean;
}

/**
 * The decoded pictures behind the playhead and the steps back they serve. Owns the store, the tail of VideoFrames shown
 * while playing, and where the player last looked and which way; both collections are made on first use.
 */
export class StepHistory {
  private store: FrameStore<HistoryPicture> | null = null;
  private tail: PlayingTail<HistoryPicture> | null = null;
  private playhead: number | null = null;
  private dir = 1;
  private disposed = false;

  constructor(private readonly options: StepHistoryOptions) {}

  /** The kept pictures; null before the first one. */
  get frames(): FrameStore<HistoryPicture> | null {
    return this.store;
  }

  /** The VideoFrames held for steps back, copies in flight included. */
  get gpuFrames(): number {
    return (this.tail?.size ?? 0) + (this.store?.stats().handles ?? 0);
  }

  /** The memory pictures kept for steps back may use now. */
  get budgetBytes(): number {
    return resolveFrameBudget({ ...this.options.memory(), dir: this.dir }).behind;
  }

  /** The bytes kept, less the planes another holder counts already. */
  bytesBeyond(isBufferHeld: (buf: ArrayBufferLike) => boolean): number {
    return this.store?.bytesBeyond(isBufferHeld) ?? 0;
  }

  ownsBuffer(buf: ArrayBufferLike | null | undefined): boolean {
    return !!this.store?.ownsBuffer(buf);
  }

  /** The player's memory, visibility or playback changed. */
  sync(): void {
    if (!this.store) return;
    if (this.options.memory().hidden) this.tail?.clear();
    this.store.setBudget(this.budgetBytes);
  }

  lookAt(t: number, dir: number): void {
    this.playhead = t;
    this.dir = dir;
    this.store?.setPlayhead(t, dir);
    this.sync();
  }

  /** Takes a picture passed while paused, or decoded on the way to a seek target. Takes ownership. */
  keep(picture: HistoryPicture): void {
    const { memory, canCopy, seekTarget } = this.options;
    const { hidden, paused } = memory();
    const target = seekTarget();
    const wasted = !!picture.vf && (!canCopy() || (target !== null && target - picture.t > NEAR_TARGET_S));
    if (this.disposed || hidden || !paused || picture.spilling || wasted) picture.vf?.close();
    else this.openStore().put(picture);
  }

  /**
   * Takes a picture passed while playing. Planes in memory go to the store as they are; a VideoFrame waits in the tail
   * and is copied on pause, or now when that cannot slow playback. Takes ownership.
   */
  keepPlayed(picture: HistoryPicture): void {
    const { t, prevT, vf } = picture;
    const { memory, skipping, canCopy, decoderIdle } = this.options;
    if (this.disposed || memory().hidden || skipping() || picture.spilling || (vf && !canCopy())) {
      vf?.close();
      return;
    }
    const store = this.openStore();
    store.setPlayhead(t, 1);
    if (!vf) {
      store.put(picture);
      return;
    }
    const out = (this.tail ??= new PlayingTail(TAIL_FRAMES)).push(gpuPicture(t, prevT, vf));
    if (!out) return;
    const { copiesInFlight, gpu } = store.stats();
    if (decoderIdle() && !copiesInFlight && !gpu) store.put(out);
    else out.vf?.close();
  }

  /** Playback stopped: the tail's VideoFrames go to the store, which copies them to memory. */
  pause(): void {
    this.sync();
    for (const picture of this.tail?.drain() ?? []) this.openStore().put(picture);
  }

  /** A forward step or a seek within the queue: the pictures it passes, the one on screen included, are kept. */
  passTo(t: number): void {
    this.lookAt(t, 1);
    const queue = this.options.queue();
    const from = this.options.shown().t;
    if (from !== null && from < t && !this.queued(from) && !this.store?.has(from)) {
      const picture = this.shownAt(from);
      if (picture) this.keep(picture);
    }
    while (queue[1] && queue[1].t <= t) {
      const passed = queue.shift();
      if (passed) this.keep(passed);
    }
  }

  /** Queues the kept pictures a step back from the one at `base` needs. The time of the one due now; null when they are not all kept. */
  stepBack(want: StepBackWant, base: number): number | null {
    const { store } = this;
    if (!store) return null;
    // The picture on screen comes next again: without it, a step forward would skip it.
    const leaves = this.options.shown().t === base && !this.queued(base);
    const from = leaves ? this.restore(store, base) : null;
    if (leaves && !from) return null;
    const run = this.runBack(store, want, base);
    const first = run?.[0];
    if (!run || !first) {
      from?.vf?.close();
      return null;
    }
    // Queued before lookAt(): its eviction hands planes back to the decoder unless the queue holds them.
    for (const picture of from ? [...run, from] : run) this.options.requeue(picture);
    this.lookAt(first.t, -1);
    return first.t;
  }

  /** The `n` pictures kept just before `picture`, oldest first; null unless all of them are proven and kept. */
  before(picture: HistoryPicture, n: number): HistoryPicture[] | null {
    return this.store?.back(picture.prevT, n) ?? null;
  }

  /** The time of the kept picture a step back from the one at `base` to the time `to` would show; null when it needs a decode. */
  reachBack(base: number, to: number): number | null {
    return this.store?.reachBack(this.prevOf(base), (t, prevT) => this.options.covers(to, t, prevT)) ?? null;
  }

  clear(): void {
    this.tail?.clear();
    this.store?.clear();
  }

  invalidate(reason: InvalidateReason): void {
    this.tail?.clear();
    this.store?.invalidate(reason);
  }

  dispose(): void {
    this.disposed = true;
    this.tail?.dispose();
    this.store?.dispose();
  }

  private openStore(): FrameStore<HistoryPicture> {
    if (!this.store) {
      const { clock, copy, onFree } = this.options;
      this.store = new FrameStore({ clock, copy, onFree });
      if (this.playhead !== null) this.store.setPlayhead(this.playhead, this.dir);
      this.store.setBudget(this.budgetBytes);
    }
    return this.store;
  }

  private runBack(store: FrameStore<HistoryPicture>, want: StepBackWant, base: number): HistoryPicture[] | null {
    const prevT = this.prevOf(base);
    if ('steps' in want) return store.back(prevT, want.steps);
    const reached = (t: number, before: number | undefined) => this.options.covers(want.to, t, before);
    // A time from elsewhere names the nearest picture within its rounding slack: `base` itself is no step back.
    return reached(base, prevT) ? null : store.backTo(prevT, reached);
  }

  private restore(store: FrameStore<HistoryPicture>, t: number): HistoryPicture | null {
    const kept = store.get(t);
    if (kept) return kept;
    const picture = this.shownAt(t);
    // Else its buffer goes back to the decoder after the next upload.
    if (picture && !picture.vf) this.keep(picture);
    return picture;
  }

  /** The picture on screen, to be kept: planes are shared, a VideoFrame is cloned. */
  private shownAt(t: number): HistoryPicture | null {
    const { planes, held } = this.options.shown();
    if (planes?.t === t && planes.yuv) return planes;
    if (held?.t !== t || !held.vf) return null;
    try {
      return gpuPicture(t, held.prevT, held.vf.clone());
    } catch {
      return null;
    }
  }

  private queued(t: number): HistoryPicture | undefined {
    return this.options.queue().find((picture) => picture.t === t);
  }

  /** The proven predecessor of the picture at `t`, whoever holds it. */
  private prevOf(t: number): number | undefined {
    const { planes, held } = this.options.shown();
    const onScreen = [planes, held].find((picture) => picture?.t === t);
    return this.store?.prevOf(t) ?? this.queued(t)?.prevT ?? onScreen?.prevT;
  }
}

function gpuPicture(t: number, prevT: number | undefined, vf: FrameLike): HistoryPicture {
  return { t, prevT, vf, bytes: frameBytes({ t, vf }) };
}
