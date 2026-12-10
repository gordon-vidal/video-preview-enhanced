import * as crypto from 'node:crypto';
import { fetchRange, linkSignal, open, readBody, expectOk } from './http';
import type { NetOptions } from './http';
import { hlsOpen } from './hls-plan';
import type { HlsPlan, PlaylistSource } from './hls-plan';
import { totalOf } from './inspect';
import type { HlsKey, HlsVariant } from './m3u8';
import { closedError, httpError, isAbort, NeedsFfmpeg, Protected, redact, statusOf } from './url-check';

export const SIZE_CONCURRENCY = 8;

/** One byte run of the joined stream: an init map or a segment, sized up front so reads can seek. */
interface Part {
  readonly url: string;
  readonly start: number;
  len: number | null;
  readonly key: HlsKey | null;
  readonly seq: number;
  iv: Buffer | null;
  plain: number;
  offset: number;
}

/** Runs `fn` on every item, `n` at a time; after one failure nobody starts another (a cancelled load stops at once). */
export async function pool<T>(
  items: readonly T[],
  n: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let i = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (!failed && i < items.length) {
      const k = i++;
      try {
        await fn(items[k] as T, k);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  });
  await Promise.all(workers);
}

export async function sizeOf(url: string, opts: NetOptions = {}): Promise<number> {
  try {
    const { res } = await open(url, { ...opts, method: 'HEAD' });
    res.resume();
    const st = res.statusCode || 0;
    const n = Number(res.headers['content-length']);
    if (st === 200 && n >= 0 && Number.isFinite(n)) return n;
    if (st >= 400 && st !== 405 && st !== 501) throw httpError(st, url);
  } catch (e) {
    if (statusOf(e) || isAbort(e)) throw e;
  }
  const r = await fetchRange(url, 0, 0, opts);
  const total = r.status === 206 ? totalOf(r.headers) : r.body.length;
  if (!Number.isFinite(total)) throw new Error(`${redact(url)}: unknown size`);
  return total;
}

export async function tailOf(url: string, n: number, opts: NetOptions = {}): Promise<{ size: number; tail: Buffer }> {
  const { res, url: final } = await open(url, { ...opts, headers: { Range: `bytes=-${n}` } });
  const st = expectOk(res, final);
  const body = await readBody(res, st === 206 ? n : 512 * 1024 * 1024, final, opts.signal);
  const size = st === 206 ? totalOf(res.headers) : body.length;
  if (!Number.isFinite(size)) throw new Error(`${redact(final)}: unknown size`);
  return { size, tail: body.subarray(Math.max(0, body.length - n)) };
}

/** The key's explicit IV, else the media sequence number as a 128-bit big-endian IV (RFC 8216 5.2). */
export function ivOf(key: Pick<HlsKey, 'iv'>, seq: number): Buffer {
  const iv = Buffer.alloc(16);
  if (key.iv) {
    const hex = String(key.iv).replace(/^0x/i, '');
    if (!/^[0-9a-f]{1,32}$/i.test(hex)) throw new Error('the HLS key has a malformed IV');
    Buffer.from(hex.padStart(32, '0'), 'hex').copy(iv);
    return iv;
  }
  const n = BigInt(seq >= 0 ? seq : 0);
  iv.writeBigUInt64BE(n >> 64n, 0);
  iv.writeBigUInt64BE(n & 0xffffffffffffffffn, 8);
  return iv;
}

/** AES-128-CBC without padding removal. */
export function cbc(key: Buffer, iv: Buffer, data: Buffer): Buffer {
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  d.setAutoPadding(false);
  return Buffer.concat([d.update(data), d.final()]);
}

const isPlan = (x: HlsPlan | PlaylistSource): x is HlsPlan => 'playlist' in x && !!x.playlist;

// AES-128 keys are never logged nor sent to the page: it sees only decrypted bytes.
export class HlsFile {
  closed = false;
  size = 0;
  duration = 0;
  segments = 0;
  fmp4 = false;
  encrypted = false;
  playlistUrl = '';
  variant: HlsVariant | null = null;
  private plan: HlsPlan | null;
  private readonly info: PlaylistSource | null;
  private readonly abort = new AbortController();
  private readonly opts: NetOptions;
  private parts: Part[] = [];
  private readonly keys = new Map<string, Promise<Buffer>>(); // key URI -> key bytes (never logged)
  private readonly unlink: (() => void) | null;

  constructor(source: HlsPlan | PlaylistSource, opts: NetOptions = {}) {
    this.plan = isPlan(source) ? source : null;
    this.info = isPlan(source) ? null : source;
    this.opts = { ...opts, signal: this.abort.signal };
    this.unlink = linkSignal(opts.signal, this);
  }

