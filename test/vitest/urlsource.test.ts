import * as crypto from 'node:crypto';
import { getEventListeners } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type * as net from 'node:net';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cbc, ivOf, pool } from '../../src/ts/sources/url/hls-file';
import { MEASURE_MIN } from '../../src/ts/sources/url/rate-memory';
import { vttSeconds, vttStamp } from '../../src/ts/sources/url/hls-vtt';
import { closedError, httpError } from '../../src/ts/sources/url/url-check';
import type { UrlSource } from '../../src/ts/unified-sources';
import * as us from '../../src/ts/urlsource';
import type { HttpClient, RecentStore } from '../../src/ts/urlsource';

const SEED = 0x7e1;
const prop = <T extends unknown[]>(property: fc.IProperty<T>, numRuns = 100): void =>
  fc.assert(property, { seed: SEED, numRuns });

// The port members unified-sources reads directly; its infos and plans are narrower handles its fakes build by hand.
const port: Pick<UrlSource, 'redact' | 'inspect' | 'dashLive' | 'streamStart' | 'Protected' | 'NeedsFfmpeg'> = us;

interface Route {
  readonly body?: Buffer;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Answer byte ranges with 206 (default true). */
  readonly ranges?: boolean;
  /** Send this many bytes, then hold the connection open. */
  readonly stall?: number;
  readonly noHead?: boolean;
}

const routes = new Map<string, Route>();
const hits: string[] = [];
const sockets = new Set<net.Socket>();
let base = '';
let server: http.Server;

const rangeOf = (header: string, size: number): [number, number] | null => {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m) return null;
  if (m[1] === '') return [Math.max(0, size - Number(m[2])), size - 1];
  return [Number(m[1]), m[2] === '' ? size - 1 : Math.min(size - 1, Number(m[2]))];
};

