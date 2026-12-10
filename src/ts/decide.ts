import * as hwaccel from './hwaccel';

/** The probed video stream, as src/probe.js reports it. */
export interface VideoInfo {
  readonly codec?: string;
  readonly width: number;
  readonly height: number;
  readonly fps?: number;
  readonly pixFmt?: string;
  readonly bitRate?: number;
}

export interface VideoSize {
  readonly width: number;
  readonly height: number;
  readonly fps?: number;
}

export type Transport = 'message' | 'stream';

export interface ProbeTry {
  readonly method: string;
  readonly ok: boolean;
  readonly fps: number;
}

/** One class of the GPU decode test (src/probe.js). */
export interface ProbeClassResult {
  readonly method?: string | null;
  readonly bpp?: number;
  readonly tried: readonly ProbeTry[];
}

export interface ProbeRecord {
  readonly results?: Readonly<Record<string, ProbeClassResult>> | null;
}

export interface HardwareInfo {
  readonly os?: string;
  readonly gpus?: readonly { readonly vendor?: string }[];
}

export interface ProbeMatch {
  readonly cls: string;
  readonly from: string;
  readonly scale: number;
  readonly entry: ProbeClassResult;
}

export interface NativeEstimate {
  readonly method: string;
  readonly fps: number;
  readonly factor: number;
  readonly from: string;
}

export interface NativeChoice {
  readonly method: string;
  readonly est: NativeEstimate | null;
  readonly guessed?: boolean;
}

export interface DecideContext {
  readonly setting?: string;
  readonly fullRes?: boolean;
  readonly trusted?: boolean;
  readonly tools?: unknown;
  readonly failed?: boolean;
  readonly remote?: string | null;
  readonly gpu?: boolean;
  readonly video?: VideoInfo | null;
  readonly probe?: ProbeRecord | null;
  readonly hw?: HardwareInfo | null;
  readonly maxHeight?: number;
  readonly transport?: Transport;
}

export interface Decision {
  readonly use: 'builtin' | 'native';
  readonly method: string | null;
  readonly reason: string;
  readonly guessed?: boolean;
}

export interface SpeedEntry {
  readonly ratio: number;
  readonly n: number;
  readonly at: number;
}

export type SpeedTable = Readonly<Record<string, SpeedEntry>>;

export interface SpeedSample {
  readonly codec?: string;
  readonly depth: number;
  readonly width: number;
  readonly height: number;
  readonly ratio?: number;
  readonly realtime?: boolean;
}

export interface StreamLabel {
  readonly codec?: string;
  readonly depth: number;
  readonly width: number;
  readonly height: number;
}

export interface FailedEntry {
  readonly size: number;
  readonly mtime: number;
  readonly at: number;
  readonly error: string;
  readonly build?: string | undefined;
}

export type FailedList = Readonly<Record<string, FailedEntry>>;

export interface FileStat {
  readonly size: number;
  readonly mtimeMs: number;
}

interface RatedMethod {
  readonly method: string;
  readonly fps: number;
}

// The order's first method at least this much faster than the file needs wins over faster ones further down.
const COMFORT = 2;
// Below that, a method further down the order must be this much faster to replace an earlier one.
const HYSTERESIS = 1.3;
// postMessage: 140-180 MB/s measured (VS Code 1.146, busy Core Ultra laptop); the host spends ~5 ms per MB.
export const TRANSPORT_BPS = 150e6;
// Frame server: 430-890 MB/s measured (VS Code 1.147, i7-9700K); playing 4K the webview takes 370-470 MB/s.
export const FRAME_SERVER_BPS = 400e6;
// 4K 4:2:0 is 12.4 MB a frame: 30 fps fits FRAME_SERVER_BPS, 60 fps gets 1440p.
const FRAME_SERVER_HEIGHTS = [2160, 1440, 1080] as const;
export const FRAME_SERVER_HEIGHT: number = FRAME_SERVER_HEIGHTS[0];
const LOWEST_STREAM_HEIGHT: number = FRAME_SERVER_HEIGHTS[2];

export const SPEED_KEY = 'videoPreviewEnhanced.builtinSpeed';
// Earlier entries could include tool and spawn failures, so start with a fresh cache.
export const FAILED_KEY = 'videoPreviewEnhanced.nativeRejectedMedia';
export const FAILED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const CODEC_NAMES: Readonly<Record<string, string>> = {
  h264: 'H.264',
  hevc: 'HEVC',
  av1: 'AV1',
  vp9: 'VP9',
  vp8: 'VP8',
  prores: 'ProRes',
  mpeg2video: 'MPEG-2',
  vvc: 'VVC',
};

const positive = (n: number | null | undefined): n is number => n !== undefined && n !== null && n > 0;

export function transportFps(v: VideoSize, maxHeight = 1080, transport: Transport = 'message'): number {
  const h = Math.min(v.height, maxHeight);
  const w = (v.width * h) / Math.max(1, v.height);
  return Math.round((transport === 'stream' ? FRAME_SERVER_BPS : TRANSPORT_BPS) / Math.max(1, w * h * 1.5));
}

