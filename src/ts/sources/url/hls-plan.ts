import { fetchRange } from './http';
import type { NetOptions } from './http';
import { chooseVariant, parseM3u8 } from './m3u8';
import type { ViewSize } from '../../geometry';
import type { HlsVariant, MasterPlaylist, MediaPlaylist } from './m3u8';
import { defaultRateMemory } from './rate-memory';
import type { LinkRateMemory } from './rate-memory';
import { isAbort } from './url-check';

export const MEASURE_BYTES = 1024 * 1024;

/** A playlist as inspect() returned it. */
export interface PlaylistSource {
  readonly url: string;
  readonly text?: string;
}

export interface PlanChoice {
  /** 'auto' picks by height, view and link rate; a number is the variant index the user chose. */
  readonly pick?: 'auto' | number;
  readonly view?: ViewSize | null;
  readonly maxHeight?: number;
  readonly rates?: LinkRateMemory;
}

/** An HLS stream with its variant chosen and that variant's media playlist loaded. */
export interface HlsPlan {
  readonly url: string;
  readonly master: MasterPlaylist | null;
  readonly variants: HlsVariant[];
  readonly index: number;
  readonly variant: HlsVariant | null;
  readonly auto: boolean;
  readonly throughput: number;
  readonly playlist: MediaPlaylist;
  readonly playlistUrl: string;
  readonly live: boolean;
  readonly drm: string;
}

async function measureRate(pl: MediaPlaylist, opts: NetOptions, rates: LinkRateMemory): Promise<number> {
  const s = pl.segments[0];
  if (!s) return 0;
  const start = s.range ? s.range.start : 0;
  const len = s.range ? Math.min(s.range.len, MEASURE_BYTES) : MEASURE_BYTES;
  const t0 = Date.now();
  const r = await fetchRange(s.url, start, start + len - 1, { ...opts, maxBody: 64 * 1024 * 1024 });
  return rates.note(s.url, Math.min(r.body.length, len), Math.max(1, Date.now() - t0));
}

async function mediaPlaylist(url: string, opts: NetOptions): Promise<{ p: MediaPlaylist; url: string }> {
  const r = await fetchRange(url, undefined, undefined, opts);
  const p = parseM3u8(r.body.toString('utf8'), r.url);
  if (p.master) throw new Error('nested HLS master playlists are not supported');
  return { p, url: r.url };
}

export async function hlsOpen(
  info: PlaylistSource,
  opts: NetOptions = {},
  { pick = 'auto', view = null, maxHeight = 1080, rates = defaultRateMemory }: PlanChoice = {},
): Promise<HlsPlan> {
  const top = parseM3u8(info.text ?? '', info.url);
  if (!top.master) {
    return {
      url: info.url,
      master: null,
      variants: [],
      index: -1,
      variant: null,
      auto: true,
      throughput: 0,
      playlist: top,
      playlistUrl: info.url,
      live: top.live,
      drm: top.drm,
    };
  }
  const variants = top.variants;
  const indexOf = (throughput: number): number => {
    const v = chooseVariant(variants, { maxHeight, view, throughput });
    return v ? variants.indexOf(v) : -1;
  };
  const auto = !(typeof pick === 'number' && Number.isInteger(pick) && pick >= 0 && pick < variants.length);
  let i = typeof pick === 'number' && !auto ? pick : indexOf(rates.rateFor(info.url));
  const at = (k: number): HlsVariant => {
    const v = variants[k];
    if (!v) throw new Error('the HLS master playlist lists no usable variant');
    return v;
  };
  let got = await mediaPlaylist(at(i).url, opts);
  let throughput = rates.rateFor(info.url);
  if (auto && variants.length > 1 && !throughput && !got.p.live && !got.p.drm) {
    try {
      throughput = await measureRate(got.p, opts, rates);
    } catch (e) {
      if (isAbort(e)) throw e;
      throughput = 0;
    }
    if (throughput) {
      const j = indexOf(throughput);
      if (j !== i) {
        i = j;
        got = await mediaPlaylist(at(i).url, opts);
      }
    }
  }
  return {
    url: info.url,
    master: top,
    variants,
    index: i,
    variant: at(i),
    auto,
    throughput,
    playlist: got.p,
    playlistUrl: got.url,
    live: !!got.p.live,
    drm: top.drm || got.p.drm || '',
  };
}

export async function hlsLive(info: PlaylistSource, opts: NetOptions = {}): Promise<boolean> {
  return (await hlsOpen(info, opts, { maxHeight: opts.maxHeight || 1080 })).live;
}