const answer = (req: http.IncomingMessage, res: http.ServerResponse): void => {
  const path = (req.url ?? '').replace(/\?.*$/, '');
  hits.push(`${req.method} ${path}`);
  const route = routes.get(path);
  if (!route) {
    res.writeHead(404);
    res.end();
    return;
  }
  if (route.status) {
    res.writeHead(route.status, route.headers);
    res.end();
    return;
  }
  const body = route.body ?? Buffer.alloc(0);
  if (req.method === 'HEAD') {
    if (route.noHead) {
      res.writeHead(405);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Length': body.length, ...route.headers });
    res.end();
    return;
  }
  const r = route.ranges !== false && req.headers.range ? rangeOf(req.headers.range, body.length) : null;
  const part = r ? body.subarray(r[0], r[1] + 1) : body;
  res.writeHead(r ? 206 : 200, {
    'Content-Length': part.length,
    ...(r ? { 'Content-Range': `bytes ${r[0]}-${r[1]}/${body.length}` } : {}),
    ...route.headers,
  });
  if (route.stall !== undefined) {
    res.write(part.subarray(0, route.stall));
    return;
  }
  res.end(part);
};

beforeAll(async () => {
  server = http.createServer(answer);
  server.on('connection', (s: net.Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise((resolve) => server.close(resolve));
});

const bytes = (n: number, seed = 1): Buffer => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff));
const serve = (path: string, route: Route): string => {
  routes.set(path, route);
  return `${base}${path}`;
};
const text = (s: string): Buffer => Buffer.from(s, 'utf8');
const aborted = (p: Promise<unknown>): Promise<void> => expect(p).rejects.toMatchObject({ name: 'AbortError' });

describe('compatibility facade', () => {
  it('exposes the legacy surface and satisfies the unified-sources port', () => {
    for (const name of [
      'checkUrl',
      'redact',
      'displayName',
      'recentUrls',
      'rememberUrl',
      'open',
      'fetchRange',
      'inspect',
      'isAbort',
      'onAbort',
      'kindOf',
      'describeError',
      'parseM3u8',
      'pickVariant',
      'chooseVariant',
      'hlsOpen',
      'hlsLive',
      'dashLive',
      'hlsSubtitles',
      'joinVtt',
      'streamStart',
      'noteRate',
      'rateFor',
    ])
      expect(typeof (us as Record<string, unknown>)[name], name).toBe('function');
    expect([us.RECENT_KEY, us.MAX_RECENT, us.HEAD_BYTES, us.MAX_WHOLE]).toEqual([
      'videoPreviewEnhanced.recentUrls',
      10,
      65536,
      512 * 1024 * 1024,
    ]);
    expect(port.inspect).toBe(us.inspect);
  });
});

describe('error classes and messages', () => {
  it('NeedsFfmpeg and Protected carry why and a flag', () => {
    const n = new us.NeedsFfmpeg('A live HLS stream');
    expect(n).toMatchObject({
      message: 'A live HLS stream needs native ffmpeg',
      why: 'A live HLS stream',
      needsFfmpeg: true,
    });
    const p = new us.Protected('Widevine');
    expect(p).toMatchObject({
      message: 'This stream is protected (Widevine)',
      why: 'This stream is protected (Widevine)',
      protected: true,
    });
    expect(p).toBeInstanceOf(Error);
  });

  it('httpError redacts the URL and names the status', () => {
    expect(httpError(403, 'https://h.test/v.mp4?token=abc')).toMatchObject({
      status: 403,
      message: 'https://h.test/v.mp4?…: access denied: the link may have expired or need a login (HTTP 403)',
    });
    expect(httpError(503, 'https://h.test/a').message).toMatch(/server error \(HTTP 503\)/);
    expect(httpError(418, 'https://h.test/a').message).toMatch(/unexpected answer/);
    expect(closedError()).toMatchObject({ code: 'CLOSED' });
  });

  it('describeError turns socket codes into sentences', () => {
    const e = (code: string, message = 'x'): Error => Object.assign(new Error(message), { code });
    expect(us.describeError(e('ENOTFOUND'), 'https://h.test/a')).toBe(
      "Can't find the server h.test (no DNS entry or no network)",
    );
    expect(us.describeError(e('ECONNREFUSED'), 'https://h.test/a')).toBe('h.test refused the connection');
    expect(us.describeError(e('TIMEOUT'), 'https://h.test/a')).toBe('h.test did not answer within 20 s');
    expect(us.describeError(e('DEPTH_ZERO_SELF_SIGNED_CERT'), 'https://h.test/a')).toMatch(
      /TLS certificate of h.test is not trusted/,
    );
    expect(us.describeError('plain', 'bad')).toBe('plain');
  });

  it('isAbort knows AbortError by name or code', () => {
    expect(us.isAbort(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe(true);
    expect(us.isAbort({ code: 'ABORT_ERR' })).toBe(true);
    expect(us.isAbort(new Error('x'))).toBe(false);
    expect(us.isAbort(null)).toBe(false);
  });
});

describe('recent URLs', () => {
  const store = (initial: unknown): RecentStore & { value: unknown } => ({
    value: initial,
    get() {
      return this.value;
    },
    update(_key: string, value: unknown) {
      this.value = value;
      return Promise.resolve();
    },
  });

  it('keeps the newest ten valid URLs, the latest first and without duplicates', async () => {
    const s = store(['https://a.test/1', 'ftp://bad', 42, 'https://a.test/2']);
    expect(us.recentUrls(s)).toEqual(['https://a.test/1', 'https://a.test/2']);
    await us.rememberUrl(s, 'https://a.test/2');
    expect(s.value).toEqual(['https://a.test/2', 'https://a.test/1']);
    for (let i = 0; i < 12; i++) await us.rememberUrl(s, `https://b.test/${i}`);
    expect(us.recentUrls(s)).toHaveLength(10);
    expect(us.recentUrls(s)[0]).toBe('https://b.test/11');
    expect(us.recentUrls(undefined)).toEqual([]);
    await expect(us.rememberUrl(null, 'https://a.test')).resolves.toBeUndefined();
  });
});

describe('HTTP: open, redirects and range fetches', () => {
  it('follows relative redirects and reports the final URL', async () => {
    const file = serve('/redir/file', { body: text('hello') });
    serve('/redir/b', { status: 302, headers: { Location: 'file' } });
    serve('/redir/a', { status: 301, headers: { Location: '/redir/b' } });
    const r = await us.fetchRange(`${base}/redir/a`);
    expect(r).toMatchObject({ status: 200, url: file });
    expect(r.body.toString()).toBe('hello');
  });

  it('stops after five redirects', async () => {
    for (let i = 0; i < 7; i++) serve(`/hop/${i}`, { status: 307, headers: { Location: `/hop/${i + 1}` } });
    const before = hits.length;
    await expect(us.fetchRange(`${base}/hop/0`)).rejects.toThrow(/too many redirects/);
    expect(hits.slice(before)).toHaveLength(6);
  });

  it('refuses a redirect from https to http and to other schemes', async () => {
    serve('/to-file', { status: 302, headers: { Location: 'file:///etc/passwd' } });
    await expect(us.fetchRange(`${base}/to-file`)).rejects.toThrow(/redirected to a file: URL: refused/);
    serve('/secure', { status: 302, headers: { Location: `${base}/redir/file` } });
    const seen: string[] = [];
    // An https URL served by the plain test server through the client seam.
    const client: HttpClient = {
      request: (url, options) => {
        seen.push(String(url));
        return http.request(String(url).replace(/^https:/, 'http:'), { ...options, agent: false });
      },
    };
    await expect(
      us.fetchRange(`${base.replace('http:', 'https:')}/secure`, undefined, undefined, { client }),
    ).rejects.toThrow(/from https to http: refused/);
    expect(seen).toEqual([`${base.replace('http:', 'https:')}/secure`]);
  });

  it('reads an inclusive byte range and an open-ended one', async () => {
    const body = bytes(1000);
    const url = serve('/range.bin', { body });
    const r = await us.fetchRange(url, 100, 199);
    expect(r.status).toBe(206);
    expect(r.body.equals(body.subarray(100, 200))).toBe(true);
    expect(r.headers['content-range']).toBe('bytes 100-199/1000');
    expect((await us.fetchRange(url, 990)).body.equals(body.subarray(990))).toBe(true);
  });

  it('caps a body at maxBody and fails on HTTP errors', async () => {
    const url = serve('/big.bin', { body: bytes(5000), ranges: false });
    await expect(us.fetchRange(url, undefined, undefined, { maxBody: 4096 })).rejects.toThrow(/more than 4096 bytes/);
    await expect(us.fetchRange(`${base}/missing?sig=secret`)).rejects.toMatchObject({
      status: 404,
      message: expect.not.stringContaining('secret'),
    });
  });

  it('times out a server that never answers', async () => {
    serve('/silent', { body: bytes(10), stall: 0 });
    await expect(us.fetchRange(`${base}/silent`, undefined, undefined, { timeoutMs: 150 })).rejects.toThrow(
      /did not answer/,
    );
  });

  it('aborts mid-body with an AbortError and leaves no listener on the signal', async () => {
    serve('/trickle', { body: bytes(4096), stall: 16, ranges: false });
    const ctl = new AbortController();
    const p = us.fetchRange(`${base}/trickle`, undefined, undefined, { signal: ctl.signal });
    setTimeout(() => ctl.abort(), 100);
    await aborted(p);
    expect(getEventListeners(ctl.signal, 'abort')).toHaveLength(0);
    await aborted(us.fetchRange(`${base}/trickle`, undefined, undefined, { signal: ctl.signal }));
  });

  it('sends a plain-http request through a proxy as an absolute URL with Proxy-Authorization', async () => {
    const seen: Array<{ url?: string; auth?: string; host?: string }> = [];
    const proxy = http.createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers['proxy-authorization'], host: req.headers.host });
      res.end('via proxy');
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    try {
      const at = `http://us%40r:p%3Ass@127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const r = await us.fetchRange('http://video.invalid/a.mp4', undefined, undefined, { proxyFor: () => at });
      expect(r.body.toString()).toBe('via proxy');
      expect(seen).toEqual([
        {
          url: 'http://video.invalid/a.mp4',
          auth: `Basic ${Buffer.from('us@r:p:ss').toString('base64')}`,
          host: 'video.invalid',
        },
      ]);
    } finally {
      await new Promise((resolve) => proxy.close(resolve));
    }
  });
});

describe('onAbort', () => {
  it('runs every hook once, isolates throws and unhooks the shared listener when the last hook goes', () => {
    const ctl = new AbortController();
    const ran: string[] = [];
    const offA = us.onAbort(ctl.signal, () => {
      ran.push('a');
      throw new Error('boom');
    });
    const offB = us.onAbort(ctl.signal, () => ran.push('b'));
    const offC = us.onAbort(ctl.signal, () => ran.push('c'));
    offC();
    ctl.abort();
    expect(ran).toEqual(['a', 'b']);
    offA();
    offB();
    const late: string[] = [];
    us.onAbort(ctl.signal, () => late.push('now'));
    expect(late).toEqual(['now']);
    expect(us.onAbort(undefined, () => late.push('never'))).toBeTypeOf('function');
  });
});

describe('inspect and HttpFile', () => {
  it('sniffs media with range support, its size and first bytes', async () => {
    const body = bytes(200_000);
    const info = await us.inspect(serve('/clip.mp4', { body, headers: { 'Content-Type': 'video/mp4' } }));
    expect(info).toMatchObject({ kind: 'media', size: 200_000, rangeOk: true, contentType: 'video/mp4' });
    expect(info.head.equals(body.subarray(0, us.HEAD_BYTES))).toBe(true);
  });

  it('reads an HLS playlist whole and refuses HTTP errors', async () => {
    const info = await us.inspect(
      serve('/pl/index.m3u8', {
        body: text('#EXTM3U\n#EXTINF:1,\na.ts\n'),
        headers: { 'Content-Type': 'application/vnd.apple.mpegurl' },
      }),
    );
    expect(info).toMatchObject({ kind: 'hls', text: '#EXTM3U\n#EXTINF:1,\na.ts\n' });
    await expect(us.inspect(`${base}/nope.mp4`)).rejects.toMatchObject({ status: 404 });
  });

  it('kindOf tells playlists, DASH and HTML from media; dashLive spots dynamic manifests', () => {
    expect(us.kindOf('https://h/a', '', text('﻿#EXTM3U'))).toBe('hls');
    expect(us.kindOf('https://h/a.mpd', '', text('<?xml version="1.0"?><MPD type="static">'))).toBe('dash');
    expect(us.kindOf('https://h/a', 'text/html; charset=utf-8', null)).toBe('html');
    expect(us.kindOf('https://h/a.m3u8', '', text(''))).toBe('hls');
    expect(us.kindOf('https://h/a.mp4', 'video/mp4', bytes(64))).toBe('media');
    expect(us.dashLive('<MPD type="dynamic">')).toBe(true);
    expect(us.dashLive(undefined)).toBe(false);
  });

  it('serves reads inside the head from memory and the rest by range', async () => {
    const body = bytes(100_000, 7);
    const url = serve('/file.bin', { body });
    const f = new us.HttpFile(await us.inspect(url));
    const before = hits.length;
    expect((await f.read(10, 100)).equals(body.subarray(10, 110))).toBe(true);
    expect(hits.length).toBe(before);
    expect((await f.read(99_990, 100)).equals(body.subarray(99_990))).toBe(true);
    expect(await f.read(200_000, 10)).toHaveLength(0);
    f.close();
    await expect(f.read(0, 1)).rejects.toMatchObject({ code: 'CLOSED' });
  });

  it('downloads a small file whole without range support, and refuses one without a size', async () => {
    const body = bytes(3000, 3);
    const info = await us.inspect(serve('/norange.bin', { body, ranges: false }));
    expect(info).toMatchObject({ rangeOk: false, size: 3000 });
    const f = new us.HttpFile(info);
    expect((await f.read(2000, 500)).equals(body.subarray(2000, 2500))).toBe(true);
    f.close();
    expect(() => new us.HttpFile({ url: info.url, rangeOk: false })).toThrow(/needs native ffmpeg/);
  });

  it('closes when the parent signal aborts and settles a pending whole-file read', async () => {
    serve('/stuck.bin', { body: bytes(4096), ranges: false, stall: 8 });
    const ctl = new AbortController();
    const f = new us.HttpFile({ url: `${base}/stuck.bin`, size: 4096, rangeOk: false }, { signal: ctl.signal });
    const p = f.read(0, 4096);
    setTimeout(() => ctl.abort(), 50);
    await expect(p).rejects.toMatchObject({ code: 'CLOSED' });
    expect(f.closed).toBe(true);
  });
});

const KEY = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const encrypt = (plain: Buffer, iv: Buffer): Buffer => {
  const c = crypto.createCipheriv('aes-128-cbc', KEY, iv);
  return Buffer.concat([c.update(plain), c.final()]);
};

describe('HLS: plans, segments and AES-128', () => {
  const segs = [bytes(1000, 1), bytes(1500, 2), bytes(700, 3)];
  const joined = Buffer.concat(segs);

  it('joins plain segments into one seekable file sized by HEAD', async () => {
    segs.forEach((s, i) => serve(`/hls/plain/s${i}.ts`, { body: s }));
    const list = `#EXTM3U\n#EXT-X-TARGETDURATION:4\n${segs.map((_, i) => `#EXTINF:4,\ns${i}.ts`).join('\n')}\n#EXT-X-ENDLIST\n`;
    const info = await us.inspect(serve('/hls/plain/index.m3u8', { body: text(list) }));
    const progress: number[] = [];
    const h = await new us.HlsFile(info).open((done) => progress.push(done));
    expect(h).toMatchObject({ size: joined.length, duration: 12, segments: 3, fmp4: false, encrypted: false });
    expect(progress.at(-1)).toBe(3);
    expect((await h.read(900, 1200)).equals(joined.subarray(900, 2100))).toBe(true);
    expect((await h.read(0, 1e6)).equals(joined)).toBe(true);
    h.close();
  });

  it('decrypts AES-128 segments at any offset with explicit and sequence IVs', async () => {
    serve('/hls/aes/key.bin', { body: KEY });
    const iv = Buffer.from('a1a2a3a4a5a6a7a8a9aaabacadaeafb0', 'hex');
    serve('/hls/aes/s0.ts', { body: encrypt(segs[0] ?? Buffer.alloc(0), iv) });
    serve('/hls/aes/s1.ts', { body: encrypt(segs[1] ?? Buffer.alloc(0), ivOf({ iv: null }, 21)), noHead: true });
    serve('/hls/aes/s2.ts', { body: encrypt(segs[2] ?? Buffer.alloc(0), ivOf({ iv: null }, 22)) });
    const list = [
      '#EXTM3U',
      '#EXT-X-MEDIA-SEQUENCE:20',
      `#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x${iv.toString('hex')}`,
      '#EXTINF:4,',
      's0.ts',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:4,',
      's1.ts',
      '#EXTINF:4,',
      's2.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    const info = await us.inspect(serve('/hls/aes/index.m3u8', { body: text(list) }));
    const h = await new us.HlsFile(info).open();
    expect(h.encrypted).toBe(true);
    expect(h.size).toBe(joined.length);
    for (const [pos, len] of [
      [0, 3200],
      [5, 17],
      [990, 40],
      [1017, 1],
      [2499, 2],
      [3100, 500],
    ] as const) {
      expect((await h.read(pos, len)).equals(joined.subarray(pos, pos + len)), `${pos}+${len}`).toBe(true);
    }
    h.close();
  });

  it('refuses a key that is not http(s) and a wrong key', async () => {
    serve('/hls/badkey/s0.ts', { body: encrypt(bytes(64), Buffer.alloc(16)) });
    const list = (uri: string): string =>
      `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="${uri}",IV=0x0\n#EXTINF:1,\ns0.ts\n#EXT-X-ENDLIST\n`;
    const dataKey = await us.inspect(
      serve('/hls/badkey/data.m3u8', { body: text(list('data:application/octet-stream;base64,AAAA')) }),
    );
    await expect(new us.HlsFile(dataKey).open()).rejects.toThrow(/not an http\(s\) URL/);
    serve('/hls/badkey/wrong.bin', { body: Buffer.alloc(16, 9) });
    const wrong = await us.inspect(serve('/hls/badkey/wrong.m3u8', { body: text(list('wrong.bin')) }));
    await expect(new us.HlsFile(wrong).open()).rejects.toThrow(/could not be decrypted|not an AES/);
  });

  it('refuses DRM and live playlists with their own error classes', async () => {
    const drm = {
      url: `${base}/x/drm.m3u8`,
      text: '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST\n',
    };
    await expect(new us.HlsFile(drm).open()).rejects.toBeInstanceOf(us.Protected);
    const live = { url: `${base}/x/live.m3u8`, text: '#EXTM3U\n#EXTINF:1,\na.ts\n' };
    await expect(new us.HlsFile(live).open()).rejects.toBeInstanceOf(us.NeedsFfmpeg);
    expect(await us.hlsLive(live)).toBe(true);
  });

  it('picks a variant from the remembered link rate, measures once without one, and honours a manual pick', async () => {
    const seg = bytes(256 * 1024, 5);
    for (const h of [180, 720]) {
      serve(`/abr/${h}/s.ts`, { body: seg });
      serve(`/abr/${h}/index.m3u8`, { body: text('#EXTM3U\n#EXTINF:4,\ns.ts\n#EXT-X-ENDLIST\n') });
    }
    const top =
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180\n180/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\n720/index.m3u8\n';
    const info = { url: serve('/abr/master.m3u8', { body: text(top) }), text: top };
    const fast = new us.LinkRateMemory();
    fast.note(info.url, 10 * MEASURE_MIN, 100);
    const before = hits.length;
    const planned = await us.hlsOpen(info, {}, { rates: fast });
    expect(planned).toMatchObject({ auto: true, index: 1, variant: { height: 720 } });
    expect(hits.slice(before)).toEqual(['GET /abr/720/index.m3u8']);
    const slow = new us.LinkRateMemory();
    slow.note(info.url, MEASURE_MIN, 60_000);
    expect((await us.hlsOpen(info, {}, { rates: slow })).variant?.height).toBe(180);
    const fresh = new us.LinkRateMemory();
    const measured = await us.hlsOpen(info, {}, { rates: fresh });
    expect(measured.throughput).toBeGreaterThan(0);
    expect(fresh.rateFor(info.url)).toBe(measured.throughput);
    const manual = await us.hlsOpen(info, {}, { pick: 0, rates: fast });
    expect(manual).toMatchObject({ auto: false, index: 0, variant: { height: 180 } });
  });
});

describe('subtitles and timelines', () => {
  it('joinVtt shifts cues by X-TIMESTAMP-MAP against the stream start and drops duplicates and metadata', () => {
    const seg =
      'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\nNOTE skip me\n\n1\n00:00:01.000 --> 00:00:02.500 align:start\nHello\n';
    const out = us.joinVtt([seg, seg, 'WEBVTT\n\n00:00.500 --> 00:00.400\nbackwards\n'], 9);
    expect(out).toBe('WEBVTT\n\n00:00:02.000 --> 00:00:03.500 align:start\nHello\n\n');
    expect(us.joinVtt([seg], null)).toContain('00:00:01.000 --> 00:00:02.500');
  });

  it('vttStamp and vttSeconds round-trip any millisecond time', () => {
    prop(
      fc.property(fc.integer({ min: 0, max: 359_999_999 }), (ms) => {
        expect(vttSeconds(vttStamp(ms / 1000))).toBeCloseTo(ms / 1000, 6);
      }),
    );
  });

  it('loads subtitle renditions of the chosen group and reports failed ones', async () => {
    serve('/subs/en/0.vtt', { body: text('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nOne\n') });
    serve('/subs/en/1.vtt', { body: text('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nTwo\n') });
    serve('/subs/en/index.m3u8', { body: text('#EXTM3U\n#EXTINF:1,\n0.vtt\n#EXTINF:1,\n1.vtt\n#EXT-X-ENDLIST\n') });
    const top = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="en/index.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="Deutsch",LANGUAGE="de",URI="de/missing.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="other",NAME="Other",URI="en/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1,SUBTITLES="s"',
      'en/index.m3u8',
    ].join('\n');
    const parsed = us.parseM3u8(top, `${base}/subs/master.m3u8`);
    if (!parsed.master) throw new Error('expected a master playlist');
    const subs = await us.hlsSubtitles({ master: parsed, variant: parsed.variants[0] ?? null });
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatchObject({
      id: 'hls:s:en:English',
      name: 'English',
      default: true,
      text: expect.stringContaining('00:00:01.000 --> 00:00:02.000\nTwo'),
    });
    expect(subs[1]).toMatchObject({ id: 'hls:s:de:Deutsch', error: expect.stringMatching(/HTTP 404/) });
  });

  it('streamStart reads the first PES PTS of MPEG-TS for any 33-bit time', () => {
    const packet = (pts: number): Buffer => {
      const b = Buffer.alloc(188, 0xff);
      b.set([0x47, 0x40, 0x00, 0x10, 0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5]);
      const hi = Math.floor(pts / 2 ** 30) & 7;
      const mid = Math.floor(pts / 2 ** 15) & 0x7fff;
      const lo = pts % 2 ** 15;
      b.set([0x21 | (hi << 1), mid >> 7, ((mid & 0x7f) << 1) | 1, lo >> 7, ((lo & 0x7f) << 1) | 1], 13);
      return b;
    };
    prop(
      fc.property(fc.integer({ min: 0, max: 2 ** 33 - 1 }), (pts) => {
        expect(us.streamStart(packet(pts))).toBeCloseTo(pts / 90000, 9);
      }),
    );
    expect(us.streamStart(Buffer.alloc(100))).toBeNull();
  });

  it('streamStart reads tfdt over the mdhd timescale in fMP4', () => {
    const b = Buffer.alloc(256);
    b.write('mdhd', 20, 'latin1');
    b.writeUInt32BE(48000, 20 + 16);
    b.write('tfdt', 100, 'latin1');
    b[104] = 1;
    b.writeBigUInt64BE(96000n, 108);
    expect(us.streamStart(b)).toBe(2);
  });
});

describe('LinkRateMemory', () => {
  it('ignores tiny samples, averages per host and forgets after the TTL', () => {
    let now = 1000;
    const m = new us.LinkRateMemory({ ttlMs: 500, now: () => now });
    expect(m.note('https://a.test/x', MEASURE_MIN - 1, 10)).toBe(0);
    expect(m.note('https://a.test/x', MEASURE_MIN, 0)).toBe(0);
    expect(m.rateFor('https://a.test/y')).toBe(0);
    const first = m.note('https://a.test/x', 1_000_000, 1000);
    expect(first).toBe(8_000_000);
    m.note('https://a.test/z', 1_000_000, 500);
    expect(m.rateFor('https://a.test/other')).toBe(12_000_000);
    expect(m.rateFor('https://b.test/x')).toBe(0);
    now += 500;
    expect(m.rateFor('https://a.test/x')).toBe(0);
    m.note('https://a.test/x', 1_000_000, 1000);
    m.clear();
    expect(m.rateFor('https://a.test/x')).toBe(0);
  });

  it('remembers any measured rate exactly once, for that host only', () => {
    prop(
      fc.property(fc.integer({ min: MEASURE_MIN, max: 1e9 }), fc.integer({ min: 1, max: 1e6 }), (n, ms) => {
        const m = new us.LinkRateMemory({ now: () => 0 });
        const bps = m.note('https://h.test/s', n, ms);
        expect(bps).toBeCloseTo((n * 8000) / ms, 6);
        expect(m.rateFor('https://h.test/other')).toBe(bps);
        expect(m.rateFor('https://elsewhere.test/')).toBe(0);
      }),
    );
  });
});

describe('helpers', () => {
  it('ivOf writes the sequence number big-endian, or the explicit IV', () => {
    prop(
      fc.property(fc.nat(), (seq) => {
        const iv = ivOf({ iv: null }, seq);
        expect(iv.readBigUInt64BE(8)).toBe(BigInt(seq));
        expect(iv.readBigUInt64BE(0)).toBe(0n);
      }),
    );
    expect(ivOf({ iv: '0x1' }, 9).toString('hex')).toBe('00000000000000000000000000000001');
    expect(() => ivOf({ iv: '0xZZ' }, 0)).toThrow(/malformed IV/);
  });

  it('cbc undoes AES-128-CBC block by block without stripping padding', () => {
    prop(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: 200 }),
        fc.uint8Array({ minLength: 16, maxLength: 16 }),
        (plain, ivBytes) => {
          const iv = Buffer.from(ivBytes);
          const enc = encrypt(Buffer.from(plain), iv);
          const out = cbc(KEY, iv, enc);
          const pad = out[out.length - 1] ?? 0;
          expect(out.subarray(0, out.length - pad).equals(Buffer.from(plain))).toBe(true);
        },
      ),
      50,
    );
  });

  it('pool runs at most n at once and stops starting work after a failure', async () => {
    let live = 0;
    let peak = 0;
    const started: number[] = [];
    await expect(
      pool([1, 2, 3, 4, 5, 6, 7, 8], 3, async (x) => {
        started.push(x);
        live++;
        peak = Math.max(peak, live);
        await new Promise((r) => setTimeout(r, 5));
        live--;
        if (x === 2) throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(peak).toBe(3);
    expect(started.length).toBeLessThan(8);
  });
});