export function streamHeight(v: VideoSize | null | undefined): number {
  if (!v || !positive(v.height)) return FRAME_SERVER_HEIGHT;
  const fps = positive(v.fps) ? v.fps : 30;
  // (transportFps counts the size actually sent: a 1080p video at "2160" is sent at 1080p.)
  return (
    FRAME_SERVER_HEIGHTS.find((h) => h === LOWEST_STREAM_HEIGHT || transportFps(v, h, 'stream') >= fps * 0.98) ??
    LOWEST_STREAM_HEIGHT
  );
}

export function videoClass(v: VideoInfo): string {
  return hwaccel.classOf(v.codec, hwaccel.depthOf(v.pixFmt, v.codec), v.width, v.height);
}

export function probeEntry(record: ProbeRecord | null | undefined, v: VideoInfo): ProbeMatch | null {
  const results = record?.results;
  if (!results) return null;
  const cls = videoClass(v);
  const [fam = '', depth = '', res = ''] = cls.split('/');
  const fams = [fam];
  if (/^(dnxhd|dnxhr|cfhd|hqx|v210)$/.test(fam)) fams.push('prores');
  const px = Math.max(1, v.width * v.height);
  const other = res === '1080' ? '2160' : '1080';
  const candidates = [cls];
  for (const f of fams)
    for (const r of [res, other])
      for (const d of [depth, depth === '8' ? '10' : '8']) candidates.push(`${f}/${d}/${r}`);
  for (const c of candidates) {
    const e = results[c];
    if (e && e.method)
      return { cls, from: c, scale: (hwaccel.CLASS_PIXELS[c.split('/')[2] ?? ''] ?? NaN) / px, entry: e };
  }
  return null;
}

function pickMethod(ok: readonly RatedMethod[], fps: number): RatedMethod | undefined {
  const comfortable = ok.find((t) => t.fps >= fps * COMFORT);
  if (comfortable) return comfortable;
  let pick: RatedMethod | undefined;
  for (const t of ok) if (!pick || t.fps >= pick.fps * HYSTERESIS) pick = t;
  return pick;
}

export function nativeEstimate(
  record: ProbeRecord | null | undefined,
  v: VideoInfo,
  gpu = true,
): NativeEstimate | null {
  const p = probeEntry(record, v);
  if (!p) return null;
  const fps = v.fps || 30;
  const ok = p.entry.tried
    .filter((t) => t.ok && t.fps > 0 && (gpu || t.method === 'none'))
    .map((t) => ({ method: t.method, fps: t.fps * p.scale * hwaccel.bitrateFactor(t.method, p.entry.bpp, v) }));
  const pick = pickMethod(ok, fps);
  if (!pick) return null;
  return {
    method: pick.method,
    fps: Math.round(pick.fps),
    factor: Math.round((pick.fps / fps) * 100) / 100,
    from: p.from,
  };
}

// Not qsv: it can't fall back.
export function defaultMethod(record: ProbeRecord | null | undefined, gpu = true): string {
  if (!gpu) return 'none';
  const results = record?.results;
  if (!results) return 'auto';
  const count = new Map<string, number>();
  for (const [cls, r] of Object.entries(results)) {
    if (!r.method || !cls.endsWith('/1080')) continue;
    const m = r.method === 'qsv' ? r.tried.find((t) => t.ok && t.method !== 'qsv')?.method : r.method;
    if (m) count.set(m, (count.get(m) ?? 0) + 1);
  }
  const best = [...count].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : 'none';
}

export function builtinSpeed(speeds: SpeedTable | null | undefined, v: VideoInfo): number | null {
  if (!speeds) return null;
  const s = speeds[videoClass(v)];
  return s && s.n > 0 ? s.ratio : null;
}

// VS Code allows only 8-bit 4:2:0 H.264 and VP8 in WebCodecs; 10-bit or 4:2:2 H.264 goes to WebAssembly.
export function webcodecsPlays(v: Pick<VideoInfo, 'codec' | 'pixFmt'> | null | undefined): boolean {
  if (!v) return false;
  if (v.codec === 'vp8') return true;
  return v.codec === 'h264' && /^yuvj?420p$/.test(v.pixFmt || 'yuv420p');
}

// NVIDIA: cuda, scale_cuda converts on the GPU (4K HEVC 10-bit ~40 % of a core vs 115-135 % with dxva2/d3d11va).
export function vendorMethod(hw: HardwareInfo | null | undefined): string {
  if (!hw || !Array.isArray(hw.gpus)) return 'auto';
  const gpus = hw.gpus;
  const v = new Set(gpus.map((g) => g.vendor));
  if (hw.os === 'win32' || hw.os === 'linux') {
    if (v.has('nvidia')) return 'cuda';
    if (hw.os === 'win32' && v.has('intel')) return 'qsv';
    // -hwaccel auto takes dxva2 here: 9-14 fps on the 4K PQ clip where d3d11va kept 30.
    if (hw.os === 'win32' && gpus.length) return 'd3d11va';
  }
  return 'auto';
}

