/** The machine's GPUs and OS, as src/hardware.js reports them. */
export interface HwInfo {
  readonly os?: string;
  readonly vaapi?: boolean;
  readonly gpus?: readonly { readonly vendor?: string }[] | null;
}

/** The probed video stream fields the GPU filter choice reads. */
export interface FilterVideo {
  readonly codec?: string;
  readonly pixFmt?: string;
}

export interface BitrateVideo {
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly bitRate?: number;
}

/** A multi-stream decode test: the decoder's name and the stream's frame rate pick its lines out of the log. */
export interface MultiStream {
  readonly codec: string;
  readonly rate: number;
}

export interface FallbackCheck {
  readonly hw: boolean;
  readonly pixFmt: string;
  readonly reason: string;
}

export type FilterSet = ReadonlySet<string>;

const vendorsOf = (hw: HwInfo): Set<string | undefined> => new Set((hw.gpus || []).map((g) => g.vendor));

export function methodOrder(hw: HwInfo): string[] {
  const v = vendorsOf(hw);
  const list: string[] = [];
  if (hw.os === 'win32') {
    list.push('d3d11va');
    if (v.has('intel')) list.push('qsv');
    if (v.has('nvidia')) list.push('cuda');
    list.push('dxva2');
  } else if (hw.os === 'linux') {
    if (hw.vaapi) list.push('vaapi');
    if (v.has('nvidia')) list.push('cuda');
  } else if (hw.os === 'darwin') {
    list.push('videotoolbox');
  }
  list.push('none');
  return list;
}

// Not playback's order: measured by CPU time, d3d11va's copies cost several times d3d12va's or cuda's, so it goes last.
export function previewMethods(hw: HwInfo | null | undefined): string[] {
  if (!hw) return [];
  const v = vendorsOf(hw);
  if (hw.os === 'win32') return ['d3d12va', ...(v.has('nvidia') ? ['cuda'] : []), 'd3d11va'];
  if (hw.os === 'linux') return [...(hw.vaapi ? ['vaapi'] : []), ...(v.has('nvidia') ? ['cuda'] : [])];
  if (hw.os === 'darwin') return ['videotoolbox'];
  return [];
}

export function methodMayDecode(method: string, codec: string | undefined): boolean {
  if (method === 'none' || method === 'auto') return true;
  if (codec === 'prores') return method === 'videotoolbox';
  return true;
}

export function inputArgs(method: string | null | undefined, filter?: string): string[] {
  if (!method || method === 'none') return [];
  // Keep hardware surfaces until the filter runs (QSV also needs an explicit download).
  if (method === 'qsv' || filter) return ['-hwaccel', method, '-hwaccel_output_format', method];
  return ['-hwaccel', method];
}

export function gpuFilter(method: string, filters?: FilterSet | null, v?: FilterVideo | null): string {
  if (method === 'qsv') return !filters || filters.has('vpp_qsv') ? 'vpp_qsv' : '';
  const codec = v?.codec ?? '';
  const pixFmt = v?.pixFmt ?? '';
  // 8-bit NV12 is only split and scaled (4K VP9 8-bit: 58 % -> 30 % of a core); full-range (yuvj) keeps the CPU path.
  if (
    method === 'cuda' &&
    filters?.has('scale_cuda') &&
    v &&
    ((/^(hevc|av1|vp9)$/.test(codec) && /^(yuv420p10le|p010le)$/.test(pixFmt)) ||
      (/^(hevc|av1|vp9|h264)$/.test(codec) && pixFmt === 'yuv420p'))
  )
    return 'scale_cuda';
  return '';
}

export function videoFilter(
  method: string,
  w: number,
  h: number,
  filter = gpuFilter(method),
  depth = 8,
  out = 'yuv420p',
): string {
  const download = method === 'qsv' ? `hwdownload,format=${depth > 8 ? 'p010le' : 'nv12'},` : '';
  if (out !== 'yuv420p') return `${download}scale=${w}:${h}:flags=bilinear,format=${out}`;
  if (filter === 'scale_cuda')
    return `scale_cuda=w=${w}:h=${h}:format=yuv420p:interp_algo=bilinear,hwdownload,format=yuv420p`;
  if (filter === 'vpp_qsv') return `vpp_qsv=w=${w}:h=${h}:format=nv12,hwdownload,format=nv12,format=yuv420p`;
  return `${download}scale=${w}:${h}:flags=bilinear,format=yuv420p`;
}

// ffmpeg logs this when a hwaccel can't be used: it falls back to software, or device creation fails.
const FALLBACK_RE =
  /Failed setup for format|hwaccel initiali[sz]ation returned error|Your platform doesn't support hardware accelerated|hardware accelerated \S+ decoding is not supported|Failed to get hw|No device available for decoder|Device creation failed|Could not dynamically load|Cannot load \S+\.(dll|so)|unsupported (profile|pixel format|codec)|not supported by the (hardware|decoder)|Error initializing the hwaccel/i;
