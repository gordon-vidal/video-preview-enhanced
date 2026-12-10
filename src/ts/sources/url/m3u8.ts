// A pure HLS playlist parser: no I/O, relative URIs resolved against the playlist's own URL.
import type { ViewSize } from '../../geometry';

export type Attrs = Readonly<Record<string, string>>;

export interface ByteRange {
  readonly len: number;
  readonly start: number;
}

/** An #EXT-X-KEY; its URI is never logged or sent to the page. */
export interface HlsKey {
  readonly method: string;
  readonly uri: string;
  readonly iv: string | null;
  readonly format: string;
}

export interface HlsSegment {
  readonly url: string;
  readonly duration: number;
  readonly range: ByteRange | null;
  readonly key: HlsKey | null;
  readonly seq: number;
}

export interface HlsMap {
  readonly url: string;
  readonly range: ByteRange | null;
  readonly key: HlsKey | null;
}

export interface HlsVariant {
  readonly url: string;
  readonly bandwidth: number;
  readonly avgBandwidth: number;
  readonly width: number;
  readonly height: number;
  readonly codecs: string;
  readonly frameRate: number;
  readonly audio: string;
  readonly subtitles: string;
}

export interface HlsRendition {
  readonly type: string;
  readonly group: string;
  readonly name: string;
  readonly lang: string;
  readonly default: boolean;
  readonly autoselect: boolean;
  readonly forced: boolean;
  readonly url: string | null;
  readonly channels: string;
  readonly characteristics: string;
}

export interface HlsIframeStream {
  readonly url: string;
  readonly bandwidth: number;
  readonly width: number;
  readonly height: number;
  readonly codecs: string;
}

export interface MasterPlaylist {
  readonly master: true;
  readonly variants: HlsVariant[];
  readonly media: HlsRendition[];
  readonly iframes: HlsIframeStream[];
  readonly sessionKeys: HlsKey[];
  readonly drm: string;
}

export interface MediaPlaylist {
  readonly master: false;
  readonly segments: HlsSegment[];
  readonly map: HlsMap | null;
  readonly encrypted: boolean;
  readonly drm: string;
  readonly endList: boolean;
  readonly live: boolean;
  readonly mediaSequence: number;
}

export type Playlist = MasterPlaylist | MediaPlaylist;

export interface VariantChoice {
  readonly maxHeight?: number;
  /** Measured link rate in bits per second, 0 if unknown. */
  readonly throughput?: number;
  readonly view?: ViewSize | null;
}

export function attrs(s: string): Attrs {
  const out: Record<string, string> = {};
  for (const m of String(s).matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g))
    out[m[1] ?? ''] = (m[2] ?? '').replace(/^"|"$/g, '');
  return out;
}

export function byteRange(s: string, prevEnd: number): ByteRange | null {
  const m = /^(\d+)(?:@(\d+))?$/.exec(String(s).trim());
  if (!m) return null;
  return { len: Number(m[1]), start: m[2] !== undefined ? Number(m[2]) : prevEnd };
}