export function nativeMethod(
  record: ProbeRecord | null | undefined,
  v: VideoInfo | null | undefined,
  gpu: boolean | undefined,
  hw?: HardwareInfo | null,
): NativeChoice {
  if (!gpu) return { method: 'none', est: null };
  if (!record || !record.results) return { method: vendorMethod(hw), est: null, guessed: true };
  const est = v ? nativeEstimate(record, v, gpu) : null;
  return { method: est ? est.method : defaultMethod(record, gpu), est };
}

const builtin = (reason: string): Decision => ({ use: 'builtin', method: null, reason });

export function decide(ctx: DecideContext): Decision {
  if (ctx.setting === 'builtin') return builtin('setting: built-in decoder');
  if (ctx.fullRes) return builtin('full resolution asked for (pixel tools)');
  if (!ctx.trusted) return builtin('Restricted Mode');
  if (!ctx.tools) return builtin('ffmpeg not installed');
  if (ctx.failed) return builtin('native ffmpeg failed on this file before');
  // Raw frames cross from the extension host: fine locally and in WSL, too much over SSH.
  if (ctx.remote && ctx.remote !== 'wsl')
    return builtin(`remote window (${ctx.remote}): raw frames would cross the network`);
  const gpu = ctx.gpu !== false;
  const v = ctx.video;
  if (ctx.setting === 'ffmpeg') {
    const n = nativeMethod(ctx.probe, v, gpu, ctx.hw);
    return { use: 'native', method: n.method, guessed: !!n.guessed, reason: 'setting: ffmpeg' };
  }
  if (!v) return builtin('no video stream');
  if (webcodecsPlays(v))
    return builtin(`${v.codec === 'vp8' ? 'VP8' : '8-bit H.264'}: the editor's GPU decoder (WebCodecs)`);
  const { method, est, guessed } = nativeMethod(ctx.probe, v, gpu, ctx.hw);
  if (!est) {
    const why = !gpu
      ? 'gpuDecoding off'
      : !ctx.probe
        ? `GPU test not run yet: ${method === 'auto' ? "ffmpeg's own pick" : `${method} for this GPU`}`
        : `${videoClass(v)} not probed`;
    return { use: 'native', method, guessed: !!guessed, reason: `${videoClass(v)}: ffmpeg (${why})` };
  }
  const cap = transportFps(v, ctx.maxHeight, ctx.transport);
  const fps = Math.min(est.fps, cap);
  const capped =
    cap < est.fps ? `, capped by sending ${Math.min(v.height, ctx.maxHeight || 1080)}p frames to the editor` : '';
  return {
    use: 'native',
    method,
    reason: `${videoClass(v)}: ffmpeg ${method} ~${fps} fps (probe ${est.from}${capped})`,
  };
}

// Real-time samples count as 1: it kept up and may well be faster.
export function recordSpeed(speeds: SpeedTable | null | undefined, sample: SpeedSample, now = Date.now()): SpeedTable {
  const cls = hwaccel.classOf(sample.codec, sample.depth, sample.width, sample.height);
  const ratio = sample.realtime ? Math.max(1, sample.ratio || 1) : sample.ratio;
  if (!positive(ratio)) return speeds || {};
  const all: Record<string, SpeedEntry> = { ...(speeds || {}) };
  const prev = all[cls];
  const r = prev && prev.n > 0 ? prev.ratio * 0.7 + ratio * 0.3 : ratio;
  all[cls] = { ratio: Math.round(r * 1000) / 1000, n: Math.min(1000, (prev ? prev.n : 0) + 1), at: now };
  return all;
}

export function describe(s: StreamLabel): string {
  const px = s.width * s.height;
  const res = px > 2560 * 1440 ? '4K' : px > 1920 * 1088 ? `${s.height}p` : s.height >= 1000 ? '1080p' : `${s.height}p`;
  return `${CODEC_NAMES[s.codec ?? ''] || String(s.codec).toUpperCase()} ${s.depth > 8 ? `${s.depth}-bit ` : ''}${res}`;
}

export function failedBefore(
  list: FailedList | null | undefined,
  file: string,
  st: FileStat | null | undefined,
  build?: string,
  now = Date.now(),
): boolean {
  const e = list && list[file];
  return (
    !!e &&
    !!st &&
    e.size === st.size &&
    e.mtime === st.mtimeMs &&
    now - e.at < FAILED_TTL_MS &&
    (build === undefined || e.build === build)
  );
}

export function addFailed(
  list: FailedList | null | undefined,
  file: string,
  st: FileStat,
  error: unknown,
  now = Date.now(),
  build?: string,
): FailedList {
  const all: Record<string, FailedEntry> = { ...(list || {}) };
  all[file] = {
    size: st.size,
    mtime: st.mtimeMs,
    at: now,
    error: String(error || '').slice(0, 300),
    ...(build === undefined ? {} : { build }),
  };
  const keys = Object.keys(all).sort((a, b) => (all[b]?.at ?? 0) - (all[a]?.at ?? 0));
  for (const k of keys.slice(100)) delete all[k];
  return all;
}