// Software decoders output planar YUV; hwaccel downloads arrive as nv12/p010/p016 (or stay on the GPU: d3d11, qsv, cuda…).
const SOFT_FMT_RE = /^(yuv|yuvj|gbr|gray)/;

// The "[graph ... input from stream i:0]" prefix can be missing when another thread logged half a line just before.
export function inputPixFmt(stderr: string | null | undefined, rate?: number): string {
  const re =
    rate === undefined
      ? /graph [^\n]*input from stream[^\n]*?pixfmt:(\w+)/
      : new RegExp(`pixfmt:(\\w+) [^\\n]*?fr:${Number(rate)}/1\\b`);
  const m = re.exec(stderr || '');
  return m?.[1] ?? '';
}

const reasonOf = (l: string): string =>
  l
    .replace(/^\[[^\]]*\]\s*/g, '')
    .trim()
    .slice(0, 200);

// CUDA downloads 4:4:4 as yuv444p, which looks like software output: trust it when nothing failed.
const looksSoftware = (method: string, pixFmt: string): boolean =>
  SOFT_FMT_RE.test(pixFmt) && !(method === 'cuda' && /^yuv444/.test(pixFmt));

// ffmpeg falls back to software quietly (exit code 0) when the GPU can't decode a profile.
export function checkFallback(
  method: string | null | undefined,
  stderr: string | null | undefined,
  multi?: MultiStream | null,
): FallbackCheck {
  const pixFmt = inputPixFmt(stderr, multi ? multi.rate : undefined);
  if (!method || method === 'none') return { hw: false, pixFmt, reason: 'software' };
  const lines = String(stderr || '').split(/\r?\n/);
  const why = multi ? '' : fallbackReason(stderr);
  if (why) return { hw: false, pixFmt, reason: why };
  if (multi && pixFmt && SOFT_FMT_RE.test(pixFmt)) {
    // Log lines of a decoder start with its name: "[av1 @ 0000...] Failed setup for format dxva2_vld".
    const line =
      lines.find((l) => FALLBACK_RE.test(l) && l.startsWith(`[${multi.codec} @`)) ||
      lines.find((l) => FALLBACK_RE.test(l));
    if (line && looksSoftware(method, pixFmt)) return { hw: false, pixFmt, reason: reasonOf(line) };
  }
  if (pixFmt && looksSoftware(method, pixFmt)) {
    return { hw: false, pixFmt, reason: `frames arrived as ${pixFmt} (software decoding)` };
  }
  if (!pixFmt) return { hw: false, pixFmt, reason: 'no frame was decoded' };
  return { hw: true, pixFmt, reason: '' };
}

export function fallbackReason(stderr: string | null | undefined): string {
  const err = FALLBACK_RE.exec(stderr || '');
  if (!err) return '';
  const line =
    String(stderr)
      .split(/\r?\n/)
      .find((l) => l.includes(err[0])) || err[0];
  return reasonOf(line);
}

export function psnr(a: ArrayLike<number> | null | undefined, b: ArrayLike<number> | null | undefined): number {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let se = 0;
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    se += d * d;
  }
  if (se === 0) return Infinity;
  return 10 * Math.log10((255 * 255) / (se / a.length));
}

export function depthOf(pixFmt: string | null | undefined, codec: string | null | undefined): number {
  if (/prores/.test(codec || '')) return 10;
  return /p(9|10|12|14|16)/.test(pixFmt || '') || /^(p010|p016|p210|p410|y210|y410)/.test(pixFmt || '') ? 10 : 8;
}

export function classOf(codec: string | null | undefined, depth: number, width: number, height: number): string {
  const fam = codec && /^(h264|hevc|av1|vp9|vp8|prores)$/.test(codec) ? codec : String(codec || 'other');
  const res = width * height > 2560 * 1440 ? '2160' : '1080';
  return `${fam}/${depth > 8 ? 10 : 8}/${res}`;
}

export const CLASS_PIXELS: Readonly<Record<string, number | undefined>> = { 1080: 1920 * 1080, 2160: 3840 * 2160 };

// Software fps fall ~ (file bpp / clip bpp)^-0.4, GPU fps stay within 15 % (measured: test/perf/bitrate_model.js).
// CPU_MARGIN: the CPU estimate is the one that must not be too optimistic.
const BPP_EXPONENT = 0.4;
const CPU_MARGIN = 0.85;
// A file whose bit rate ffprobe doesn't report: about a 12 Mb/s 4K or 5 Mb/s 1080p file.
export const TYPICAL_BPP = 0.06;

export function videoBpp(v: BitrateVideo): number {
  const px = (v.width || 0) * (v.height || 0) * (v.fps || 30);
  const bitRate = v.bitRate ?? 0;
  return bitRate > 0 && px > 0 ? bitRate / px : TYPICAL_BPP;
}

export function bitrateFactor(method: string, clipBpp: number | null | undefined, v: BitrateVideo): number {
  if (method !== 'none' || !(clipBpp != null && clipBpp > 0)) return 1;
  return CPU_MARGIN * Math.min(1, (videoBpp(v) / clipBpp) ** -BPP_EXPONENT);
}
