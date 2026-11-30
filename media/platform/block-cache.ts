import type { ByteSource } from './byte-source';
import { systemTimerClock, type TimerClock, type TimerHandle } from './timer';

/** A decoder worker's read id: pool workers use numbers, the thumbnail worker 'thumbs', side readers their own. */
export type ReaderId = number | string;

/** The answer a reader gets: the bytes from `pos` to the end of their block, empty when they cannot be read. */
export interface ReaderBlock {
  readonly type: 'block';
  readonly pos: number;
  readonly data: Uint8Array;
  readonly rid: ReaderId;
}

export interface BlockCacheOptions {
  /** Owned: disposed with the cache. */
  readonly source: ByteSource;
  /** Bytes of blocks to keep (membudget.js `blocks`); each reader still keeps its read-ahead floor. */
  readonly budget: number;
  /** 4 MiB blocks, four ahead: remote reads cost a round trip. */
  readonly largeBlocks: boolean;
  send(rid: ReaderId, message: ReaderBlock, transfer?: ArrayBuffer[]): void;
  log(message: string): void;
  readonly clock?: TimerClock;
}

interface InFlight {
  readonly at: number;
  readonly retry: boolean;
  readonly abort: AbortController;
}

const RETRY_TICK_MS = 5000;
const NO_REPLY_MS = 15000;
const ERROR_COOLDOWN_MS = 1000;

/** One player's file blocks, shared by all its readers. Each reader gets its own copy to transfer to its worker. */
export class BlockCache {
  private readonly source: ByteSource;
  private readonly budget: number;
  private readonly send: BlockCacheOptions['send'];
  private readonly log: BlockCacheOptions['log'];
  private readonly clock: TimerClock;
  private readonly blockSize: number;
  private readonly readAhead: number;
  private readonly floor: number;
  private readonly blocks = new Map<number, Uint8Array>();
  private readonly inflight = new Map<number, InFlight>();
  private readonly waiting = new Map<ReaderId, number>();
  private readonly readers = new Map<ReaderId, number>();
  private bytes = 0;
  private disposed = false;
  private retryAfter = 0;
  private timer: TimerHandle | null = null;

  constructor(o: BlockCacheOptions) {
    this.source = o.source;
    this.budget = o.budget;
    this.send = o.send;
    this.log = o.log;
    this.clock = o.clock ?? systemTimerClock;
    // Large Compare grids keep each tile on the smaller geometry (the engine passes largeBlocks false).
    this.blockSize = o.largeBlocks ? 4 << 20 : 1 << 20;
    this.readAhead = o.largeBlocks ? 4 : 1;
    this.floor = this.readAhead + 2;
  }

  read(pos: number, len: number, rid: ReaderId): void {
    if (this.disposed) return;
    if (!Number.isSafeInteger(pos) || pos < 0 || pos >= this.source.size || !Number.isSafeInteger(len) || len < 0) {
      this.fail(rid, pos);
      this.stopTimerIfIdle();
      return;
    }
    this.waiting.set(rid, pos);
    this.readers.set(rid, pos);
    const ahead = rid === 'thumbs' ? 0 : this.readAhead;
    for (let k = 0; k <= ahead; k++) this.requestBlock(this.align(pos) + k * this.blockSize);
    this.answerReads();
    this.armTimer();
  }

  /** The reader stopped reading here: its position no longer keeps blocks. */
  forgetPosition(rid: ReaderId): void { this.readers.delete(rid); }

