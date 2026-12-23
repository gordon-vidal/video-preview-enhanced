import type { FilterSet, FilterVideo } from './hwaccel';
import { isHdr } from './transcode_policy';
import type { ToneMapSupport, TranscodeVideo } from './transcode_policy';
import { fpsOr } from './frame-rate';
import { strictVbvArgs } from './strict-vbv';

/** The probed video stream fields the pipeline reads (src/probe.js). */
export interface PipelineVideo extends TranscodeVideo {
  readonly dv?: { readonly profile?: number; readonly compat?: number } | null;
}

export interface EncoderOptions {
  readonly sharp?: boolean;
  readonly firstKeyBits?: number;
}

export interface EncoderFrame {
  readonly pre: string[];
  readonly vf: string;
}

export interface PipelineOptions {
  readonly encoder: string;
  readonly device?: string;
  readonly decodeMethod?: string;
  readonly gpuFilters?: FilterSet | null;
  readonly video: PipelineVideo;
  readonly w: number;
  readonly h: number;
  readonly fps: number;
  readonly maxKbps?: number;
  readonly gopS?: number;
  readonly sharp?: boolean;
  readonly firstKeyBits?: number;
  readonly badTonemap?: ReadonlySet<string>;
}

export type PipelineMode = 'gpu-full' | 'gpu-encode' | 'cpu';

export interface VideoPipeline {
  readonly pre: string[];
  readonly vf: string;
  readonly encArgs: string[];
  readonly mode: PipelineMode;
  readonly tonemap: string | null;
  /** Decoded on NVDEC though the encoder (or the tone-mapper) runs elsewhere. */
  readonly gpuDecode?: true;
}

export interface SeekSource {
  readonly formatName?: string;
  readonly bFrames?: boolean;
}

export interface SeekArgs {
  readonly input: string[];
  readonly vf: string;
}

export interface DirectStreamInput {
  readonly file: string;
  readonly streamIndex?: number;
  readonly startTime?: number;
}

export interface SpsProfileLevel {
  readonly profileIdc: number;
  readonly constraintFlags: number;
  readonly levelIdc: number;
  readonly codecString: string;
}

export interface LabelInput {
  readonly encoder: string;
  readonly mode?: string;
  readonly remote?: boolean;
  readonly w?: number;
  readonly h?: number;
  readonly fps?: number;
  readonly maxKbps?: number;
  readonly hdrTonemap?: boolean;
}

const positive = (n: number | null | undefined): n is number => n != null && n > 0;

export const CPU_ENCODERS: readonly string[] = ['libx264', 'libopenh264'];

export function isGpuEncoder(enc: string | null | undefined): boolean {
  return !!enc && enc !== 'copy' && !CPU_ENCODERS.includes(enc);
}

export const GPU_ENCODERS: readonly string[] = [
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
  'h264_mf',
  'h264_videotoolbox',
  'h264_vaapi',
];

