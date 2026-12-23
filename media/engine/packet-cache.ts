// The H.264 packets and sound a remote Live transcode page keeps, so paused seeks, steps back and the next play start
// replay them instead of asking the host again.
import { spsSize } from './sps-size';

/** A run of packets in decode order: one host read (a seek generation) or one fill. */
export type RunKey = string | number;

/**
 * `monotonic`: the producer never reorders (the transcode is encoded with -bf 0), so the packets received so far of
 * an open GOP are its frames so far. `unknown`: Direct Stream copies the source, B-frames and all; until the GOP is
 * sealed, a frame before the last one received may still be missing.
 */
export type PacketOrder = 'monotonic' | 'unknown';

export interface LivePacket {
  readonly t: number;
  readonly key: boolean;
  readonly idr?: boolean | undefined;
  readonly data: Uint8Array;
  /** Decoder input only: never a picture to land on. */
  readonly discard?: boolean | undefined;
  /** Two encodes have different reference pictures, so one encode's packets never continue another's. */
  readonly enc?: number | undefined;
}

export interface IncomingPacket {
  readonly t: number | null | undefined;
  readonly key: boolean;
  readonly idr?: boolean | undefined;
  readonly data?: Uint8Array | null | undefined;
  readonly discard?: boolean | undefined;
  readonly enc?: number | undefined;
}

/**
 * One GOP copy's replay: `prefix` decodes to the picture at `frameT`, `continuation` follows it. Split by input
 * index, so each packet is in exactly one of them, and both come from the same copy (one encode).
 */
export interface ReplayPlan {
  readonly keyT: number;
  readonly frameT: number;
  readonly enc: number | undefined;
  readonly prefix: readonly LivePacket[];
  readonly continuation: readonly LivePacket[];
}

export interface OpusSound {
  readonly kind: 'opus';
  readonly t: number;
  readonly sampleRate: number;
  readonly head?: Uint8Array | null | undefined;
  readonly packets: readonly Uint8Array[];
  readonly skip: number;
  readonly samples: number;
}

export interface PcmSound {
  readonly kind: 's16';
  readonly t: number;
  readonly sampleRate: number;
  readonly data: Uint8Array;
}

export type Sound = OpusSound | PcmSound;

export interface SoundRun {
  readonly items: readonly Sound[];
  readonly end: number;
}

export interface PacketCacheStats {
  readonly gops: number;
  readonly sound: number;
  readonly bytes: number;
  readonly cap: number;
  readonly hits: number;
  readonly misses: number;
}

export interface PacketCacheOptions {
  readonly cap?: number | undefined;
  readonly order?: PacketOrder | undefined;
}

const soundSamples = (it: Sound): number => (it.kind === 'opus' ? it.samples : Math.floor(it.data.byteLength / 4));

export function trimSound(it: Sound, from: number): Sound | null {
  const k = Math.max(0, Math.round((from - it.t) * it.sampleRate));
  const n = soundSamples(it);
  if (k >= n) return null;
  if (!k) return it;
  const t = it.t + k / it.sampleRate;
  if (it.kind === 'opus') return { ...it, t, skip: it.skip + k, samples: it.samples - k };
  return { ...it, t, data: it.data.subarray(k * 4) };
}

/**
 * What makes the pictures of two encodes differ to the eye: their size. A paused picture's fill can come from the CPU
 * encoder and the read from the GPU one, whose parameter sets never match; those that state no size count by their bytes.
 */
function paramSets(d: Uint8Array): string {
  let out = '';
  const at = (i: number): number => d[i] ?? -1;
  for (let i = 0; i + 3 < d.length; i++) {
    if (at(i) !== 0 || at(i + 1) !== 0 || at(i + 2) !== 1) continue;
    const type = at(i + 3) & 31;
    if (type !== 7 && type !== 8) {
      if (type === 5 || type === 1) break;
      continue;
    }
    let j = i + 3;
    while (j + 2 < d.length && !(at(j) === 0 && at(j + 1) === 0 && (at(j + 2) === 1 || at(j + 2) === 0))) j++;
    if (j + 2 >= d.length) j = d.length;
    const size = type === 7 ? spsSize(d.subarray(i + 3, j)) : null;
    if (size) return size;
    for (let k = i + 3; k < j; k++) out += String.fromCharCode(at(k));
    out += '|';
    i = j - 1;
  }
  return out;
}

