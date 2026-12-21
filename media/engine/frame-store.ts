import { frameBytes } from './frame-bytes';
import type {
  FrameLike,
  FrameStorePolicy,
  FrameStoreStats,
  FrameTier,
  InvalidateReason,
  SpillCopyFn,
  StoredFrame,
  TimerClock,
  TimerId,
  YuvBacking,
} from './types';

export const DEFAULT_FRAME_STORE_POLICY: FrameStorePolicy = {
  maxGpuFrames: 6,
  copyConcurrency: 3,
  budgetBytes: Infinity,
  trailWeight: 2,
};

/**
 * Whether a walk back has reached its picture: the one at `t`, whose proven predecessor is at `prevT`. The store knows
 * its pictures' own times only; what a seek target from elsewhere covers is the caller's rule.
 */
type BackReached = (t: number, prevT: number | undefined) => boolean;

export interface FrameStoreOptions {
  readonly clock: TimerClock;
  readonly copy: SpillCopyFn;
  readonly policy?: Partial<FrameStorePolicy>;
  /** A memory picture's planes no kept picture uses any more: the owner may hand them back to the decoder. */
  readonly onFree?: (yuv: YuvBacking) => void;
}

interface Entry<F extends StoredFrame> {
  readonly t: number;
  prevT: number | undefined;
  tier: FrameTier;
  /** The picture without its VideoFrame: handed out as copies. */
  frame: F;
  /** The store's own VideoFrame (gpu, copying): closed exactly once, by close(). */
  vf: FrameLike | null;
  buffer: ArrayBufferLike | null;
  bytes: number;
  /** Out of the store while its copy runs: closed when the copy settles. */
  dead: boolean;
}

/**
 * Decoded pictures kept for steps back (and frames passed), in time order. put() always takes ownership: every
 * VideoFrame it receives is closed exactly once, whether evicted, copied to memory, failed, invalidated or disposed.
 * Reads are copies: memory pictures share their planes, VideoFrames are clones the reader closes.
 */
export class FrameStore<F extends StoredFrame = StoredFrame> {
  private readonly entries: Entry<F>[] = [];
  private readonly copying = new Set<Entry<F>>();
  private readonly buffers = new Map<ArrayBufferLike, number>();
  private readonly clock: TimerClock;
  private readonly copyFrame: SpillCopyFn;
  private readonly onFree: ((yuv: YuvBacking) => void) | undefined;
  private policy: FrameStorePolicy;
  private playhead = 0;
  private dir = 1;
  private bytes = 0;
  private drainTimer: TimerId | null = null;
  private disposed = false;
  private evicted = 0;
  private copyFailures = 0;
  private invalidations = 0;

  constructor(o: FrameStoreOptions) {
    this.clock = o.clock;
    this.copyFrame = o.copy;
    this.onFree = o.onFree;
    this.policy = { ...DEFAULT_FRAME_STORE_POLICY, ...o.policy };
  }

  /** Takes ownership of `fr` (and its VideoFrame). False when it was not kept (and is closed). */
  put(fr: F): boolean {
    const vf = fr.vf ?? null;
    if (this.disposed || !Number.isFinite(fr.t) || (!vf && !fr.yuv)) {
      closeQuietly(vf);
      return false;
    }
    let at = this.search(fr.t);
    const old = this.entries[at];
    if (old && old.t === fr.t) {
      if (sizeOf(old.vf, old.frame) !== sizeOf(vf, fr)) {
        this.remove(old);
        at = this.search(fr.t);
      } else {
        if (old.prevT === undefined && fr.prevT !== undefined && fr.prevT < old.t) old.prevT = fr.prevT;
        if (vf || old.tier !== 'gpu') {
          closeQuietly(vf);
          return true;
        }
        this.closeHandle(old);
        this.setBacking(old, { ...fr, vf: null }, 'ram');
        this.enforce();
        return this.entries.includes(old);
      }
    }
    const e: Entry<F> = {
      t: fr.t,
      prevT: fr.prevT !== undefined && fr.prevT < fr.t ? fr.prevT : undefined,
      tier: vf ? 'gpu' : 'ram',
      frame: { ...fr, vf: null },
      vf,
      buffer: null,
      bytes: 0,
      dead: false,
    };
    this.entries.splice(at, 0, e);
    this.setBacking(e, e.frame, e.tier);
    this.enforce();
    const kept = this.entries.includes(e);
    if (kept && e.tier === 'gpu') this.scheduleDrain();
    return kept;
  }

  /** Moves the eviction focus; nothing is flushed. `dir` -1: stepping back. */
  setPlayhead(t: number, dir: number): void {
    if (!Number.isFinite(t)) return;
    this.playhead = t;
    this.dir = dir < 0 ? -1 : 1;
  }

  setBudget(bytes: number): void {
    this.policy = { ...this.policy, budgetBytes: Math.max(0, Number.isFinite(bytes) ? bytes : Infinity) };
    this.enforce();
  }

