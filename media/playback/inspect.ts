import { parseGoto } from './goto';

interface Size {
  readonly width?: number;
  readonly height?: number;
}

export interface FragmentTarget {
  frame?: number;
  t?: number;
}

/** A decoded software frame: planes in one buffer; `cw` / `ch` are the chroma shifts. */
export interface SoftFrame {
  readonly data?: Uint8Array | null;
  readonly layout?: readonly PlaneLayout[] | null;
  readonly depth?: number;
  readonly cw?: number;
  readonly ch?: number;
  readonly fullRange?: boolean;
}
export interface PlaneLayout {
  readonly offset: number;
  readonly stride: number;
}
export interface Yuv {
  y: number;
  u: number;
  v: number;
  depth: number;
}
export interface StatsMark {
  readonly at: number;
  readonly n: number;
  readonly fps: string;
}

/** What the stats text reads of a decoder. Without `queue` it is the browser-image player. */
export interface StatsPlayer {
  readonly shownCount?: number;
  readonly queue?: readonly { readonly t: number }[];
  readonly fps?: number;
  readonly bitmaps?: { readonly size: number };
  readonly inflight?: { readonly size: number };
  readonly playing?: boolean;
  readonly audio?: { readonly playbackRate?: number; readonly length?: number } | null;
  readonly info?: {
    readonly video?: { readonly codec: string; readonly profile: number; readonly colorTrc?: number } | null;
    readonly audio?: { readonly codec: string; readonly sampleRate: number; readonly channels: number } | null;
    /** The host's latest word on the stream it sends (Live transcode, Direct stream). */
    readonly transcode?: { readonly mode?: string; readonly w?: number; readonly h?: number } | null;
  } | null;
  readonly remoteStream?: boolean;
  readonly wcInfo?: { readonly codec?: string; readonly failed?: unknown; readonly skipped?: unknown } | null;
  readonly cfg?: { readonly native?: unknown; readonly remote?: unknown } | null;
  readonly vmode?: string;
  readonly worker?: { readonly mode?: string; readonly extras?: readonly { readonly state: string }[] } | null;
  readonly meta?: { readonly width: number; readonly height: number };
  readonly gl?: { readonly rot?: number; readonly hdrPeak?: number } | null;
  readonly lastShown?: { readonly yuv?: SoftFrame | null } | null;
  readonly shownFmt?: string;
  shownMatrix?(): string;
  readonly hdrOutput?: { readonly on?: boolean; readonly why?: string } | null;
  readonly dropped?: number;
  readonly late?: number;
  readonly skips?: number;
  readonly decodeRate?: number;
  rel?(t: number): number;
  currentTime?(): number;
  queuedBytes?(): number;
  readonly vdec?: { readonly decodeQueueSize: number } | null;
  audioMaster?(): unknown;
  readonly shownT?: number | null;
  now?(): number;
  readonly amode?: string;
  readonly ac?: { readonly state: string } | null;
  readonly rate?: number;
  readonly whenSlow?: string;
  readonly autoEvery?: unknown;
  readonly blocks?: { readonly size: number } | null;
  readonly blockSize?: number;
  readonly blockBytes?: number;
  readonly readAhead?: number;
  status?(): { readonly text: string } | null | undefined;
}

/** A player with a `queue`: the frame decoder, which has all of these. */
type FrameStats = StatsPlayer &
  Required<Pick<StatsPlayer, 'queue' | 'shownMatrix' | 'rel' | 'currentTime' | 'queuedBytes' | 'now' | 'audio'>> & {
    readonly audio: { readonly length: number };
  };