class Gop {
  lastT: number;
  endT: number | undefined;
  readonly packets: LivePacket[] = [];
  bytes = 0;
  /** No more packets come: the next IDR of its run arrived, or its read closed complete. */
  sealed = false;

  constructor(
    readonly keyT: number,
    public used: number,
    readonly params: string,
    public older: Gop[],
    readonly enc: number | undefined,
    readonly order: PacketOrder,
  ) {
    this.lastT = keyT;
  }

  /** Every frame up to the last packet received is in: the producer does not reorder, or the GOP is whole. */
  get covered(): boolean {
    return this.order === 'monotonic' || this.sealed;
  }
}

interface SoundChunk {
  readonly t: number;
  readonly end: number;
  readonly item: Sound;
  readonly bytes: number;
  used: number;
}

const MAX_RUNS = 4;
const SAME_T = 1e-6;
const SAME_KEY_S = 1e-4;

export class PacketCache {
  readonly cap: number;
  private order: PacketOrder;
  private gops: Gop[] = [];
  /** Reads interleave (read-ahead and a paused fill), so each run keeps its own GOP. */
  private readonly runs = new Map<RunKey, Gop | null>();
  /** In time order. */
  private sound: SoundChunk[] = [];
  private bytes = 0;
  private clock = 0;
  private hits = 0;
  private misses = 0;

  constructor(o: PacketCacheOptions = {}) {
    this.cap = o.cap !== undefined && o.cap > 0 ? o.cap : 64e6;
    this.order = o.order ?? 'unknown';
  }

  /** Applies to GOPs that start from now on: a GOP keeps the order its producer promised. */
  setOrder(order: PacketOrder): void {
    this.order = order;
  }

  /** Packets arrive in decode order. */
  add(run: RunKey, p: IncomingPacket): void {
    if (!this.runs.has(run)) {
      this.runs.set(run, null);
      if (this.runs.size > MAX_RUNS) {
        const first = this.runs.entries().next();
        if (!first.done) {
          const [oldest, r] = first.value;
          if (r) this.endRun(r);
          this.runs.delete(oldest);
        }
      }
    }
    let cur = this.runs.get(run) ?? null;
    const t = p.t;
    const data = p.data;
    if (typeof t !== 'number' || !Number.isFinite(t) || !data) {
      this.stopRun(run, cur);
      return;
    }
    if (p.key && p.idr !== false) {
      // Another encode's IDR says nothing about whether this GOP's frames all came: it is cut short, not sealed.
      if (cur) {
        if (p.enc === cur.enc) {
          cur.endT = t;
          this.seal(cur);
        } else this.endRun(cur);
      }
      const params = paramSets(data);
      const older: Gop[] = [];
      for (const g of this.gops.slice()) {
        if (params && g.params && g.params !== params) this.drop(g);
        // Keep the older copy until the new read reaches as far: the next seek often cuts that read off part way.
        // An unsealed Direct Stream copy no longer appended to can never serve: it goes, rather than chain on.
        else if (Math.abs(g.keyT - t) < SAME_KEY_S) {
          if (g.covered || this.appending(g)) older.push(g);
          else this.drop(g);
        }
      }
      cur = new Gop(t, ++this.clock, params, older, p.enc, this.order);
      this.gops.push(cur);
      this.runs.set(run, cur);
    }
    if (!cur) return;
    // B-frames: decode order differs from frame order, so "the packets up to t" are not the frames up to t.
    if (!p.key && !(t > cur.lastT - SAME_T) && cur.packets.length) {
      this.drop(cur);
      return;
    }
    if (p.enc !== cur.enc) {
      this.stopRun(run, cur);
      return;
    }
    cur.packets.push({ t, key: p.key, idr: p.idr, data, discard: p.discard, enc: p.enc });
    if (t > cur.lastT) cur.lastT = t;
    this.retireOlder(cur);
    cur.bytes += data.byteLength;
    this.bytes += data.byteLength;
    this.evict();
  }