  has(t: number): boolean {
    return this.find(t) !== null;
  }

  /** The time of the first picture `reached` accepts on the linked steps back from predecessor `prevT`; null if the chain breaks first. */
  reachBack(prevT: number | undefined, reached: BackReached): number | null {
    return this.walk(prevT, (e) => reached(e.t, e.prevT))?.[0]?.t ?? null;
  }

  /** The proven predecessor of the picture kept at `t`. */
  prevOf(t: number): number | undefined {
    return this.find(t)?.prevT;
  }

  /** A copy of the picture at `t`, or null. */
  get(t: number): F | null {
    const e = this.find(t);
    return e ? (this.checkout([e])?.[0] ?? null) : null;
  }

  /** The `steps` linked pictures before a picture whose predecessor is `prevT`, oldest first; null unless all are kept. */
  back(prevT: number | undefined, steps: number): F[] | null {
    if (!(steps >= 1)) return null;
    const run = this.walk(prevT, (_e, n) => n >= steps);
    return run && run.length === steps ? this.checkout(run) : null;
  }

  /** The linked pictures back from predecessor `prevT` to the first one `reached` accepts, oldest first; null if the chain breaks. */
  backTo(prevT: number | undefined, reached: BackReached): F[] | null {
    const run = this.walk(prevT, (e) => reached(e.t, e.prevT));
    return run ? this.checkout(run) : null;
  }

  /** True while a kept memory picture uses `buf`: the renderer must not hand it back to the decoder. */
  ownsBuffer(buf: ArrayBufferLike | null | undefined): boolean {
    return !!buf && this.buffers.has(buf);
  }

  /** The bytes kept, less the memory pictures whose planes `counted` says another owner already counts. */
  bytesBeyond(counted: (buf: ArrayBufferLike) => boolean): number {
    let n = this.bytes;
    for (const e of this.entries) if (e.buffer && counted(e.buffer)) n -= e.bytes;
    return n;
  }

  /** The time span of kept pictures, or null. */
  span(): { from: number; to: number } | null {
    const first = this.entries[0];
    const last = this.entries[this.entries.length - 1];
    return first && last ? { from: first.t, to: last.t } : null;
  }

  stats(): FrameStoreStats {
    let gpu = 0;
    let copying = 0;
    for (const e of this.entries) {
      if (e.tier === 'gpu') gpu++;
      else if (e.tier === 'copying') copying++;
    }
    return {
      frames: this.entries.length,
      bytes: this.bytes,
      gpu,
      copying,
      ram: this.entries.length - gpu - copying,
      copiesInFlight: this.copying.size,
      handles: this.handles(),
      budgetBytes: this.policy.budgetBytes,
      evicted: this.evicted,
      copyFailures: this.copyFailures,
      invalidations: this.invalidations,
    };
  }

  /** Drops every picture (copies in flight close when they settle). */
  clear(): void {
    for (const e of this.entries.splice(0)) this.release(e);
    this.bytes = 0;
    this.cancelDrain();
  }

  invalidate(_reason: InvalidateReason): void {
    this.invalidations++;
    this.clear();
  }

  /** Closes every VideoFrame now; copies that settle later are discarded. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clear();
    for (const e of this.copying) this.closeHandle(e);
    this.copying.clear();
  }

  /** A picture's time is the decoder's own for it: another one a microsecond away is another picture. */
  private find(t: number): Entry<F> | null {
    const e = this.entries[this.search(t)];
    return e && e.t === t ? e : null;
  }

  /** The first index whose time is >= t. */
  private search(t: number): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.entries[mid]!.t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private walk(prevT: number | undefined, done: (e: Entry<F>, n: number) => boolean): Entry<F>[] | null {
    const run: Entry<F>[] = [];
    let t = prevT;
    while (t !== undefined) {
      const e = this.find(t);
      if (!e) return null;
      run.unshift(e);
      if (done(e, run.length)) return run;
      t = e.prevT;
    }
    return null;
  }

  private checkout(run: Entry<F>[]): F[] | null {
    const out: F[] = [];
    for (const e of run) {
      if (!e.vf) {
        out.push({ ...e.frame, prevT: e.prevT });
        continue;
      }
      try {
        out.push({ ...e.frame, prevT: e.prevT, vf: e.vf.clone() });
      } catch {
        for (const f of out) closeQuietly(f.vf ?? null);
        return null;
      }
    }
    return out;
  }

  private setBacking(e: Entry<F>, frame: F, tier: FrameTier): void {
    const old = e.buffer ? e.frame.yuv : null;
    this.untrackBuffer(e);
    this.bytes -= e.bytes;
    e.frame = frame;
    e.tier = tier;
    e.bytes = frameBytes(e.vf ? { ...frame, vf: e.vf } : frame);
    this.bytes += e.bytes;
    const buf = tier === 'ram' ? (frame.yuv?.data?.buffer ?? null) : null;
    e.buffer = buf;
    if (buf) this.buffers.set(buf, (this.buffers.get(buf) ?? 0) + 1);
    if (old) this.freed(old);
  }