export function resolution(s: string | undefined): [number, number] {
  const m = /^(\d+)x(\d+)$/.exec(String(s || '').trim());
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

function keyOf(a: Attrs, resolve: (u: string) => string): HlsKey | null {
  const method = String(a['METHOD'] || 'NONE').toUpperCase();
  if (method === 'NONE') return null;
  let uri = '';
  try {
    uri = a['URI'] ? resolve(a['URI']) : '';
  } catch {
    uri = '';
  }
  return { method, uri, iv: a['IV'] || null, format: a['KEYFORMAT'] || 'identity' };
}

export function isPlainAes(k: HlsKey | null | undefined): boolean {
  return !!k && k.method === 'AES-128' && (!k.format || k.format === 'identity');
}

export function drmName(k: HlsKey): string {
  const f = String(k.format || '').toLowerCase();
  if (/streamingkeydelivery|fairplay/.test(f) || /^skd:/i.test(k.uri)) return 'FairPlay';
  if (/edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|widevine/.test(f)) return 'Widevine';
  if (/9a04f079-9840-4286-ab92-e65be0885f95|playready/.test(f)) return 'PlayReady';
  return k.method;
}

/** The DRM system of the first key that is not plain AES-128, '' if none. */
export function drmOf(keys: readonly HlsKey[]): string {
  const k = keys.find((x) => !isPlainAes(x));
  return k ? drmName(k) : '';
}

function variantOf(url: string, a: Attrs): HlsVariant {
  const [w, h] = resolution(a['RESOLUTION']);
  return {
    url,
    bandwidth: Number(a['BANDWIDTH']) || 0,
    avgBandwidth: Number(a['AVERAGE-BANDWIDTH']) || 0,
    width: w,
    height: h,
    codecs: a['CODECS'] || '',
    frameRate: Number(a['FRAME-RATE']) || 0,
    audio: a['AUDIO'] || '',
    subtitles: a['SUBTITLES'] || '',
  };
}

function renditionOf(a: Attrs, resolve: (u: string) => string): HlsRendition {
  return {
    type: String(a['TYPE'] || '').toUpperCase(),
    group: a['GROUP-ID'] || '',
    name: a['NAME'] || '',
    lang: a['LANGUAGE'] || '',
    default: a['DEFAULT'] === 'YES',
    autoselect: a['AUTOSELECT'] === 'YES',
    forced: a['FORCED'] === 'YES',
    url: a['URI'] ? resolve(a['URI']) : null,
    channels: a['CHANNELS'] || '',
    characteristics: a['CHARACTERISTICS'] || '',
  };
}

export function parseM3u8(text: string, base: string): Playlist {
  const lines = String(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines[0] || !lines[0].replace(/^﻿/, '').startsWith('#EXTM3U'))
    throw new Error('not an HLS playlist (#EXTM3U missing)');
  const resolve = (u: string): string => new URL(u, base).href;
  const variants: HlsVariant[] = [];
  const media: HlsRendition[] = [];
  const iframes: HlsIframeStream[] = [];
  const sessionKeys: HlsKey[] = [];
  const segments: HlsSegment[] = [];
  const keys: HlsKey[] = [];
  const lastEnd = new Map<string, number>();
  let pendingVariant: Attrs | null = null;
  let dur = 0;
  let range: string | null = null;
  let map: HlsMap | null = null;
  let key: HlsKey | null = null;
  let endList = false;
  let vod = false;
  let mediaSequence = 0;
  for (const l of lines) {
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      pendingVariant = attrs(l.slice(18));
      continue;
    }
    if (l.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const a = attrs(l.slice(26));
      const [w, h] = resolution(a['RESOLUTION']);
      if (a['URI'])
        iframes.push({
          url: resolve(a['URI']),
          bandwidth: Number(a['BANDWIDTH']) || 0,
          width: w,
          height: h,
          codecs: a['CODECS'] || '',
        });
      continue;
    }
    if (l.startsWith('#EXT-X-MEDIA:')) {
      media.push(renditionOf(attrs(l.slice(13)), resolve));
      continue;
    }
    if (l.startsWith('#EXT-X-SESSION-KEY:')) {
      const k = keyOf(attrs(l.slice(19)), resolve);
      if (k) sessionKeys.push(k);
      continue;
    }
    if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(l.slice(22), 10) || 0;
      continue;
    }
    if (l.startsWith('#EXTINF:')) {
      dur = parseFloat(l.slice(8)) || 0;
      continue;
    }
    if (l.startsWith('#EXT-X-BYTERANGE:')) {
      range = l.slice(17);
      continue;
    }
    if (l.startsWith('#EXT-X-KEY:')) {
      key = keyOf(attrs(l.slice(11)), resolve);
      if (key) keys.push(key);
      continue;
    }
    if (l.startsWith('#EXT-X-MAP:')) {
      const a = attrs(l.slice(11));
      if (a['URI']) map = { url: resolve(a['URI']), range: a['BYTERANGE'] ? byteRange(a['BYTERANGE'], 0) : null, key };
      continue;
    }
    if (l === '#EXT-X-ENDLIST') {
      endList = true;
      continue;
    }
    if (/^#EXT-X-PLAYLIST-TYPE:\s*VOD/.test(l)) {
      vod = true;
      continue;
    }
    if (l.startsWith('#')) continue;
    const url = resolve(l);
    if (pendingVariant) {
      variants.push(variantOf(url, pendingVariant));
      pendingVariant = null;
      continue;
    }
    let r: ByteRange | null = null;
    if (range !== null) {
      r = byteRange(range, lastEnd.get(url) || 0);
      if (r) lastEnd.set(url, r.start + r.len);
    }
    segments.push({ url, duration: dur, range: r, key, seq: mediaSequence + segments.length });
    dur = 0;
    range = null;
  }
  if (variants.length) return { master: true, variants, media, iframes, sessionKeys, drm: drmOf(sessionKeys) };
  const used = [...keys, ...(map && map.key ? [map.key] : [])];
  return {
    master: false,
    segments,
    map,
    encrypted: used.length > 0,
    drm: drmOf(used),
    endList,
    live: !endList && !vod,
    mediaSequence,
  };
}

/** What chooseVariant reads of a variant. */
export interface VariantLike {
  readonly bandwidth: number;
  readonly width: number;
  readonly height: number;
}

const byBw = (a: VariantLike, b: VariantLike): number => (a.bandwidth || 0) - (b.bandwidth || 0);
const richest = <V extends VariantLike>(list: readonly V[]): V | null =>
  list.reduce<V | null>((b, v) => (!b || v.bandwidth > b.bandwidth ? v : b), null);

export function chooseVariant<V extends VariantLike>(
  variants: readonly V[],
  { maxHeight = 1080, throughput = 0, view = null }: VariantChoice = {},
): V | null {
  if (!variants.length) return null;
  const fits = variants.filter((v) => !v.height || v.height <= maxHeight);
  const lowest = [...variants].sort((a, b) => a.height - b.height || byBw(a, b))[0];
  let pool: V[] = fits.length || !lowest ? fits : [lowest];
  if (throughput > 0) {
    const fast = pool.filter((v) => !v.bandwidth || v.bandwidth <= 0.8 * throughput);
    const cheapest = [...pool].sort(byBw)[0];
    pool = fast.length || !cheapest ? fast : [cheapest];
  }
  if (view && view.w > 0 && view.h > 0) {
    const shown = (v: V): number => (v.width && v.height ? Math.min(view.h, (view.w * v.height) / v.width) : view.h);
    const covers = pool.filter((v) => v.height && v.height >= shown(v) * 0.95);
    if (covers.length) {
      const h = Math.min(...covers.map((v) => v.height));
      return richest(covers.filter((v) => v.height === h));
    }
    return pool.reduce<V | null>(
      (b, v) =>
        !b || (v.height || 0) > (b.height || 0) || ((v.height || 0) === (b.height || 0) && v.bandwidth > b.bandwidth)
          ? v
          : b,
      null,
    );
  }
  return richest(pool);
}

export function pickVariant<V extends VariantLike>(variants: readonly V[], maxHeight = 1080): V | null {
  return chooseVariant(variants, { maxHeight });
}