  /** The run ended. A finite `endT` says it was whole: its last GOP lasts until `endT` and is sealed. */
  close(run: RunKey, endT: number): void {
    const cur = this.runs.get(run);
    if (!cur) return;
    this.runs.set(run, null);
    if (!Number.isFinite(endT)) {
      this.endRun(cur);
      return;
    }
    if (endT > cur.lastT) cur.endT = endT;
    this.seal(cur);
  }

  /**
   * The replay that lands on the last picture at or before `target`, or null: the host is asked. The GOP copy with
   * the closest keyframe that covers `target` wins (of two copies of one GOP, the newer).
   *
   * `decided`: told each picture's time in order until it says the landing needs no later one. The continuation then
   * goes on into the GOPs that follow, up to that picture; when the packets held end before it, the host is asked.
   */
  find(target: number, eps = SAME_KEY_S, decided?: (t: number) => boolean): ReplayPlan | null {
    let best: { g: Gop; land: number } | null = null;
    for (const g of this.gops) {
      if (!g.covered || g.keyT > target + eps) continue;
      if (g.lastT < target - eps && !(g.endT !== undefined && g.endT > target + eps)) continue;
      if (best && !(g.keyT >= best.g.keyT - SAME_T)) continue;
      const land = this.landing(g, target + eps);
      if (land >= 0) best = { g, land };
    }
    const frame = best ? best.g.packets[best.land] : undefined;
    const following = best && decided ? this.following(best.g, decided) : [];
    if (!best || !frame || !following) {
      this.misses++;
      return null;
    }
    const { g, land } = best;
    g.used = ++this.clock;
    this.hits++;
    return {
      keyT: g.keyT,
      frameT: frame.t,
      enc: g.enc,
      prefix: g.packets.slice(0, land + 1),
      continuation: g.packets.slice(land + 1).concat(following),
    };
  }

  addSound(it: Sound): void {
    if (!Number.isFinite(it.t) || !(it.sampleRate > 0)) return;
    const n = soundSamples(it);
    if (!(n > 0)) return;
    const end = it.t + n / it.sampleRate;
    const eps = 0.5 / it.sampleRate;
    for (const c of this.sound.slice()) if (c.t >= it.t - eps && c.end <= end + eps) this.dropSound(c);
    const size =
      it.kind === 'opus'
        ? it.packets.reduce((x, p) => x + p.byteLength, it.head ? it.head.byteLength : 0)
        : it.data.byteLength;
    const c: SoundChunk = { t: it.t, end, item: it, bytes: size, used: ++this.clock };
    let i = this.sound.length;
    while (i > 0 && (this.sound[i - 1]?.t ?? -Infinity) > c.t) i--;
    this.sound.splice(i, 0, c);
    this.bytes += size;
    this.evict();
  }

  /** The sound held from `t` without a gap (up to `until`), the first piece cut to start exactly at `t`. */
  soundFrom(t: number, until = Infinity, eps = 0.002): SoundRun | null {
    const items: Sound[] = [];
    let x = t;
    while (x < until - 1e-6) {
      let best: SoundChunk | null = null;
      for (const c of this.sound) if (c.t <= x + eps && c.end > x + 1e-6 && (!best || c.end > best.end)) best = c;
      if (!best) break;
      const it = trimSound(best.item, x);
      if (!it) break;
      best.used = ++this.clock;
      items.push(it);
      x = best.end;
    }
    return items.length ? { items, end: x } : null;
  }

  clear(): void {
    this.gops = [];
    this.sound = [];
    this.runs.clear();
    this.bytes = 0;
  }

  stats(): PacketCacheStats {
    return {
      gops: this.gops.length,
      sound: this.sound.length,
      bytes: this.bytes,
      cap: this.cap,
      hits: this.hits,
      misses: this.misses,
    };
  }