  private untrackBuffer(e: Entry<F>): void {
    const buf = e.buffer;
    if (!buf) return;
    const n = (this.buffers.get(buf) ?? 1) - 1;
    if (n > 0) this.buffers.set(buf, n);
    else this.buffers.delete(buf);
    e.buffer = null;
  }

  private freed(yuv: YuvBacking | null | undefined): void {
    const buf = yuv?.data?.buffer;
    if (!this.onFree || !yuv || !buf || this.buffers.has(buf)) return;
    try {
      this.onFree(yuv);
    } catch {
      /* the owner's hand-back must not break eviction */
    }
  }

  private handles(): number {
    let n = 0;
    for (const e of this.entries) if (e.vf) n++;
    for (const e of this.copying) if (e.dead && e.vf) n++;
    return n;
  }

  private cost(e: Entry<F>): number {
    const d = e.t - this.playhead;
    return Math.abs(d) * (d * this.dir >= 0 ? 1 : this.policy.trailWeight);
  }

  private worst(pick: (e: Entry<F>) => boolean): Entry<F> | null {
    let worst: Entry<F> | null = null;
    let cost = -1;
    for (const e of this.entries) {
      if (!pick(e)) continue;
      const c = this.cost(e);
      if (c > cost) {
        worst = e;
        cost = c;
      }
    }
    return worst;
  }

  private enforce(): void {
    const { maxGpuFrames, budgetBytes } = this.policy;
    for (;;) {
      // Pictures evicted while copying keep their VideoFrame until copyTo settles: they count too.
      if (this.handles() <= maxGpuFrames) break;
      const e = this.worst((x) => x.tier === 'gpu');
      if (!e) break;
      this.evict(e);
    }
    while (this.entries.length && this.bytes > budgetBytes) {
      const e = this.worst(() => true);
      if (!e) break;
      this.evict(e);
    }
  }

  private evict(e: Entry<F>): void {
    this.evicted++;
    this.remove(e);
  }

  private remove(e: Entry<F>): void {
    const i = this.entries.indexOf(e);
    if (i >= 0) this.entries.splice(i, 1);
    this.release(e);
  }

  private release(e: Entry<F>): void {
    const yuv = e.buffer ? e.frame.yuv : null;
    this.untrackBuffer(e);
    this.bytes -= e.bytes;
    e.bytes = 0;
    if (e.tier === 'copying' && this.copying.has(e)) e.dead = true;
    else this.closeHandle(e);
    this.freed(yuv);
  }

  private closeHandle(e: Entry<F>): void {
    const vf = e.vf;
    e.vf = null;
    closeQuietly(vf);
  }

  private scheduleDrain(): void {
    if (this.drainTimer !== null || this.disposed) return;
    this.drainTimer = this.clock.setTimer(() => {
      this.drainTimer = null;
      this.drain();
    }, 0);
  }

  private cancelDrain(): void {
    if (this.drainTimer === null) return;
    this.clock.clearTimer(this.drainTimer);
    this.drainTimer = null;
  }

  private drain(): void {
    while (!this.disposed && this.copying.size < this.policy.copyConcurrency) {
      let next: Entry<F> | null = null;
      for (const e of this.entries) if (e.tier === 'gpu' && (!next || this.cost(e) < this.cost(next))) next = e;
      if (!next) return;
      this.startCopy(next);
    }
  }

  private startCopy(e: Entry<F>): void {
    const vf = e.vf;
    let job: Promise<YuvBacking> | null = null;
    try {
      job = vf ? this.copyFrame(vf) : null;
    } catch {
      job = null;
    }
    if (!job) {
      this.copyFailures++;
      this.remove(e);
      return;
    }
    e.tier = 'copying';
    this.copying.add(e);
    job.then(
      (yuv) => this.settle(e, yuv),
      () => this.settle(e, null),
    );
  }

  private settle(e: Entry<F>, yuv: YuvBacking | null): void {
    if (!this.copying.delete(e)) return;
    if (e.dead) {
      this.closeHandle(e);
    } else if (!yuv) {
      this.copyFailures++;
      e.tier = 'gpu';
      this.remove(e);
    } else {
      this.closeHandle(e);
      this.setBacking(e, { ...e.frame, vf: null, yuv }, 'ram');
      this.enforce();
    }
    if (this.entries.some((x) => x.tier === 'gpu')) this.scheduleDrain();
  }
}

function sizeOf(vf: FrameLike | null | undefined, fr: StoredFrame): string {
  if (vf) return `${vf.displayWidth || vf.codedWidth}x${vf.displayHeight || vf.codedHeight}`;
  const y = fr.yuv;
  return y && y.width !== undefined && y.height !== undefined ? `${y.width}x${y.height}` : '?';
}

function closeQuietly(vf: FrameLike | null): void {
  if (!vf) return;
  try {
    vf.close();
  } catch {
    /* already closed */
  }
}