// firstKeyBits: only libx264 honours it (NVENC ignores it, measured). SPS/PPS must not change: the page keeps both.
export function encoderArgs(
  enc: string,
  fps: number,
  maxKbps?: number | null,
  gopS: number | null = 2,
  opts: EncoderOptions | null = {},
): string[] {
  const g = String(Math.max(1, Math.round(fpsOr(fps) * (positive(gopS) ? gopS : 2))));
  const cap = positive(maxKbps) ? Math.round(maxKbps) : 20000;
  const capStr = `${cap}k`;
  const bufStr = `${Math.max(1, Math.round(cap))}k`;
  if (opts?.sharp) return sharpArgs(enc, g);
  const firstKeyBits = opts?.firstKeyBits;
  const first =
    positive(firstKeyBits) && enc === 'libx264'
      ? ['-rc_init_occupancy', String(Math.max(8000, Math.min(Math.round(firstKeyBits), cap * 1000)))]
      : [];
  const strict = strictVbvArgs(enc, maxKbps, g);
  if (strict) return strict;
  switch (enc) {
    case 'h264_nvenc':
      return [
        '-c:v',
        'h264_nvenc',
        '-preset',
        'p4',
        '-tune',
        'll',
        '-rc',
        'vbr',
        '-cq',
        '22',
        '-b:v',
        '0',
        '-maxrate',
        capStr,
        '-bufsize',
        bufStr,
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_qsv':
      return [
        '-c:v',
        'h264_qsv',
        '-preset',
        'veryfast',
        '-global_quality',
        '22',
        '-look_ahead',
        '0',
        '-async_depth',
        '1',
        '-maxrate',
        capStr,
        '-bufsize',
        bufStr,
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_amf':
      return [
        '-c:v',
        'h264_amf',
        '-usage',
        'lowlatency',
        '-quality',
        'speed',
        '-rc',
        'vbr_peak',
        '-b:v',
        capStr,
        '-maxrate',
        capStr,
        '-bufsize',
        bufStr,
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_mf':
      // -hw_encoding 1 prevents Media Foundation from silently falling back to Microsoft's CPU encoder.
      return [
        '-c:v',
        'h264_mf',
        '-hw_encoding',
        '1',
        '-rate_control',
        'quality',
        '-quality',
        '75',
        '-b:v',
        capStr,
        '-maxrate',
        capStr,
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_videotoolbox':
      return [
        '-c:v',
        'h264_videotoolbox',
        '-realtime',
        'true',
        '-b:v',
        capStr,
        '-maxrate',
        capStr,
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_vaapi':
      return [
        '-c:v',
        'h264_vaapi',
        '-qp',
        '22',
        '-maxrate',
        capStr,
        '-bufsize',
        bufStr,
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'libopenh264':
      // No B-frames in OpenH264. 4 slices on 4 threads: ~3x single-thread speed at 1080p.
      return [
        '-c:v',
        'libopenh264',
        '-rc_mode',
        'quality',
        '-b:v',
        positive(maxKbps) ? capStr : '8M',
        '-maxrate',
        capStr,
        '-allow_skip_frames',
        '0',
        '-threads',
        '4',
        '-slices',
        '4',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    default:
      return [
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-crf',
        '22',
        '-maxrate',
        capStr,
        '-bufsize',
        bufStr,
        ...first,
        '-g',
        g,
        '-profile:v',
        'high',
      ];
  }
}

function sharpArgs(enc: string, g: string): string[] {
  switch (enc) {
    case 'h264_nvenc':
      return [
        '-c:v',
        'h264_nvenc',
        '-preset',
        'p4',
        '-tune',
        'hq',
        '-rc',
        'vbr',
        '-cq',
        '13',
        '-b:v',
        '0',
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_qsv':
      return [
        '-c:v',
        'h264_qsv',
        '-preset',
        'medium',
        '-global_quality',
        '14',
        '-look_ahead',
        '0',
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_amf':
      return [
        '-c:v',
        'h264_amf',
        '-usage',
        'transcoding',
        '-quality',
        'quality',
        '-rc',
        'cqp',
        '-qp_i',
        '13',
        '-qp_p',
        '13',
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_mf':
      return [
        '-c:v',
        'h264_mf',
        '-hw_encoding',
        '1',
        '-rate_control',
        'quality',
        '-quality',
        '95',
        '-bf',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    case 'h264_videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-b:v', '100M', '-bf', '0', '-g', g, '-profile:v', 'high'];
    case 'h264_vaapi':
      return ['-c:v', 'h264_vaapi', '-qp', '12', '-bf', '0', '-g', g, '-profile:v', 'high'];
    case 'libopenh264':
      return [
        '-c:v',
        'libopenh264',
        '-rc_mode',
        'quality',
        '-b:v',
        '100M',
        '-allow_skip_frames',
        '0',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
    default:
      return [
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-tune',
        'zerolatency',
        '-crf',
        '11',
        '-g',
        g,
        '-profile:v',
        'high',
      ];
  }
}

export function encoderFrame(enc: string, device?: string): EncoderFrame {
  if (enc === 'h264_vaapi')
    return { pre: ['-vaapi_device', device || '/dev/dri/renderD128'], vf: 'format=nv12,hwupload' };
  if (enc === 'h264_qsv' || enc === 'h264_amf' || enc === 'h264_mf' || enc === 'h264_videotoolbox')
    return { pre: [], vf: 'format=nv12' };
  return { pre: [], vf: 'format=yuv420p' };
}

export function canCudaFullGpu(v: FilterVideo | null | undefined, gpuFilters: FilterSet | null | undefined): boolean {
  if (!v || !gpuFilters || !gpuFilters.has('scale_cuda')) return false;
  if (/^(hevc|av1|vp9)$/.test(v.codec || '') && /^(yuv420p10le|p010le)$/.test(v.pixFmt || '')) return true;
  if (/^(hevc|av1|vp9|h264)$/.test(v.codec || '') && v.pixFmt === 'yuv420p') return true;
  return false;
}

export function canQsvFullGpu(v: FilterVideo | null | undefined, gpuFilters: FilterSet | null | undefined): boolean {
  if (!v || !gpuFilters || !gpuFilters.has('vpp_qsv')) return false;
  return (
    /^(hevc|av1|vp9|h264)$/.test(v.codec || '') && /^(yuv420p|yuv420p10le|nv12|p010le)$/.test(v.pixFmt || 'yuv420p')
  );
}

export function canVaapiFullGpu(v: FilterVideo | null | undefined, gpuFilters: FilterSet | null | undefined): boolean {
  if (!v || !gpuFilters || !gpuFilters.has('scale_vaapi')) return false;
  return (
    /^(hevc|av1|vp9|h264)$/.test(v.codec || '') && /^(yuv420p|yuv420p10le|nv12|p010le)$/.test(v.pixFmt || 'yuv420p')
  );
}

// Stock BtbN LGPL builds have no tonemap_cuda, so NVENC uses the cpu path (or libplacebo when present).
export function toneMapSupport(f: FilterSet | null | undefined, encoder?: string): ToneMapSupport {
  const has = (n: string): boolean => !!f && f.has(n);
  const cpu = has('zscale') && has('tonemap');
  const hw =
    (!encoder || !CPU_ENCODERS.includes(encoder)) &&
    (((!encoder || encoder === 'h264_qsv') && has('vpp_qsv')) ||
      ((!encoder || encoder === 'h264_vaapi') && has('tonemap_vaapi')) ||
      has('libplacebo') ||
      (encoder !== 'h264_vaapi' && has('tonemap_opencl') && has('hwupload') && has('hwdownload')));
  return { cpu, any: cpu || hw };
}

/** The transfer function the HDR source really carries (PQ, or HLG for HLG and Dolby Vision 8.4). */
function hdrTransfer(v: PipelineVideo | null | undefined): string {
  const t = String((v && v.colorTransfer) || '');
  if (/^arib-std-b67$/i.test(t) || (v && v.colorTrc === 18)) return 'arib-std-b67';
  if (!t && v && v.dv && v.dv.compat === 4) return 'arib-std-b67';
  return 'smpte2084';
}

// Explicit BT.2020 input tags so untagged files still convert.
// Only scaled frames come down: copying each 4K frame to RAM cost more than decoding it (a seek: 3.3 s -> 1.9 s).
function cudaDecodeDownload(o: PipelineOptions, fmt: string): EncoderFrame | null {
  const { decodeMethod, gpuFilters, video, w, h, encoder } = o;
  if (!(decodeMethod === 'cuda' || (decodeMethod === 'auto' && encoder === 'h264_nvenc'))) return null;
  if (!canCudaFullGpu(video, gpuFilters) || !gpuFilters?.has('hwdownload')) return null;
  return {
    pre: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
    vf: `scale_cuda=w=${w}:h=${h}:format=${fmt}:interp_algo=bilinear,hwdownload,format=${fmt}`,
  };
}

/** How a stream moved off `encoder` onto the CPU decodes: NVDEC needs no encoder session, so a busy host keeps it. */
export function decodeWithoutSession(encoder: string, decodeMethod: string): string {
  return decodeMethod === 'cuda' || (decodeMethod === 'auto' && encoder === 'h264_nvenc') ? 'cuda' : 'none';
}

function cpuToneMap(v: PipelineVideo, fmt: string): string {
  return (
    `zscale=tin=${hdrTransfer(v)}:min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100,format=gbrpf32le,` +
    `zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=${fmt}`
  );
}

function buildHdrPipeline(
  o: PipelineOptions,
  encArgs: string[],
  isCpu: boolean,
  wantGpuDec: boolean,
): VideoPipeline | null {
  const { encoder, device, decodeMethod, gpuFilters, video, w, h } = o;
  const bad = o.badTonemap || new Set<string>();
  const sup = toneMapSupport(gpuFilters);
  const gf = gpuFilters || new Set<string>();
  if (!isCpu && wantGpuDec) {
    if (
      encoder === 'h264_qsv' &&
      (decodeMethod === 'qsv' || decodeMethod === 'auto') &&
      canQsvFullGpu(video, gpuFilters) &&
      !bad.has('qsv')
    ) {
      return {
        pre: ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv'],
        vf: `vpp_qsv=w=${w}:h=${h}:format=nv12:tonemap=1`,
        encArgs,
        mode: 'gpu-full',
        tonemap: 'qsv',
      };
    }
    if (
      encoder === 'h264_vaapi' &&
      (decodeMethod === 'vaapi' || decodeMethod === 'auto') &&
      canVaapiFullGpu(video, gpuFilters) &&
      gf.has('tonemap_vaapi') &&
      !bad.has('vaapi')
    ) {
      return {
        pre: [
          '-hwaccel',
          'vaapi',
          '-hwaccel_device',
          device || '/dev/dri/renderD128',
          '-hwaccel_output_format',
          'vaapi',
        ],
        vf: `scale_vaapi=w=${w}:h=${h},tonemap_vaapi=format=nv12:p=bt709:t=bt709:m=bt709`,
        encArgs,
        mode: 'gpu-full',
        tonemap: 'vaapi',
      };
    }
  }
  const fr = encoderFrame(encoder, device);
  const fmt = fr.vf.startsWith('format=nv12') ? 'nv12' : 'yuv420p';
  const mode: PipelineMode = isCpu ? 'cpu' : 'gpu-encode';
  const tail = fr.vf.includes('hwupload') ? ',hwupload' : '';
  if (!isCpu && gf.has('libplacebo') && !bad.has('libplacebo')) {
    return {
      pre: fr.pre,
      mode,
      tonemap: 'libplacebo',
      encArgs,
      vf: `libplacebo=w=${w}:h=${h}:tonemapping=bt.2390:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=${fmt}${tail}`,
    };
  }
  // -vaapi_device already is the filter device, so OpenCL (needs its own) only runs beside the other encoders.
  if (
    !isCpu &&
    encoder !== 'h264_vaapi' &&
    gf.has('tonemap_opencl') &&
    gf.has('hwupload') &&
    gf.has('hwdownload') &&
    !bad.has('opencl')
  ) {
    // NVDEC + scale_cuda in front when it can (4K PQ to 1080p, NVENC: 51 -> 70 fps; seeks decode on the GPU too).
    const down = wantGpuDec && !fr.pre.length ? cudaDecodeDownload(o, 'p010le') : null;
    return {
      pre: [...(down ? down.pre : fr.pre), '-init_hw_device', 'opencl=ocl', '-filter_hw_device', 'ocl'],
      mode,
      tonemap: 'opencl',
      encArgs,
      vf:
        `${down ? down.vf : `scale=${w}:${h}:flags=bilinear,format=p010le`},hwupload,` +
        `tonemap_opencl=tonemap=hable:desat=0:t=bt709:m=bt709:p=bt709:format=nv12,` +
        `hwdownload,format=nv12${fmt === 'nv12' ? '' : ',format=yuv420p'}`,
      ...(down ? { gpuDecode: true as const } : {}),
    };
  }
  if (sup.cpu && !bad.has('cpu')) {
    const down = wantGpuDec && !fr.pre.length ? cudaDecodeDownload(o, 'p010le') : null;
    if (down) {
      return {
        pre: down.pre,
        vf: `${down.vf},${cpuToneMap(video, fmt)}${tail}`,
        encArgs,
        mode,
        tonemap: 'cpu',
        gpuDecode: true,
      };
    }
    return {
      pre: fr.pre,
      vf: `scale=${w}:${h}:flags=bilinear,${cpuToneMap(video, fmt)}${tail}`,
      encArgs,
      mode,
      tonemap: 'cpu',
    };
  }
  return null;
}

export function buildVideoPipeline(o: PipelineOptions): VideoPipeline {
  const { encoder, device, decodeMethod, gpuFilters, video, w, h, fps, maxKbps } = o;
  const encArgs = encoderArgs(encoder, fps, maxKbps, o.gopS, { sharp: o.sharp, firstKeyBits: o.firstKeyBits });
  const isCpu = CPU_ENCODERS.includes(encoder);
  const wantGpuDec = !!decodeMethod && decodeMethod !== 'none';

  if (isHdr(video)) {
    const hdr = buildHdrPipeline(o, encArgs, isCpu, wantGpuDec);
    if (hdr) return hdr;
    // No tone-mapping path (policy does not start these): never ship HDR code values as if they were SDR.
    throw new Error('no HDR tone-mapping filter available (needs zscale and tonemap, or a GPU tone-mapper)');
  }

  if (!isCpu && wantGpuDec) {
    if (
      encoder === 'h264_nvenc' &&
      (decodeMethod === 'cuda' || decodeMethod === 'auto') &&
      canCudaFullGpu(video, gpuFilters)
    ) {
      return {
        pre: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
        vf: `scale_cuda=w=${w}:h=${h}:format=nv12:interp_algo=bilinear`,
        encArgs,
        mode: 'gpu-full',
        tonemap: null,
      };
    }
    if (
      encoder === 'h264_qsv' &&
      (decodeMethod === 'qsv' || decodeMethod === 'auto') &&
      canQsvFullGpu(video, gpuFilters)
    ) {
      return {
        pre: ['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv'],
        vf: `vpp_qsv=w=${w}:h=${h}:format=nv12`,
        encArgs,
        mode: 'gpu-full',
        tonemap: null,
      };
    }
    if (
      encoder === 'h264_vaapi' &&
      (decodeMethod === 'vaapi' || decodeMethod === 'auto') &&
      canVaapiFullGpu(video, gpuFilters)
    ) {
      const dev = device || '/dev/dri/renderD128';
      return {
        pre: ['-hwaccel', 'vaapi', '-hwaccel_device', dev, '-hwaccel_output_format', 'vaapi'],
        vf: `scale_vaapi=w=${w}:h=${h}:format=nv12`,
        encArgs,
        mode: 'gpu-full',
        tonemap: null,
      };
    }
    if (encoder === 'h264_videotoolbox' && (decodeMethod === 'videotoolbox' || decodeMethod === 'auto')) {
      return {
        pre: ['-hwaccel', 'videotoolbox'],
        vf: `scale=${w}:${h}:flags=bilinear,format=nv12`,
        encArgs,
        mode: 'gpu-full',
        tonemap: null,
      };
    }
  }

  const fr = encoderFrame(encoder, device);
  // A CPU encoder (NVENC unusable, e.g. a driver older than the ffmpeg's NVENC API) can still decode on NVDEC.
  const down = isCpu && wantGpuDec && !fr.pre.length ? cudaDecodeDownload(o, 'nv12') : null;
  if (down) return { pre: down.pre, vf: `${down.vf},${fr.vf}`, encArgs, mode: 'cpu', tonemap: null, gpuDecode: true };
  return {
    pre: fr.pre,
    vf: `scale=${w}:${h}:flags=bilinear,${fr.vf}`,
    encArgs,
    mode: isCpu ? 'cpu' : 'gpu-encode',
    tonemap: null,
  };
}

// Seek to t + 0.0005 and drop earlier frames after decode: -ss t - 0.0005 decoded a whole GOP for nothing.
export function seekArgs(t: number, { formatName = '', bFrames = false }: SeekSource = {}): SeekArgs {
  if (!(t > 0)) return { input: [], vf: '' };
  // ffmpeg moves the seek 3/23 s back for Matroska with B-frames (dts_heuristic), but its cues are PTS: undo it.
  const margin = /^matroska/.test(formatName) && bFrames ? 3 / 23 : 0;
  const seek = Number((t + 0.0005 + margin).toFixed(6));
  const shift = (seek - Math.max(0, t - 0.0005)).toFixed(6);
  return {
    input: ['-ss', seek.toFixed(6), '-noaccurate_seek'],
    vf: `select='gte(t,-${shift})',setpts=PTS+${shift}/TB`,
  };
}

// -copyts -start_at_zero -avoid_negative_ts disabled: real source PTS must survive B-frame reordering, VFR and seeks.
export function buildDirectStreamArgs({ file, streamIndex = 0, startTime = 0 }: DirectStreamInput): string[] {
  const args = ['-hide_banner', '-nostdin', '-v', 'error'];
  if (startTime > 0) args.push('-ss', Math.max(0, startTime - 0.0005).toFixed(4));
  args.push(
    '-copyts',
    '-start_at_zero',
    '-noautorotate',
    '-protocol_whitelist',
    'file',
    '-i',
    file,
    '-map',
    `0:${streamIndex}`,
    '-c:v',
    'copy',
    '-bsf:v',
    'h264_mp4toannexb',
    '-avoid_negative_ts',
    'disabled',
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-f',
    'mpegts',
    'pipe:1',
  );
  return args;
}

export function defaultCodecLevel(
  w: number | null | undefined,
  h: number | null | undefined,
  fps: number | null | undefined,
): number {
  const mbs = Math.ceil((w || 1920) / 16) * Math.ceil((h || 1080) / 16);
  const mbps = mbs * fpsOr(fps);
  if (mbps > 983040 || mbs > 36864) return 52; // 5.2 (4K60)
  if (mbs > 8704 || mbps > 522240) return 51; // 5.1 (4K30)
  if (mbps > 245760) return 42; // 4.2 (1080p60)
  return 40; // 4.0 (1080p30)
}

export function parseSpsProfileLevel(data: Uint8Array | null | undefined): SpsProfileLevel | null {
  if (!data || data.length < 7) return null;
  const at = (i: number): number => data[i] ?? 0;
  const hex2 = (n: number): string => n.toString(16).padStart(2, '0');
  for (let i = 0; i + 6 < data.length; i++) {
    if (at(i) !== 0 || at(i + 1) !== 0) continue;
    let nalStart = -1;
    if (at(i + 2) === 1) nalStart = i + 3;
    else if (at(i + 2) === 0 && i + 7 < data.length && at(i + 3) === 1) nalStart = i + 4;
    if (nalStart < 0 || nalStart + 3 >= data.length) continue;
    if ((at(nalStart) & 0x1f) === 7) {
      const profileIdc = at(nalStart + 1);
      const constraintFlags = at(nalStart + 2);
      const levelIdc = at(nalStart + 3);
      return {
        profileIdc,
        constraintFlags,
        levelIdc,
        codecString: `avc1.${hex2(profileIdc)}${hex2(constraintFlags)}${hex2(levelIdc)}`,
      };
    }
  }
  return null;
}

export const ENCODER_NAMES: Readonly<Record<string, string>> = {
  copy: 'Direct stream (video copy)',
  h264_nvenc: 'NVIDIA NVENC',
  h264_qsv: 'Intel Quick Sync',
  h264_amf: 'AMD AMF',
  h264_mf: 'Media Foundation GPU',
  h264_videotoolbox: 'Apple VideoToolbox',
  h264_vaapi: 'VA-API GPU',
  libx264: 'CPU (libx264)',
  libopenh264: 'CPU (libopenh264)',
};

export function pipelineLabel(o: LabelInput): string {
  const where = o.remote ? 'on the remote machine' : 'locally';
  const fps = o.fps ? ` ${+Number(o.fps).toFixed(Math.abs(o.fps - Math.round(o.fps)) < 0.01 ? 0 : 2)} fps` : '';
  const dims = o.w && o.h ? `, ${o.w}×${o.h}${fps}` : '';
  if (o.mode === 'direct-stream' || o.encoder === 'copy') {
    return `Direct stream (video copy) ${where} → WebCodecs${dims}, lossless`;
  }
  const enc = ENCODER_NAMES[o.encoder] || o.encoder || 'H.264';
  const stage = o.mode === 'gpu-full' ? `GPU decode → ${enc}` : o.mode === 'gpu-encode' ? `CPU decode → ${enc}` : enc;
  const kbps = o.maxKbps;
  const cap = positive(kbps) ? `, max ${kbps >= 1000 ? `${+(kbps / 1000).toFixed(1)} Mb/s` : `${kbps} kb/s`}` : '';
  const sdr = o.hdrTonemap ? ', HDR → SDR tone-mapped' : '';
  return `Live transcode ${where}: ${stage} → WebCodecs${dims}, 8-bit${sdr}, lossy${cap}`;
}