  /** The GOPs held as [keyT, lastT, packets] (the debug state). */
  spans(): [number, number, number][] {
    return this.gops
      .map((g): [number, number, number] => [g.keyT, g.lastT, g.packets.length])
      .sort((a, b) => a[0] - b[0]);
  }

  /** The sound held, as joined spans (the debug state). */
  soundSpans(): [number, number][] {
    const out: [number, number][] = [];
    for (const c of this.sound) {
      const prev = out[out.length - 1];
      if (prev && c.t <= prev[1] + 0.002) prev[1] = Math.max(prev[1], c.end);
      else out.push([c.t, c.end]);
    }
    return out;
  }

  /** The input index of the last picture at or before `limit`; -1 when there is none (discarded packets only). */
  private landing(g: Gop, limit: number): number {
    let land = -1;
    let landT = -Infinity;
    g.packets.forEach((p, i) => {
      if (!p.discard && p.t <= limit && p.t >= landT) {
        land = i;
        landT = p.t;
      }
    });
    return land;
  }

  /** The packets after `g` up to the picture `decided` stops at (none when it is in `g`); null: not held that far. */
  private following(g: Gop, decided: (t: number) => boolean): LivePacket[] | null {
    const ends = (p: LivePacket): boolean => !p.discard && decided(p.t);
    if (g.packets.some(ends)) return [];
    const packets: LivePacket[] = [];
    for (let next = this.gopAfter(g); next; next = this.gopAfter(next)) {
      next.used = ++this.clock;
      const end = next.packets.findIndex(ends);
      if (end >= 0) return packets.concat(next.packets.slice(0, end + 1));
      packets.push(...next.packets);
    }
    return null;
  }

  /** The GOP that starts where `g` is known to end; of several copies, the one that reaches furthest. */
  private gopAfter({ keyT, endT }: Gop): Gop | null {
    if (endT === undefined) return null;
    let best: Gop | null = null;
    for (const g of this.gops) {
      if (!g.covered || !(g.keyT > keyT) || Math.abs(g.keyT - endT) >= SAME_KEY_S) continue;
      if (!best || g.lastT >= best.lastT) best = g;
    }
    return best;
  }

  private stopRun(run: RunKey, cur: Gop | null): void {
    if (cur) this.endRun(cur);
    this.runs.set(run, null);
  }

  /** Cut short: no more packets, no time claimed after the last one, and not sealed. */
  private endRun(g: Gop): void {
    for (const [k, r] of this.runs) if (r === g) this.runs.set(k, null);
  }

  private seal(g: Gop): void {
    g.sealed = true;
    this.retireOlder(g);
  }

  private retireOlder(g: Gop): void {
    if (!g.older.length || !g.covered) return;
    for (const x of g.older) if (g.lastT >= x.lastT - SAME_T) this.drop(x);
    g.older = g.older.filter((x) => this.gops.includes(x));
  }

  private appending(g: Gop): boolean {
    for (const r of this.runs.values()) if (r === g) return true;
    return false;
  }

  private drop(g: Gop): void {
    const i = this.gops.indexOf(g);
    if (i < 0) return;
    this.gops.splice(i, 1);
    this.bytes -= g.bytes;
    g.older = [];
    for (const x of this.gops) if (x.older.includes(g)) x.older = x.older.filter((y) => y !== g);
    for (const [k, r] of this.runs) if (r === g) this.runs.set(k, null);
  }

  private dropSound(c: SoundChunk): void {
    const i = this.sound.indexOf(c);
    if (i < 0) return;
    this.sound.splice(i, 1);
    this.bytes -= c.bytes;
  }

  private evict(): void {
    while (this.bytes > this.cap && this.gops.length + this.sound.length > 1) {
      let old: Gop | null = null;
      for (const g of this.gops) if (!this.appending(g) && (!old || g.used < old.used)) old = g;
      let oldSound: SoundChunk | null = null;
      for (const c of this.sound) if (!oldSound || c.used < oldSound.used) oldSound = c;
      if (oldSound && (!old || oldSound.used < old.used)) {
        this.dropSound(oldSound);
        continue;
      }
      if (!old) break;
      this.drop(old);
    }
  }
}
