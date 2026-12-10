import { messageOf } from '../../activation/errors';
import { fetchRange } from './http';
import type { NetOptions } from './http';
import { pool, SIZE_CONCURRENCY } from './hls-file';
import type { HlsPlan } from './hls-plan';
import { parseM3u8 } from './m3u8';
import type { HlsRendition } from './m3u8';
import { isAbort } from './url-check';

export const MAX_SUBS_BYTES = 20 * 1024 * 1024;
export const MAX_SUB_RENDITIONS = 16;

/** One subtitle rendition joined into a single WebVTT text, or why it could not be loaded. */
export type HlsSubtitle =
  | {
      readonly id: string;
      readonly name: string;
      readonly lang: string;
      readonly default: boolean;
      readonly autoselect: boolean;
      readonly forced: boolean;
      readonly text: string;
    }
  | { readonly id: string; readonly name: string; readonly error: string };

/** The first PTS in seconds of an MPEG-TS (audio/video PES) or fMP4 (mdhd timescale + tfdt) segment, null if unknown. */
export function streamStart(buf: Uint8Array | null | undefined): number | null {
  if (!buf || buf.length < 188) return null;
  const at = (i: number): number => buf[i] ?? 0;
  if (at(0) === 0x47) {
    let min: number | null = null;
    let found = 0;
    for (let i = 0; i + 188 <= buf.length && found < 16; i += 188) {
      if (at(i) !== 0x47 || !(at(i + 1) & 0x40)) continue;
      const afc = (at(i + 3) >> 4) & 3;
      let p = i + 4;
      if (afc === 2) continue;
      if (afc === 3) p += 1 + at(i + 4);
      if (p + 14 > i + 188 || at(p) !== 0 || at(p + 1) !== 0 || at(p + 2) !== 1) continue;
      const sid = at(p + 3);
      if (sid < 0xc0 || sid > 0xef) continue;
      if (!(at(p + 7) & 0x80)) continue;
      const q = p + 9;
      const pts =
        ((at(q) >> 1) & 7) * 2 ** 30 +
        ((at(q + 1) << 7) | (at(q + 2) >> 1)) * 2 ** 15 +
        ((at(q + 3) << 7) | (at(q + 4) >> 1));
      const t = pts / 90000;
      min = min === null ? t : Math.min(min, t);
      found++;
    }
    return min;
  }
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const mdhd = b.indexOf(Buffer.from('mdhd', 'latin1'));
  const tfdt = b.indexOf(Buffer.from('tfdt', 'latin1'));
  if (mdhd < 4 || tfdt < 4 || mdhd + 32 > b.length || tfdt + 16 > b.length) return null;
  const scale = b[mdhd + 4] === 1 ? b.readUInt32BE(mdhd + 24) : b.readUInt32BE(mdhd + 16);
  const base = b[tfdt + 4] === 1 ? Number(b.readBigUInt64BE(tfdt + 8)) : b.readUInt32BE(tfdt + 8);
  return scale > 0 ? base / scale : null;
}

