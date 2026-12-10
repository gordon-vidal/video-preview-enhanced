// skip_frame bidir gives wrong pictures: B-frames can be references.
// Hover pictures and runs stay software: GPU start-up costs about as much as one picture or 8 keyframes.
// JPEG: 3-6 KB instead of ~60 KB RGBA, which matters on a remote link's RPC pipe.
import { setTimeout as delay } from 'node:timers/promises';
import { lowerPriority } from './ffmpeg';
import { depthOf, fallbackReason, previewMethods } from './hwaccel';
import { bestEffort } from './best-effort';
import type { HwInfo } from './hwaccel';

/** The output side of an ffmpeg child: its chunks are Buffers. */
export interface ThumbOutput {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
}

/** The parts of a spawned ffmpeg a thumbnail decode uses. */
export interface ThumbProcess {
  readonly pid?: number | undefined;
  readonly stdout: ThumbOutput;
  readonly stderr: ThumbOutput;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

export type ThumbSpawn = (
  command: string,
  args: string[],
  options: { windowsHide: boolean; stdio: ['ignore', 'pipe', 'pipe'] },
) => ThumbProcess;

export type ThumbFormat = 'rgba' | 'jpeg';
export type ThumbMode = 'key' | 'near' | 'exact' | 'run' | 'sweep';

/** A GPU decode for a sweep: the hwaccel method, the stream's bit depth and whether scale_cuda can shrink on the GPU. */
export interface HwChoice {
  readonly method: string;
  readonly depth: number;
  readonly scaleCuda?: boolean;
}

export interface ThumbOptions {
  readonly pass?: boolean;
  readonly from?: number;
  readonly step?: number;
  readonly count?: number;
  readonly hw?: HwChoice;
  /** The page's word on a sweep: false when GPU start-up would cost more than the decode. */
  readonly gpu?: boolean;
}

export interface ThumbTools {
  readonly ffmpeg: string;
  readonly legacy?: boolean;
  readonly gpuFilters?: ReadonlySet<string>;
}

export interface ThumbSource {
  readonly w: number;
  readonly h: number;
  readonly index?: string | number;
  readonly lead?: number;
  readonly start?: number;
}

export interface Picture {
  readonly kt: number;
  readonly data: Buffer;
}

/** What one ffmpeg run gives: the first picture, then `next` (near) or `more` and `end` (run, sweep). */
export interface DecodedThumb {
  readonly kt: number | null;
  readonly w: number;
  readonly h: number;
  readonly data: Buffer;
  readonly next?: Picture;
  readonly more?: Picture[];
  readonly end?: boolean;
  readonly cpu?: number;
}

/** A GPU decode that found no picture: the caller tries software. */
export interface DecodeFailure {
  readonly failed: string;
}

export interface ThumbVideo {
  readonly width?: number;
  readonly height?: number;
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly index?: string | number;
  readonly lead?: number;
  readonly startTime?: number;
  readonly pixFmt?: string;
  readonly codec?: string;
}

/** The parts of a native decoder (src/native.js) a thumbnail needs. */
export interface ThumbDecoder {
  readonly pr?: { readonly video?: ThumbVideo | null } | null;
  readonly file?: string | null;
  readonly tools: ThumbTools;
}

/** The page's thumbnail request, read field by field. */
export interface ThumbRequest {
  readonly t?: unknown;
  readonly w?: unknown;
  readonly h?: unknown;
  readonly mode?: unknown;
  readonly step?: unknown;
  readonly to?: unknown;
  readonly pass?: unknown;
  readonly gpu?: unknown;
}

export interface PagePicture {
  readonly kt: number;
  readonly rel: number | null;
  readonly data: Uint8Array;
}

export interface NativeThumb {
  readonly w: number;
  readonly h: number;
  readonly data: Uint8Array;
  readonly fmt: 'jpeg';
  readonly kt: number | null;
  readonly rel: number | null;
  readonly next?: PagePicture;
  /** 'near' without a second picture: ffmpeg read to the end and found no keyframe after. */
  readonly kn?: null;
  readonly more?: PagePicture[];
  readonly end?: boolean;
  readonly cpu?: number;
  readonly gpu?: string;
}

const MAX_JPEG = 100 * 1024;
const RUN_KEYS = 8;
const SWEEP_MAX = 240;
// CPU of a GPU ffmpeg's device start that -benchmark does not count (measured: d3d12va 0.2-0.25 s, cuda 0.15-0.2 s).
const GPU_START_CPU_MS = 200;
const SURFACE: Readonly<Record<string, string>> = {
  d3d12va: 'd3d12',
  d3d11va: 'd3d11',
  cuda: 'cuda',
  vaapi: 'vaapi',
  videotoolbox: 'videotoolbox_vld',
};

const isMode = (m: unknown): m is Exclude<ThumbMode, 'key'> =>
  m === 'near' || m === 'exact' || m === 'run' || m === 'sweep';
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const sideOk = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0 && x <= 320;

export function fitBox(w: number, h: number, bw: number, bh: number): { w: number; h: number } {
  if (!(w > 0 && h > 0)) return { w: bw, h: bh };
  const s = Math.min(bw / w, bh / h, 1);
  const even = (x: number) => Math.max(2, 2 * Math.round((x * s) / 2));
  return { w: even(w), h: even(h) };
}

export function thumbArgs(
  file: string,
  t: number,
  w: number,
  h: number,
  legacy?: boolean,
  stream: string | number = 'v:0',
  format: ThumbFormat = 'rgba',
  mode: ThumbMode = 'key',
  opts: ThumbOptions = {},
): string[] {
  const sweep = mode === 'sweep';
  const exact = mode === 'exact' || sweep;
  const hw = sweep && opts.hw && SURFACE[opts.hw.method] ? opts.hw : null;
  // Key modes need -noaccurate_seek and passthrough timing, or the keyframe before T is dropped and nothing comes out.
  // -threads 2: ffmpeg's default (~40 threads on 8 cores) next to playback made the desktop stutter.
  // GPU: the skip flags do not apply; the kept frames are selected before the download, so only they are copied.
  const decode = hw
    ? ['-hwaccel', hw.method, '-hwaccel_output_format', String(SURFACE[hw.method])]
    : exact
      ? ['-skip_frame', 'noref', '-skip_loop_filter', 'all', '-flags2', 'fast']
      : ['-skip_frame', 'nokey', '-noaccurate_seek'];
  const shrink =
    hw && hw.scaleCuda
      ? [`scale_cuda=${w}:${h}:format=nv12`, 'hwdownload', 'format=nv12']
      : [
          ...(hw ? ['hwdownload', `format=${hw.depth > 8 ? 'p010le' : 'nv12'}`] : []),
          `scale=${w}:${h}:flags=${exact ? 'fast_bilinear' : 'bilinear'}`,
        ];
  const vf = [...(sweep ? [sweepSelect(opts.from || 0, opts.step || 1)] : []), ...shrink, 'showinfo'].join(',');
  return [
    '-hide_banner',
    '-loglevel',
    'info',
    '-nostats',
    ...(opts.pass ? ['-benchmark'] : []),
    '-copyts',
    '-nostdin',
    '-noautorotate',
    ...decode,
    '-threads',
    opts.pass ? '1' : '2',
    '-ss',
    Math.max(0, sweep ? t - 0.01 : t).toFixed(3),
    '-protocol_whitelist',
    'file',
    '-i',
    file,
    '-filter_threads',
    '1',
    '-map',
    `0:${stream}`,
    '-an',
    '-sn',
    '-dn',
    ...(legacy ? ['-vsync', '0'] : ['-fps_mode', 'passthrough']),
    '-frames:v',
    String(frameCount(mode, opts)),
    '-vf',
    vf,
    ...(format === 'jpeg'
      ? ['-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', '6', '-f', 'image2pipe']
      : ['-f', 'rawvideo', '-pix_fmt', 'rgba']),
    '-',
  ];
}

function frameCount(mode: ThumbMode, opts: ThumbOptions = {}): number {
  if (mode === 'sweep') return Math.max(1, Math.min(SWEEP_MAX, Math.floor(opts.count || 1)));
  return mode === 'run' ? RUN_KEYS : mode === 'near' ? 2 : 1;
}

function sweepSelect(from: number, step: number): string {
  const a = (from - 0.001).toFixed(6);
  const s = step.toFixed(6);
  return `select='gte(t,${a})*(isnan(prev_selected_t)+gte(floor((t-${a})/${s}),floor((prev_selected_t-${a})/${s})+1))'`;
}

function splitPictures(buf: Buffer, jpeg: boolean, size: number): Buffer[] {
  const out: Buffer[] = [];
  if (!jpeg) {
    for (let at = 0; at + size <= buf.length; at += size) out.push(buf.subarray(at, at + size));
    return out;
  }
  let at = 0;
  while (at + 4 <= buf.length && buf[at] === 0xff && buf[at + 1] === 0xd8) {
    // Entropy-coded data stuffs every 0xff, so the first EOI marker ends the picture.
    let end = -1;
    for (let i = at + 2; i + 1 < buf.length; i++)
      if (buf[i] === 0xff && buf[i + 1] === 0xd9) {
        end = i + 2;
        break;
      }
    if (end < 0 || end - at > MAX_JPEG) break;
    out.push(buf.subarray(at, end));
    at = end;
  }
  return out;
}

const isFailure = (r: DecodedThumb | DecodeFailure): r is DecodeFailure => 'failed' in r;

export interface ThumbHost {
  decodeThumb(
    tools: ThumbTools,
    file: string,
    src: ThumbSource,
    t: number,
    bw: number,
    bh: number,
    log?: (m: string) => void,
    signal?: AbortSignal,
    format?: ThumbFormat,
    mode?: ThumbMode,
    opts?: ThumbOptions,
  ): Promise<DecodedThumb | DecodeFailure | null>;
  thumbArgs: typeof thumbArgs;
  fitBox: typeof fitBox;
  nativeThumb(
    decoder: ThumbDecoder,
    request: ThumbRequest,
    log?: (m: string) => void,
    signal?: AbortSignal,
    hw?: HwInfo | null,
  ): Promise<NativeThumb | null> | null;
}

/** Thumbnail decodes that start ffmpeg with `spawn`; GPU methods that failed are remembered per host and tool set. */
export function createThumbHost(spawn: ThumbSpawn): ThumbHost {
  const failedGpu = new WeakMap<object, Set<string>>();

  function decodeThumb(
    tools: ThumbTools,
    file: string,
    src: ThumbSource,
    t: number,
    bw: number,
    bh: number,
    log?: (m: string) => void,
    signal?: AbortSignal,
    format: ThumbFormat = 'rgba',
    mode: ThumbMode = 'key',
    opts: ThumbOptions = {},
  ): Promise<DecodedThumb | DecodeFailure | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const { w, h } = fitBox(src.w, src.h, bw, bh);
    const jpeg = format === 'jpeg';
    const count = frameCount(mode, opts);
    const args = mode === 'sweep' ? { ...opts, from: t + (src.start || 0) } : opts;
    const max = jpeg ? count * MAX_JPEG : count * w * h * 4;
    return new Promise((resolve) => {
      const proc = lowerPriority(
        spawn(tools.ffmpeg, thumbArgs(file, t + (src.lead || 0), w, h, tools.legacy, src.index, format, mode, args), {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      );
      const parts: Buffer[] = [];
      let got = 0;
      let err = '';
      const times: number[] = [];
      let settled = false;
      const timer = new AbortController();
      const finish = (result: DecodedThumb | DecodeFailure | null): void => {
        if (settled) return;
        settled = true;
        timer.abort();
        signal?.removeEventListener('abort', cancel);
        parts.length = 0;
        resolve(result);
      };
      const cancel = (): void => {
        if (settled) return;
        // A replaced page can release its job before the child emits close.
        finish(null);
        bestEffort(() => proc.kill('SIGKILL'));
      };
      delay(mode === 'sweep' ? 30e3 : mode === 'run' ? 20e3 : 8000, undefined, { signal: timer.signal }).then(
        () => {
          if (opts.hw) finish({ failed: 'timed out' });
          cancel();
        },
        () => {},
      );
      signal?.addEventListener('abort', cancel, { once: true });
      proc.stdout.on('data', (d: Buffer) => {
        if (settled || got > max) return;
        // Keep one overflow byte so an oversized picture cannot be mistaken for a complete one.
        const part = d.subarray(0, max + 1 - got);
        parts.push(part);
        got += part.length;
      });
      proc.stderr.on('data', (d: Buffer) => {
        if (settled) return;
        err = (err + String(d)).slice(-8192);
        // showinfo prints one line per frame that reached the filter, numbered from 0.
        const re = /Parsed_showinfo_[^\r\n]*\bn:\s*(\d+)[^\r\n]*\bpts_time:\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?=\s)/gi;
        for (let m = re.exec(err); m; m = re.exec(err)) {
          const n = Number(m[1]);
          if (n === times.length && n < count) times.push(Number(m[2]));
        }
      });
      proc.on('error', (e: Error) => {
        if (log && !signal?.aborted) log(`thumb ffmpeg: ${e.message}`);
        finish(opts.hw ? { failed: e.message } : null);
      });
      proc.on('close', () => {
        if (settled) return;
        const pics = got > max ? [] : splitPictures(Buffer.concat(parts, got), jpeg, w * h * 4);
        const first = pics[0];
        if (!first) {
          if (opts.hw) {
            finish({ failed: fallbackReason(err) || err.trim().split(/\r?\n/).pop() || 'no picture' });
            return;
          }
          if (log && err) log(`thumb at ${t.toFixed(2)} s: ${err.trim().slice(0, 300)}`);
          finish(null);
          return;
        }
        const t0 = times[0];
        const kt = finite(t0) ? t0 : null;
        const b = /bench: utime=([\d.]+)s stime=([\d.]+)s/.exec(err);
        const cpu = b
          ? { cpu: Math.round((Number(b[1]) + Number(b[2])) * 1000 + (opts.hw ? GPU_START_CPU_MS : 0)) }
          : {};
        if (mode === 'run' || mode === 'sweep') {
          const more: Picture[] = [];
          for (let i = 1; i < pics.length; i++) {
            const ti = times[i];
            const pic = pics[i];
            if (!finite(ti) || !pic) break;
            more.push({ kt: ti, data: Buffer.from(pic) });
          }
          finish({ kt, w, h, data: Buffer.from(first), more, end: pics.length < count, ...cpu });
          return;
        }
        const t1 = times[1];
        const second = pics[1];
        const next = second && finite(t1) ? { kt: t1, data: Buffer.from(second) } : undefined;
        finish({ kt, w, h, data: Buffer.from(first), ...(next ? { next } : {}), ...cpu });
      });
    });
  }

  function nativeThumb(
    decoder: ThumbDecoder,
    request: ThumbRequest,
    log?: (m: string) => void,
    signal?: AbortSignal,
    hw: HwInfo | null = null,
  ): Promise<NativeThumb | null> | null {
    const v = decoder.pr?.video;
    const { t, w, h, step, to } = request;
    const mode: ThumbMode = isMode(request.mode) ? request.mode : 'key';
    if (!v || !decoder.file || !finite(t) || !sideOk(w) || !sideOk(h)) return null;
    const sweep = mode === 'sweep';
    if (sweep && !(finite(step) && step > 0 && finite(to) && to > t)) return null;
    const src: ThumbSource = {
      w: v.sourceWidth || v.width || 0,
      h: v.sourceHeight || v.height || 0,
      index: v.index,
      lead: v.lead,
      start: finite(v.startTime) ? v.startTime : 0,
    };
    const rel = (kt: number | null): number | null => (finite(kt) && finite(v.startTime) ? kt - v.startTime : null);
    const opts: ThumbOptions = {
      pass: !!request.pass,
      ...(sweep && finite(step) && finite(to)
        ? { step, count: Math.ceil((to - t) / step - 1e-9), gpu: request.gpu !== false }
        : {}),
    };
    return decodeWith(decoder.tools, decoder.file, v, src, rel, { t, w, h }, mode, opts, log, signal, hw);
  }

  async function decodeWith(
    tools: ThumbTools,
    file: string,
    v: ThumbVideo,
    src: ThumbSource,
    rel: (kt: number | null) => number | null,
    { t, w, h }: { t: number; w: number; h: number },
    mode: ThumbMode,
    opts: ThumbOptions,
    log: ((m: string) => void) | undefined,
    signal: AbortSignal | undefined,
    hw: HwInfo | null,
  ): Promise<NativeThumb | null> {
    const depth = depthOf(v.pixFmt, v.codec);
    const keyOf = (m: string) => `${m}|${v.codec || ''}|${depth}`;
    // The page marks short sweeps that start close to a keyframe gpu: false (start-up would cost more than the decode).
    const method =
      mode === 'sweep' && opts.pass && opts.gpu !== false
        ? previewMethods(hw).find((m) => !failedGpu.get(tools)?.has(keyOf(m)))
        : undefined;
    const decode = (o: ThumbOptions) => decodeThumb(tools, file, src, t, w, h, log, signal, 'jpeg', mode, o);
    let r: DecodedThumb | DecodeFailure | null;
    let gpu: string | undefined;
    if (method) {
      r = await decode({
        ...opts,
        hw: { method, depth, scaleCuda: method === 'cuda' && !!tools.gpuFilters?.has('scale_cuda') },
      });
      if (r && isFailure(r)) {
        const why = r.failed;
        r = await decode(opts);
        // Software found pictures where the GPU found none: the method does not work here (not an empty stretch).
        if (r) {
          const failed = failedGpu.get(tools) || new Set<string>();
          failedGpu.set(tools, failed);
          failed.add(keyOf(method));
          if (log)
            log(
              `seek-bar previews: GPU decoding with ${method} failed (${why}); software for ${v.codec || 'this codec'} from now on`,
            );
        }
      } else if (r) gpu = method;
    } else r = await decode(opts);
    if (!r || isFailure(r)) return null;
    const extra = { ...(finite(r.cpu) ? { cpu: r.cpu } : {}), ...(gpu ? { gpu } : {}) };
    if (mode === 'run' || mode === 'sweep') {
      const more = (r.more || []).map((x) => ({ kt: x.kt, rel: rel(x.kt), data: new Uint8Array(x.data) }));
      return {
        w: r.w,
        h: r.h,
        data: new Uint8Array(r.data),
        fmt: 'jpeg',
        kt: r.kt,
        rel: rel(r.kt),
        more,
        end: r.end,
        ...extra,
      };
    }
    const next = r.next ? { kt: r.next.kt, rel: rel(r.next.kt), data: new Uint8Array(r.next.data) } : undefined;
    const last = mode === 'near' && !next ? { kn: null } : {};
    return {
      w: r.w,
      h: r.h,
      data: new Uint8Array(r.data),
      fmt: 'jpeg',
      kt: r.kt,
      rel: rel(r.kt),
      ...(next ? { next } : last),
      ...extra,
    };
  }

  return { decodeThumb, thumbArgs, fitBox, nativeThumb };
}