export function parseFragment(frag: unknown): FragmentTarget {
  const out: FragmentTarget = {};
  for (const part of String(frag || '')
    .replace(/^#/, '')
    .split('&')) {
    const [k, v] = part.split('=');
    if (!v) continue;
    if (k === 'frame' && /^\d+$/.test(v)) out.frame = Number(v);
    if (k === 't') {
      let text = v;
      try {
        text = decodeURIComponent(v);
      } catch {
        /* a stray % (t=50%): use the raw text */
      }
      const g = parseGoto(/^\d+(\.\d+)?$/.test(v) ? `${v}s` : text);
      if (g && g.kind === 'time') out.t = g.time;
    }
  }
  return out;
}

/** Null when the frame data is gone (transferred back to a worker). */
export function yuvAt(f: SoftFrame | null | undefined, x: number, y: number): Yuv | null {
  if (!f || !f.data || !f.data.byteLength || !f.layout) return null;
  const deep = (f.depth || 8) > 8;
  const cw = f.cw === undefined ? 1 : f.cw;
  const ch = f.ch === undefined ? 1 : f.ch;
  const { data, layout } = f;
  const at = (i: number, px: number, py: number) => {
    const l = layout[i] as PlaneLayout;
    if (deep) {
      const o = data.byteOffset + l.offset + py * l.stride + px * 2;
      if (o + 2 > data.byteOffset + data.byteLength) return NaN;
      return new DataView(data.buffer).getUint16(o, true);
    }
    const o = l.offset + py * l.stride + px;
    return o < data.length ? (data[o] as number) : NaN;
  };
  const v: [number, number, number] = [at(0, x, y), at(1, x >> cw, y >> ch), at(2, x >> cw, y >> ch)];
  return v.some(Number.isNaN) ? null : { y: v[0], u: v[1], v: v[2], depth: f.depth || 8 };
}

/** Pixel format name of a soft frame, e.g. yuv420p, yuv422p10. */
export function softFormat(f: SoftFrame | null | undefined): string {
  if (!f) return '';
  const cw = f.cw === undefined ? 1 : f.cw;
  const ch = f.ch === undefined ? 1 : f.ch;
  const sub = cw && ch ? '420' : cw ? '422' : '444';
  return `yuv${sub}p${(f.depth || 8) > 8 ? f.depth : ''}${f.fullRange ? ' full' : ''}`;
}

/** From VideoFrame.copyTo of a chroma-aligned 2×2 rect; dx, dy: the pixel inside it. */
export function vfSample(
  format: unknown,
  buf: Uint8Array,
  layouts: readonly PlaneLayout[],
  ...[dx, dy]: [dx: number, dy: number]
): Yuv | null {
  const fmt = String(format || '');
  const wide = /P1[02]|P16/.test(fmt);
  const rd = (o: number) => (wide ? (buf[o] as number) | ((buf[o + 1] as number) << 8) : (buf[o] as number));
  const bps = wide ? 2 : 1;
  const [l0, l1, l2] = layouts as [PlaneLayout, PlaneLayout, PlaneLayout];
  const y = rd(l0.offset + dy * l0.stride + dx * bps);
  if (/^NV12/.test(fmt)) return { y, u: rd(l1.offset), v: rd(l1.offset + bps), depth: wide ? 10 : 8 };
  let cx = 0;
  let cy = 0;
  if (/^I444/.test(fmt)) {
    cx = dx;
    cy = dy;
  } else if (/^I422/.test(fmt)) cy = dy;
  if (!/^I4[24][024]/.test(fmt) || layouts.length < 3) return null;
  const depth = /P10/.test(fmt) ? 10 : /P12/.test(fmt) ? 12 : 8;
  return { y, u: rd(l1.offset + cy * l1.stride + cx * bps), v: rd(l2.offset + cy * l2.stride + cx * bps), depth };
}

/** fx, fy: 0..1 over the picture; rounded once. */
export const exactPixel = (fx: number, fy: number, w: number, h: number): [number, number] => [
  Math.max(0, Math.min(w - 1, Math.floor(fx * w))),
  Math.max(0, Math.min(h - 1, Math.floor(fy * h))),
];

const mb = (b: number) => `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`;
type StatsRow = readonly [string, string];

function shownRate(count: number, now: number, mark: StatsMark | null | undefined): StatsMark {
  if (!mark) return { at: now, n: count, fps: '-' };
  if (now - mark.at < 950) return mark;
  return { at: now, n: count, fps: ((count - mark.n) / ((now - mark.at) / 1000)).toFixed(1) };
}

function imageRows(p: StatsPlayer, canvas: Size | null | undefined): StatsRow[] {
  return [
    ['decoder', 'browser images (MJPEG / sequence)'],
    ['picture', `${(canvas && canvas.width) || 0}×${(canvas && canvas.height) || 0}`],
    ['fps', `${p.fps}`],
    ['cache', `${p.bitmaps?.size} frames, ${p.inflight?.size} loading`],
    ['rate', `${p.playing ? '' : 'paused '}${(p.audio && p.audio.playbackRate) || 1}×`],
  ];
}

function softPath(wi: StatsPlayer['wcInfo']): string {
  const why =
    wi && wi.failed ? ` · WebCodecs failed: ${wi.failed}` : wi && wi.skipped ? ` · WebCodecs off: ${wi.skipped}` : '';
  return `WebAssembly (soft)${why}`;
}

function decoderPath(p: StatsPlayer): string {
  // A stream from the host also runs on the native route, so this comes first.
  if (p.remoteStream) return p.info?.transcode?.mode === 'direct-stream' ? 'Direct stream' : 'Live transcode';
  if (p.cfg && p.cfg.native) return 'native ffmpeg';
  if (p.vmode === 'webcodecs') return `WebCodecs ${p.wcInfo ? `${p.wcInfo.codec} ` : ''}(GPU)`;
  return p.vmode === 'soft' ? softPath(p.wcInfo) : p.vmode || '-';
}

function decoderText(p: StatsPlayer): string {
  const pool =
    p.worker && p.worker.extras
      ? ` · pool ${p.worker.mode} +${p.worker.extras.filter((x) => x.state === 'ready').length}`
      : '';
  return `${decoderPath(p)}${pool}`;
}

function videoText(p: StatsPlayer): string {
  const v = p.info && p.info.video;
  if (!v) return 'none';
  const profile = v.profile > 0 ? ` p${v.profile}` : '';
  const turned = p.gl && p.gl.rot ? ` turned ${p.gl.rot}°` : '';
  // A stream's size changes on a resize or a slow link, ahead of the first picture of that size.
  const sent = p.remoteStream ? p.info?.transcode : null;
  return `${v.codec}${profile} ${sent?.w || p.meta?.width}×${sent?.h || p.meta?.height}${turned}`;
}

function pixelsText(p: FrameStats): string {
  const ls = p.lastShown;
  const fmt = ls && ls.yuv ? softFormat(ls.yuv) : p.shownFmt;
  return fmt ? `${fmt} · ${p.shownMatrix()}` : '-';
}

function hdrPeakText(p: StatsPlayer, colorTrc: number): string {
  if (colorTrc !== 16) return '1000-nit display';
  return p.gl && (p.gl.hdrPeak ?? 0) > 203 ? `peak ${p.gl.hdrPeak} nits` : 'peak 1000 nits (assumed)';
}

function hdrRows(p: StatsPlayer): StatsRow[] {
  const trc = p.info?.video?.colorTrc;
  if (trc !== 16 && trc !== 18) return [];
  const tf = trc === 16 ? 'PQ' : 'HLG';
  const out = p.hdrOutput;
  if (out && out.on) return [['HDR', `${tf} · HDR output (Display P3, 203 nits = SDR white)`]];
  const why = out && out.why ? ` (${out.why})` : '';
  return [['HDR', `${tf} → SDR · HDR tone-mapped to SDR · ${hdrPeakText(p, trc)} · BT.2390${why}`]];
}

function throughputRows(p: StatsPlayer, shownFps: string): StatsRow[] {
  const ratio = p.decodeRate && p.fps ? p.decodeRate / p.fps : null;
  const absolute = p.decodeRate ? ` (${p.decodeRate.toFixed(1)} fps)` : '';
  return [
    ['fps', `${p.fps || '?'} file · ${shownFps} shown`],
    ['frames', `${p.dropped || 0} dropped · ${p.late || 0} late · ${p.skips || 0} skips`],
    ['decode', `${ratio ? `${ratio.toFixed(2)}× real time` : '-'}${absolute}`],
  ];
}

function queueText(p: FrameStats): string {
  const q = p.queue;
  const last = q[q.length - 1];
  const ahead = last ? p.rel(last.t) - p.currentTime() : 0;
  const inDecoder = p.vdec ? ` · ${p.vdec.decodeQueueSize} in decoder` : '';
  return `${q.length} frames · ${ahead.toFixed(2)} s · ${mb(p.queuedBytes())}${inDecoder}`;
}

function audioText(p: StatsPlayer): string {
  const a = p.info && p.info.audio;
  if (!a) return 'none';
  return `${a.codec} ${a.sampleRate / 1000} kHz ${a.channels} ch · ${p.amode} · ${p.ac ? p.ac.state : '-'}`;
}

function clockText(p: FrameStats): string {
  const master = p.audioMaster && p.audioMaster();
  const drift =
    master && p.shownT !== null && p.playing ? `${((p.now() - (p.shownT as number)) * 1000).toFixed(0)} ms` : '-';
  return `${master ? 'audio' : 'timer'} · drift ${drift} · ${p.audio.length} chunks`;
}

function cacheText(p: StatsPlayer): string {
  if (!p.blocks) return p.cfg && p.cfg.native ? 'native reader' : '-';
  const size = `${p.blocks.size} × ${mb(p.blockSize as number)} = ${mb(p.blockBytes as number)}`;
  return `${size} · ${p.inflight?.size} in flight · ahead ${p.readAhead}${p.cfg?.remote ? ' · remote' : ''}`;
}

function frameRows(p: FrameStats, shownFps: string): StatsRow[] {
  const [fps, frames, decode] = throughputRows(p, shownFps) as [StatsRow, StatsRow, StatsRow];
  const status = p.status && p.status();
  return [
    ['decoder', decoderText(p)],
    ['video', videoText(p)],
    ['pixels', pixelsText(p)],
    ...hdrRows(p),
    fps,
    frames,
    decode,
    ['queue', queueText(p)],
    ['audio', audioText(p)],
    ['clock', clockText(p)],
    [
      'rate',
      `${p.rate}× ${p.playing ? 'playing' : 'paused'} · when slow: ${p.whenSlow}${p.autoEvery ? ' (auto every)' : ''}`,
    ],
    ['cache', cacheText(p)],
    ...(status ? [['status', status.text] as const] : []),
  ];
}

export function formatStats(
  p: StatsPlayer,
  now: number,
  canvas?: Size | null,
  mark?: StatsMark | null,
): { text: string; mark: StatsMark } {
  const nextMark = shownRate(p.shownCount || 0, now, mark);
  const rows = p.queue ? frameRows(p as FrameStats, nextMark.fps) : imageRows(p, canvas);
  return { text: rows.map(([k, v]) => `${k.padEnd(9)}${v}`).join('\n'), mark: nextMark };
}