const VTT_TIME = /(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/;

export function vttSeconds(s: string | undefined): number {
  const m = VTT_TIME.exec(String(s));
  return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : NaN;
}

export function vttStamp(t: number): string {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

/** The shift that puts one segment's cue times on the player timeline. */
function shiftOf(text: string, start: number | null | undefined): number {
  const map = /X-TIMESTAMP-MAP=([^\n]*)/.exec(text.split(/\n\s*\n/)[0] || '');
  if (!map || start === null || start === undefined) return 0;
  const mp = /MPEGTS:(\d+)/.exec(map[1] ?? '');
  const lo = /LOCAL:([0-9:.]+)/.exec(map[1] ?? '');
  return mp ? Number(mp[1]) / 90000 - (lo ? vttSeconds(lo[1]) || 0 : 0) - start : 0;
}

// player time = cue + MPEGTS / 90000 - LOCAL - start; without a map or a known start, cue times are taken as they are.
export function joinVtt(texts: readonly unknown[], start?: number | null): string {
  const out = ['WEBVTT', ''];
  const seen = new Set<string>();
  for (const raw of texts) {
    const text = String(raw).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const shift = shiftOf(text, start);
    const blocks = text.split(/\n[ \t]*\n/);
    for (let k = 0; k < blocks.length; k++) {
      const lines = (blocks[k] ?? '').split('\n');
      while (lines.length && !(lines[0] ?? '').trim()) lines.shift();
      const head = lines[0];
      if (head === undefined || (k === 0 && /^WEBVTT/.test(head))) continue;
      if (/^(NOTE|STYLE|REGION)(\s|$)/.test(head)) continue;
      const ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0) continue;
      const [a, rest = ''] = (lines[ti] ?? '').split('-->');
      const restParts = rest.trim().split(/\s+/);
      const s = vttSeconds(a) + shift;
      const e = vttSeconds(restParts[0]) + shift;
      if (!(e > s) || e <= 0) continue;
      const body = lines.slice(ti + 1).join('\n');
      const keyStr = `${s.toFixed(3)}|${e.toFixed(3)}|${body}`;
      if (seen.has(keyStr)) continue;
      seen.add(keyStr);
      out.push(
        `${vttStamp(s)} --> ${vttStamp(e)}${restParts.length > 1 ? ` ${restParts.slice(1).join(' ')}` : ''}`,
        body,
        '',
      );
    }
  }
  return out.join('\n');
}

async function renditionText(
  m: HlsRendition & { readonly url: string },
  opts: NetOptions,
  start: number | null,
): Promise<string> {
  const r = await fetchRange(m.url, undefined, undefined, opts);
  const pl = parseM3u8(r.body.toString('utf8'), r.url);
  if (pl.master) throw new Error('a master playlist as a subtitle rendition');
  if (pl.encrypted) throw new Error('encrypted subtitles are not supported');
  const texts = new Array<string>(pl.segments.length);
  let bytes = 0;
  await pool(pl.segments, SIZE_CONCURRENCY, async (s, i) => {
    const b = s.range
      ? await fetchRange(s.url, s.range.start, s.range.start + s.range.len - 1, opts)
      : await fetchRange(s.url, undefined, undefined, opts);
    const body = s.range && b.status === 200 ? b.body.subarray(s.range.start, s.range.start + s.range.len) : b.body;
    bytes += body.length;
    if (bytes > MAX_SUBS_BYTES) throw new Error('more than 20 MB of subtitles');
    texts[i] = body.toString('utf8');
  });
  return joinVtt(texts, start);
}

export async function hlsSubtitles(
  plan: Pick<HlsPlan, 'master' | 'variant'>,
  opts: NetOptions = {},
  { start = null }: { readonly start?: number | null } = {},
): Promise<HlsSubtitle[]> {
  if (!plan.master) return [];
  const group = plan.variant && plan.variant.subtitles;
  const list: (HlsRendition & { readonly url: string })[] = [];
  for (const m of plan.master.media) {
    const url = m.url;
    if (m.type !== 'SUBTITLES' || !url || (group && m.group !== group) || list.some((x) => x.url === url)) continue;
    list.push({ ...m, url });
  }
  const out: HlsSubtitle[] = [];
  for (const m of list.slice(0, MAX_SUB_RENDITIONS)) {
    const id = `hls:${m.group}:${m.lang}:${m.name}`;
    const name = m.name || m.lang || 'Subtitles';
    try {
      const text = await renditionText(m, opts, start);
      out.push({ id, name, lang: m.lang, default: m.default, autoselect: m.autoselect, forced: m.forced, text });
    } catch (e) {
      if (isAbort(e)) throw e; // cancelled: not a failed rendition
      out.push({ id, name, error: messageOf(e) });
    }
  }
  return out;
}
