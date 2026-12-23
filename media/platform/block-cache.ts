import type { ByteSource } from './byte-source';
import { skipAttachments } from './matroska-attachments';
import { systemTimerClock, type TimerClock, type TimerHandle } from './timer';

export type ReaderId = number | string;

/** Empty when the bytes cannot be read. */
export interface ReaderBlock {
  readonly type: 'block';
  readonly pos: number;
  readonly data: Uint8Array;
  readonly rid: ReaderId;
}

/**
 * Where the bytes come from. 'local': a file on this machine's disk. 'net': a URL the extension host fetches over a
 * local window (each block is a request, so blocks are large). 'remote': across a remote window's link (Remote-SSH),
 * where every block shares one pipe with all other page messages.
 */
export type BlockLink = 'local' | 'net' | 'remote';

export interface BlockCacheOptions {
  /** Owned: disposed with the cache. */
  readonly source: ByteSource;
  readonly budget: number;
  readonly link: BlockLink;
  /** Tiles reading over the same link (a Compare grid); 1 when absent. */
  readonly sharers?: () => number;
  send(rid: ReaderId, message: ReaderBlock, transfer?: ArrayBuffer[]): void;
  log(message: string): void;
  readonly clock?: TimerClock;
}

interface InFlight {
  readonly at: number;
  readonly retry: boolean;
  readonly abort: AbortController;
  readonly failures: number;
}

const RETRY_TICK_MS = 5000;
const NO_REPLY_MS = 15000;
const ERROR_COOLDOWN_MS = 1000;
const MAX_FAILURES = 5;
const PROBE_AFTER_MS = 30000;
// A block is one message: on a 2.5 Mb/s SSH link 4 MiB held every other message for 13 s, so remote blocks stay small.
const REMOTE_BLOCK = 256 << 10;
const REMOTE_AHEAD = 3;
const REMOTE_SHARED_AHEAD = 1;

interface Geometry {
  readonly blockSize: number;
  readonly readAhead: number;
}

const GEOMETRY: { readonly [K in BlockLink]: Geometry } = {
  local: { blockSize: 1 << 20, readAhead: 1 },
  net: { blockSize: 4 << 20, readAhead: 4 },
  remote: { blockSize: REMOTE_BLOCK, readAhead: REMOTE_AHEAD },
};

export class BlockCache {
  private readonly source: ByteSource;
  private readonly budget: number;
  private readonly send: BlockCacheOptions['send'];
  private readonly log: BlockCacheOptions['log'];
  private readonly clock: TimerClock;
  private readonly link: BlockLink;
  private readonly sharers: () => number;
  private readonly blockSize: number;
  private readonly floor: number;
  private readonly blocks = new Map<number, Uint8Array>();
  private readonly inflight = new Map<number, InFlight>();
  private readonly waiting = new Map<ReaderId, number>();
  private readonly readers = new Map<ReaderId, number>();
  private bytes = 0;
  private disposed = false;
  private retryAfter = 0;
  private failures = 0;
  private unreadable = false;
  private lastSeekProbe = -Infinity;
  private timer: TimerHandle | null = null;

  constructor(o: BlockCacheOptions) {
    this.source = o.source;
    this.budget = o.budget;
    this.send = o.send;
    this.log = o.log;
    this.clock = o.clock ?? systemTimerClock;
    this.link = o.link;
    this.sharers = o.sharers ?? (() => 1);
    this.blockSize = GEOMETRY[o.link].blockSize;
    this.floor = GEOMETRY[o.link].readAhead + 2;
  }

  /** Blocks asked for past the one being read; shared Compare grids bound in-flight reads per tile. */
  private get readAhead(): number {
    if ((this.link === 'remote' || this.link === 'net') && this.sharers() > 1) return REMOTE_SHARED_AHEAD;
    return GEOMETRY[this.link].readAhead;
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
    const ahead = rid === 'thumbs' || this.unreadable ? 0 : this.readAhead;
    for (let k = 0; k <= ahead; k++) this.requestBlock(this.align(pos) + k * this.blockSize);
    this.answerReads();
    this.armTimer();
  }

  forgetPosition(rid: ReaderId): void {
    this.readers.delete(rid);
  }

  resetUnreadable(): void {
    if (this.disposed || !this.unreadable) return;
    const now = this.clock.now();
    const earliest = this.lastSeekProbe + ERROR_COOLDOWN_MS;
    if (now < earliest) {
      this.retryAfter = Math.min(this.retryAfter, earliest);
      return;
    }
    this.lastSeekProbe = now;
    this.retryAfter = 0;
    if (this.timer !== null) {
      this.clock.clear(this.timer);
      this.timer = null;
    }
    if (this.waiting.size) this.retryReads();
  }