  async open(onProgress?: (done: number, all: number) => void): Promise<this> {
    const plan =
      this.plan || (await hlsOpen(this.info ?? { url: '' }, this.opts, { maxHeight: this.opts.maxHeight || 1080 }));
    this.plan = plan;
    const pl = plan.playlist;
    this.playlistUrl = plan.playlistUrl;
    this.variant = plan.variant;
    if (plan.drm) throw new Protected(plan.drm);
    if (pl.live) throw new NeedsFfmpeg('A live HLS stream');
    const first = pl.segments[0];
    if (!first) throw new Error('the HLS playlist lists no segments');
    this.duration = pl.segments.reduce((n, s) => n + s.duration, 0);
    this.fmp4 = !!pl.map;
    this.encrypted = pl.encrypted;
    const part = (
      url: string,
      range: { start: number; len: number } | null,
      key: HlsKey | null,
      seq: number,
    ): Part => ({
      url,
      start: range ? range.start : 0,
      len: range ? range.len : null,
      key: key || null,
      seq,
      iv: null,
      plain: 0,
      offset: 0,
    });
    const parts: Part[] = [];
    if (pl.map) parts.push(part(pl.map.url, pl.map.range, pl.map.key, first.seq));
    for (const s of pl.segments) parts.push(part(s.url, s.range, s.key, s.seq));
    for (const p of parts)
      if (p.key) {
        this.prefetchKey(p.key);
        p.iv = p.key.iv ? ivOf(p.key, 0) : ivOf(p.key, p.seq);
      }
    const unknown = parts.filter((p) => p.len === null || p.key);
    let done = 0;
    await pool(unknown, SIZE_CONCURRENCY, async (p) => {
      if (p.key) await this.plainSize(p);
      else p.len = await sizeOf(p.url, this.opts);
      done++;
      if (onProgress && (done % 10 === 0 || done === unknown.length)) onProgress(done, unknown.length);
    });
    let off = 0;
    for (const p of parts) {
      p.offset = off;
      off += p.key ? p.plain : (p.len ?? 0);
    }
    this.parts = parts;
    this.size = off;
    this.segments = pl.segments.length;
    return this;
  }

  private prefetchKey(k: HlsKey): void {
    if (!this.keys.has(k.uri)) this.key(k).catch(() => {});
  }

  private key(k: HlsKey): Promise<Buffer> {
    let p = this.keys.get(k.uri);
    if (!p) {
      p = (async () => {
        if (!/^https?:\/\//i.test(k.uri)) throw new Error('the HLS key is not an http(s) URL: refused');
        const r = await fetchRange(k.uri, undefined, undefined, { ...this.opts, maxBody: 64 });
        if (r.body.length !== 16) throw new Error(`the HLS key is ${r.body.length} bytes, not 16`);
        return Buffer.from(r.body);
      })();
      p.catch(() => {});
      this.keys.set(k.uri, p);
    }
    return p;
  }

  private async plainSize(p: Part): Promise<void> {
    let tail: Buffer;
    if (p.len !== null) {
      const n = Math.min(32, p.len);
      const r = await fetchRange(p.url, p.start + p.len - n, p.start + p.len - 1, this.opts);
      tail = r.status === 200 ? r.body.subarray(p.start + p.len - n, p.start + p.len) : r.body;
    } else {
      const r = await tailOf(p.url, 32, this.opts);
      p.len = r.size;
      tail = r.tail;
    }
    if (!p.len || p.len % 16 || tail.length < 16 || !p.key)
      throw new Error(`${redact(p.url)}: not an AES-128 encrypted segment (${p.len} bytes)`);
    const key = await this.key(p.key);
    const iv = p.len > 16 ? tail.subarray(tail.length - 32, tail.length - 16) : (p.iv ?? ivOf(p.key, p.seq));
    const last = cbc(key, iv, tail.subarray(tail.length - 16));
    const pad = last[15] ?? 0;
    if (pad < 1 || pad > 16) throw new Error(`${redact(p.url)}: could not be decrypted (wrong key?)`);
    p.plain = p.len - pad;
  }

  private partAt(pos: number): number {
    let lo = 0;
    let hi = this.parts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.parts[mid]?.offset ?? Infinity) <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  async read(pos: number, len: number): Promise<Buffer> {
    if (this.closed) throw closedError();
    if (pos >= this.size || len <= 0) return Buffer.alloc(0);
    const end = Math.min(this.size, pos + len);
    const pieces: Promise<Buffer>[] = [];
    for (let i = this.partAt(pos); i < this.parts.length; i++) {
      const p = this.parts[i];
      if (!p || p.offset >= end) break;
      const size = p.key ? p.plain : (p.len ?? 0);
      const a = Math.max(pos, p.offset) - p.offset;
      const b = Math.min(end, p.offset + size) - p.offset; // exclusive
      if (b > a) pieces.push(p.key ? this.readCipher(p, p.key, a, b) : this.readPart(p, a, b));
    }
    return Buffer.concat(await Promise.all(pieces));
  }

  private async readPart(p: Part, a: number, b: number): Promise<Buffer> {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetchRange(p.url, p.start + a, p.start + b - 1, this.opts);
        // A server without ranges sends the whole segment: cut out the piece.
        if (r.status === 200) return r.body.subarray(p.start + a, p.start + b);
        return r.body;
      } catch (e) {
        last = e;
        const st = statusOf(e);
        if (this.closed || isAbort(e) || (st && st < 500)) break;
      }
    }
    throw this.closed ? closedError() : last;
  }

  private async readCipher(p: Part, k: HlsKey, a: number, b: number): Promise<Buffer> {
    const ba = Math.floor(a / 16) * 16;
    const bb = Math.min(p.len ?? 0, Math.ceil(b / 16) * 16);
    const from = ba >= 16 ? ba - 16 : 0;
    const [raw, key] = await Promise.all([this.readPart(p, from, bb), this.key(k)]);
    const iv = ba >= 16 ? raw.subarray(0, 16) : (p.iv ?? ivOf(k, p.seq));
    const plain = cbc(key, iv, ba >= 16 ? raw.subarray(16) : raw);
    return plain.subarray(a - ba, b - ba);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.unlink) this.unlink();
    this.keys.clear();
    this.abort.abort();
  }
}
