import type * as http from 'node:http';
import { describeError, expectOk, fetchRange, linkSignal, MAX_PLAYLIST, open } from './http';
import type { NetOptions } from './http';
import { abortError, closedError, httpError, isAbort, redact, statusOf } from './url-check';

export const HEAD_BYTES = 64 * 1024;
export const MAX_WHOLE = 512 * 1024 * 1024;

export type UrlKind = 'hls' | 'dash' | 'html' | 'media';

/** What inspect() learns of a URL: a manifest's text, or a media file's size, range support and first bytes. */
export interface UrlInfo {
  readonly kind: UrlKind;
  readonly url: string;
  readonly contentType: string;
  readonly head: Buffer;
  readonly text?: string;
  readonly size?: number;
  readonly rangeOk?: boolean;
}

export interface MediaInfo {
  readonly url: string;
  readonly size?: number;
  readonly rangeOk?: boolean;
  readonly head?: Buffer;
}

/** The total size a Content-Range header names, NaN without one. */
export function totalOf(headers: http.IncomingHttpHeaders): number {
  const m = /\/(\d+)\s*$/.exec(String(headers['content-range'] || ''));
  return m ? Number(m[1]) : NaN;
}

export function kindOf(url: string, contentType: unknown, head?: Uint8Array | null): UrlKind {
  const ct = String(contentType || '').toLowerCase();
  const text = head
    ? Buffer.from(head.buffer, head.byteOffset, head.byteLength)
        .toString('latin1', 0, Math.min(head.length, 2048))
        .replace(/^﻿|^\xef\xbb\xbf/, '')
        .trimStart()
    : '';
  if (text.startsWith('#EXTM3U') || /mpegurl/.test(ct)) return 'hls';
  if (/dash\+xml/.test(ct) || (/^<(\?xml|MPD)/i.test(text) && /<MPD[\s>]/.test(text))) return 'dash';
  if (/^<(!doctype html|html|head|body)/i.test(text) || /^text\/html/.test(ct)) return 'html';
  let p = '';
  try {
    p = new URL(url).pathname.toLowerCase();
  } catch {
    /* no path to go by */
  }
  if (/\.m3u8?$/.test(p) && /^(#|$)/.test(text)) return 'hls';
  if (/\.mpd$/.test(p) && text.startsWith('<')) return 'dash';
  return 'media';
}

export function dashLive(text: string | undefined): boolean {
  return /<MPD[^>]*\btype\s*=\s*["']dynamic["']/i.test(String(text));
}

export async function inspect(url: string, opts: NetOptions = {}): Promise<UrlInfo> {
  const { res, url: final } = await open(url, { ...opts, headers: { Range: `bytes=0-${HEAD_BYTES - 1}` } });
  const st = expectOk(res, final);
  const ct = res.headers['content-type'] || '';
  const len = Number(res.headers['content-length']);
  const parts: Buffer[] = [];
  let n = 0;
  let wake: (() => void) | null = null;
  let ended = false;
  let failed: Error | null = null;
  const poke = (): void => {
    if (wake) wake();
  };
  res.on('data', (d: Buffer) => {
    parts.push(d);
    n += d.length;
    if (n > MAX_PLAYLIST) {
      failed = new Error(`${redact(final)}: more than ${MAX_PLAYLIST} bytes`);
      res.destroy();
    }
    poke();
  });
  res.on('end', () => {
    ended = true;
    poke();
  });
  res.on('error', (e) => {
    failed = failed || new Error(describeError(e, final));
    poke();
  });
  res.on('close', () => {
    if (!ended && !failed) failed = new Error(`${redact(final)}: the connection closed early`);
    poke();
  });
  const until = async (ok: () => boolean): Promise<void> => {
    while (!ok() && !ended && !failed)
      await new Promise<void>((r) => {
        wake = r;
      });
    wake = null;
    if (failed && opts.signal?.aborted) throw abortError(); // a cut-off read is a cancellation, not a network error
  };
  const failure = (): Error | null => failed;
  await until(() => n > 0);
  const early = failure();
  if (!n && early) throw early;
  const peekKind = kindOf(final, ct, Buffer.concat(parts, n));
  if (peekKind === 'hls' || peekKind === 'dash' || peekKind === 'html') {
    let body: Buffer;
    if (st === 206 && !(totalOf(res.headers) <= HEAD_BYTES)) {
      res.destroy();
      body = (await fetchRange(final, undefined, undefined, opts)).body;
    } else {
      await until(() => false);
      const late = failure();
      if (late) throw late;
      body = Buffer.concat(parts, n);
    }
    return {
      kind: peekKind,
      url: final,
      contentType: ct,
      text: body.toString('utf8'),
      head: body.subarray(0, HEAD_BYTES),
    };
  }
  if (st === 206) {
    await until(() => false);
    const late = failure();
    if (late) throw late;
    const head = Buffer.concat(parts, n);
    const size = totalOf(res.headers);
    return { kind: 'media', url: final, contentType: ct, size, rangeOk: Number.isFinite(size), head };
  }
  // 200: no range support. HttpFile downloads it again as a whole (small files) or refuses.
  res.destroy();
  return {
    kind: 'media',
    url: final,
    contentType: ct,
    size: Number.isFinite(len) && len >= 0 ? len : NaN,
    rangeOk: false,
    head: Buffer.alloc(0),
  };
}

interface Whole {
  readonly buf: Buffer;
  got: number;
  waits: (() => void)[];
  error: Error | null;
}

export class HttpFile {
  readonly url: string;
  readonly size: number;
  readonly rangeOk: boolean;
  readonly head: Buffer;
  closed = false;
  // Closing aborts every request this file has in flight (reads, the whole-file download).
  private readonly abort = new AbortController();
  private readonly opts: NetOptions;
  private whole: Whole | null = null;
  private wholeRes: http.IncomingMessage | null = null;
  private readonly unlink: (() => void) | null;

  constructor(info: MediaInfo, opts: NetOptions = {}) {
    this.url = info.url;
    this.opts = { ...opts, signal: this.abort.signal };
    this.size = info.size ?? NaN;
    this.rangeOk = !!info.rangeOk;
    this.head = info.head ?? Buffer.alloc(0);
    if (!info.rangeOk) {
      if (!(this.size > 0))
        throw new Error('The server sends no file size and no range support: this URL needs native ffmpeg');
      if (this.size > MAX_WHOLE)
        throw new Error(
          `The server does not support range requests (needed for files over ${MAX_WHOLE >> 20} MB): set up ffmpeg to play it`,
        );
    }
    this.unlink = linkSignal(opts.signal, this); // last: a constructor that throws leaves no hook behind
  }

  private startWhole(): Whole {
    if (this.whole) return this.whole;
    const w: Whole = { buf: Buffer.alloc(this.size), got: 0, waits: [], error: this.closed ? closedError() : null };
    this.whole = w;
    const wake = (): void => {
      const ws = w.waits;
      w.waits = [];
      for (const f of ws) f();
    };
    if (w.error) return w;
    open(this.url, this.opts)
      .then(({ res }) => {
        if (res.statusCode !== 200) {
          res.resume();
          throw httpError(res.statusCode || 0, this.url);
        }
        res.on('data', (d: Buffer) => {
          const n = Math.min(d.length, this.size - w.got);
          d.copy(w.buf, w.got, 0, n);
          w.got += n;
          wake();
        });
        res.on('end', () => {
          if (w.got < this.size) w.error = new Error('the download ended early');
          wake();
        });
        res.on('error', (e) => {
          w.error = w.error || new Error(describeError(e, this.url));
          wake();
        });
        res.on('close', () => {
          if (!w.error && w.got < this.size) w.error = new Error('the download ended early');
          wake();
        });
        this.wholeRes = res;
        if (this.closed) res.destroy();
      })
      .catch((e: unknown) => {
        w.error = w.error || (e instanceof Error ? e : new Error(String(e)));
        wake();
      });
    return w;
  }

  async read(pos: number, len: number): Promise<Buffer> {
    if (this.closed) throw closedError();
    if (pos >= this.size || len <= 0) return Buffer.alloc(0);
    const end = Math.min(this.size, pos + len);
    if (end <= this.head.length) return this.head.subarray(pos, end);
    if (!this.rangeOk) {
      const w = this.startWhole();
      while (w.got < end && !w.error) await new Promise<void>((r) => w.waits.push(r));
      if (w.got < end) throw w.error;
      return w.buf.subarray(pos, end);
    }
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (this.closed) throw closedError();
        const r = await fetchRange(this.url, pos, end - 1, this.opts);
        if (r.status !== 206) throw new Error('the server stopped answering range requests');
        return r.body;
      } catch (e) {
        last = e;
        const st = statusOf(e);
        if (this.closed || isAbort(e) || (st && st < 500)) break;
      }
    }
    throw this.closed ? closedError() : last;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.unlink) this.unlink();
    this.abort.abort();
    if (this.wholeRes) this.wholeRes.destroy();
    const w = this.whole;
    if (w) {
      // Readers waiting for bytes that will never come must settle now.
      if (!w.error && w.got < this.size) w.error = closedError();
      const ws = w.waits;
      w.waits = [];
      for (const f of ws) f();
    }
  }
}