  /** The worker is already stopping, so discard its wait without sending a reply. */
  dropReader(rid: ReaderId): void {
    this.forgetPosition(rid);
    this.waiting.delete(rid);
    this.stopTimerIfIdle();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [rid, pos] of this.waiting) this.fail(rid, pos);
    this.stopTimerIfIdle();
    for (const f of this.inflight.values()) f.abort.abort();
    this.inflight.clear();
    this.readers.clear();
    this.blocks.clear();
    this.bytes = 0;
    this.source.dispose();
  }

  private align(pos: number): number { return Math.floor(pos / this.blockSize) * this.blockSize; }

  private requestBlock(pos: number, retry = false): void {
    if (pos >= this.source.size || this.blocks.has(pos) || this.inflight.has(pos) || this.clock.now() < this.retryAfter) return;
    const entry: InFlight = { at: this.clock.now(), retry, abort: new AbortController() };
    this.inflight.set(pos, entry);
    this.source.read(pos, this.blockSize, entry.abort.signal).then(
      (data) => { if (this.inflight.get(pos) === entry) this.receive(pos, data); },
      (err: unknown) => {
        // Only our own cancel is quiet: a source that gives up by itself fails its readers now, not at the retry.
        if (this.inflight.get(pos) !== entry || entry.abort.signal.aborted) return;
        this.receive(pos, null, err instanceof Error ? err.message : String(err));
      },
    );
  }

  private receive(pos: number, data: Uint8Array | null, error?: string): void {
    if (this.disposed) return;
    this.inflight.delete(pos);
    if (error || !data?.byteLength) {
      // A decoder can ask again immediately after the empty reply. Hold that read
      // for the retry timer so a persistent disk error cannot spin the host.
      this.retryAfter = this.clock.now() + ERROR_COOLDOWN_MS;
      this.log(`block ${pos}: ${error || 'no data'}`);
      this.failBlock(pos);
      return;
    }
    this.bytes -= this.blocks.get(pos)?.byteLength ?? 0;
    this.blocks.set(pos, data);
    this.bytes += data.byteLength;
    this.evict(pos);
    this.answerReads();
  }

  /** Keep the blocks nearest to any reader. Insertion order breaks ties. */
  private evict(newest: number): void {
    const limit = Math.max(this.budget, this.readers.size * this.floor * this.blockSize);
    while (this.bytes > limit && this.blocks.size > this.floor) {
      let far = newest;
      let farDistance = -1;
      for (const offset of this.blocks.keys()) {
        let distance = Infinity;
        for (const reader of this.readers.values()) distance = Math.min(distance, Math.abs(offset - reader));
        if (distance > farDistance) { far = offset; farDistance = distance; }
      }
      this.bytes -= this.blocks.get(far)?.byteLength ?? 0;
      this.blocks.delete(far);
    }
  }

  private answerReads(): void {
    for (const [rid, pos] of this.waiting) {
      const bpos = this.align(pos);
      const block = this.blocks.get(bpos);
      if (!block) continue;
      this.waiting.delete(rid);
      // Transferring the cached buffer would detach it for all other readers.
      const data = block.slice(pos - bpos);
      this.send(rid, { type: 'block', pos, data, rid }, [data.buffer]);
      if (rid !== 'thumbs') for (let k = 1; k <= this.readAhead; k++) this.requestBlock(bpos + k * this.blockSize);
    }
    this.stopTimerIfIdle();
  }

  private fail(rid: ReaderId, pos: number): void {
    this.waiting.delete(rid);
    this.send(rid, { type: 'block', pos, data: new Uint8Array(0), rid });
  }

  private failBlock(bpos: number): void {
    for (const [rid, pos] of this.waiting) if (this.align(pos) === bpos) this.fail(rid, pos);
    this.stopTimerIfIdle();
  }

  private armTimer(): void {
    if (!this.waiting.size || this.timer !== null) return;
    const cooldown = this.retryAfter - this.clock.now();
    this.timer = this.clock.set(() => this.retryReads(), cooldown > 0 ? cooldown : RETRY_TICK_MS);
  }

  private stopTimerIfIdle(): void {
    if (this.waiting.size || this.timer === null) return;
    this.clock.clear(this.timer);
    this.timer = null;
  }

  /** A block with no answer is asked for once more, then its readers get an empty reply. */
  private retryReads(): void {
    this.timer = null;
    for (const bpos of new Set(Array.from(this.waiting.values(), (p) => this.align(p)))) {
      const pending = this.inflight.get(bpos);
      if (!pending) { this.requestBlock(bpos); continue; }
      if (this.clock.now() - pending.at < NO_REPLY_MS) continue;
      this.inflight.delete(bpos);
      pending.abort.abort();
      if (pending.retry) { this.log(`block ${bpos} not read`); this.failBlock(bpos); } else this.requestBlock(bpos, true);
    }
    this.armTimer();
  }
}