  dropReader(rid: ReaderId): void {
    this.forgetPosition(rid);
    this.waiting.delete(rid);
    if (this.unreadable) {
      const wanted = new Set(Array.from(this.waiting.values(), (p) => this.align(p)));
      for (const [bpos, pending] of this.inflight) {
        if (wanted.has(bpos)) continue;
        this.inflight.delete(bpos);
        pending.abort.abort();
      }
    }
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

  private align(pos: number): number {
    return Math.floor(pos / this.blockSize) * this.blockSize;
  }

  private requestBlock(pos: number, retry = false): void {
    if (pos >= this.source.size || this.blocks.has(pos) || this.inflight.has(pos) || this.clock.now() < this.retryAfter)
      return;
    if (this.unreadable && this.inflight.size) return;
    const entry: InFlight = { at: this.clock.now(), retry, abort: new AbortController(), failures: this.failures };
    this.inflight.set(pos, entry);
    this.source.read(pos, this.blockSize, entry.abort.signal).then(
      (data) => {
        if (this.inflight.get(pos) === entry) this.receive(pos, entry, data);
      },
      (err: unknown) => {
        // Only our own cancel is quiet: a source that gives up by itself fails its readers now, not at the retry.
        if (this.inflight.get(pos) !== entry || entry.abort.signal.aborted) return;
        this.receive(pos, entry, null, err instanceof Error ? err.message : String(err));
      },
    );
  }

  private receive(pos: number, entry: InFlight, data: Uint8Array | null, error?: string): void {
    if (this.disposed) return;
    this.inflight.delete(pos);
    if (error || !data?.byteLength) {
      const why = error || 'no data';
      this.log(`block ${pos}: ${why}`);
      const counted = entry.failures === this.failures;
      if (counted) this.failures++;
      if (this.failures >= MAX_FAILURES) {
        this.giveUp(why);
        return;
      }
      // Doubling cooldowns, then one probe per PROBE_AFTER_MS, so a dead disk cannot spin the host; a read-ahead burst counts once.
      if (counted) this.retryAfter = this.clock.now() + ERROR_COOLDOWN_MS * 2 ** (this.failures - 1);
      this.failBlock(pos);
      return;
    }
    this.failures = 0;
    this.retryAfter = 0;
    const recovered = this.unreadable;
    if (recovered) {
      this.unreadable = false;
      this.log(`file readable again at block ${pos}`);
    }
    const skipped = pos === 0 ? skipAttachments(data) : 0;
    if (skipped) this.log(`${(skipped / 1e6).toFixed(1)} MB of attachments (fonts, covers) skipped`);
    this.bytes -= this.blocks.get(pos)?.byteLength ?? 0;
    this.blocks.set(pos, data);
    this.bytes += data.byteLength;
    this.evict(pos);
    this.answerReads();
    if (recovered)
      for (const p of new Set(Array.from(this.waiting.values(), (w) => this.align(w)))) this.requestBlock(p);
  }

  /** Insertion order breaks ties. */
  private evict(newest: number): void {
    const limit = Math.max(this.budget, this.readers.size * this.floor * this.blockSize);
    while (this.bytes > limit && this.blocks.size > this.floor) {
      let far = newest;
      let farDistance = -1;
      for (const offset of this.blocks.keys()) {
        let distance = Infinity;
        for (const reader of this.readers.values()) distance = Math.min(distance, Math.abs(offset - reader));
        if (distance > farDistance) {
          far = offset;
          farDistance = distance;
        }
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
      if (rid !== 'thumbs' && !this.unreadable) {
        const ahead = this.readAhead;
        for (let k = 1; k <= ahead; k++) this.requestBlock(bpos + k * this.blockSize);
      }
    }
    this.stopTimerIfIdle();
  }

  private fail(rid: ReaderId, pos: number): void {
    this.waiting.delete(rid);
    this.send(rid, { type: 'block', pos, data: new Uint8Array(0), rid });
  }

  private giveUp(why: string): void {
    if (!this.unreadable) this.log(`file unreadable, gave up after ${MAX_FAILURES} failed reads in a row: ${why}`);
    this.unreadable = true;
    this.retryAfter = this.clock.now() + PROBE_AFTER_MS;
    for (const f of this.inflight.values()) f.abort.abort();
    this.inflight.clear();
    for (const [rid, pos] of this.waiting) this.fail(rid, pos);
    this.stopTimerIfIdle();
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

  private retryReads(): void {
    this.timer = null;
    const now = this.clock.now();
    const wanted = new Set(Array.from(this.waiting.values(), (p) => this.align(p)));
    for (const [bpos, pending] of this.inflight) {
      if (wanted.has(bpos) || now - pending.at < NO_REPLY_MS) continue;
      this.inflight.delete(bpos);
      pending.abort.abort();
    }
    for (const bpos of wanted) {
      const pending = this.inflight.get(bpos);
      if (!pending) {
        this.requestBlock(bpos);
        continue;
      }
      if (now - pending.at < NO_REPLY_MS) continue;
      this.inflight.delete(bpos);
      pending.abort.abort();
      if (pending.retry) {
        this.log(`block ${bpos} not read`);
        this.failBlock(bpos);
      } else this.requestBlock(bpos, true);
    }
    this.armTimer();
  }
}
