// Few ffmpeg processes: starting one costs 0.2-0.7 s and each GPU decoder another 0.1-1 s.
// Runs follow each other: a run beside another would slow both down.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as hwaccel from '../../hwaccel';

export type ClipRes = '1080' | '2160';

/** A bundled test clip (media/probe/). */
export interface BenchClip {
  readonly file: string;
  readonly codec: string;
  readonly pixFmt?: string;
  readonly depth: number;
  readonly res: ClipRes | string;
  readonly frames?: number;
}

/** A clip in a run: `path` is where it lies, else `file`. */
export interface BenchItem extends BenchClip {
  readonly path?: string;
}

export interface BenchTools {
  readonly ffmpeg?: string;
  readonly version?: string;
  readonly gpuFilters?: hwaccel.FilterSet | null;
}

export interface BenchGpu {
  readonly name: string;
  readonly driver?: string;
  readonly vendor?: string;
}

export interface BenchHw extends hwaccel.HwInfo {
  readonly gpus?: readonly BenchGpu[] | null;
  readonly nvidiaDriver?: string | null;
}

/** One method's result on one clip. */
export interface Tried {
  readonly method: string;
  readonly ok: boolean;
  readonly fps: number;
  readonly error?: string;
  readonly psnr?: number;
  readonly fallback?: boolean;
}

// Codecs GPUs most often lack (AV1, then VP9) come last in each resolution: a decoder that fails ends a run.
export const CLIPS: readonly BenchClip[] = [
  { file: 'h264_8_1080.mkv', codec: 'h264', depth: 8, res: '1080', frames: 30 },
  { file: 'hevc_8_1080.mkv', codec: 'hevc', depth: 8, res: '1080', frames: 30 },
  { file: 'hevc_10_1080.mkv', codec: 'hevc', pixFmt: 'yuv420p10le', depth: 10, res: '1080', frames: 30 },
  { file: 'prores_10_1080.mkv', codec: 'prores', depth: 10, res: '1080', frames: 5 },
  { file: 'vp9_8_1080.mkv', codec: 'vp9', depth: 8, res: '1080', frames: 30 },
  { file: 'av1_8_1080.mkv', codec: 'av1', depth: 8, res: '1080', frames: 30 },
  { file: 'h264_8_2160.mkv', codec: 'h264', depth: 8, res: '2160', frames: 15 },
  { file: 'hevc_8_2160.mkv', codec: 'hevc', depth: 8, res: '2160', frames: 15 },
  { file: 'hevc_10_2160.mkv', codec: 'hevc', pixFmt: 'yuv420p10le', depth: 10, res: '2160', frames: 15 },
  { file: 'vp9_8_2160.mkv', codec: 'vp9', depth: 8, res: '2160', frames: 15 },
  { file: 'av1_8_2160.mkv', codec: 'av1', depth: 8, res: '2160', frames: 15 },
];
export const CLIP_FPS = 30;
// The frame compared against software decoding (a predicted frame: broken drivers show there too).
export const CHECK_FRAME = 4;
const CHECK_SIZE = [640, 360] as const;
// Input i reads at CHECK_RATE + i fps: the pixel-format log line can lose its "[... stream i:0]" prefix.
export const CHECK_RATE = 100;
// Green or garbled frames are far below 20 dB; the same picture through another scaler stays above 35 dB.
export const MIN_PSNR = 30;
// The first comfortable method in platform order wins over a faster one further down (GPU frees the CPU, less power).
export const COMFORT_FPS = 60;
// decide.ts wants 2x the frame rate: once a method reaches this, later ones can't change the choice for up to 60 fps.
export const STOP_FPS = 2 * COMFORT_FPS;
// Hysteresis: two methods within a few percent of each other don't swap places from run to run.
export const HYSTERESIS = 1.3;
// The decoder starts with its segment; its first frames take longer.
const SEGMENT_FRAMES: Readonly<Record<string, number | undefined>> = { 1080: 60, 2160: 30 };
export const SKIP_FRAMES = 6;
const CPU_SEGMENTS = 3;
// Part of the fingerprint: a probe that measures differently (3: per-stream GPU scaling) tests again.
const PROBE_VERSION = 3;

export const CHECK_SCALE = `scale=${CHECK_SIZE[0]}:${CHECK_SIZE[1]}:flags=bilinear,format=yuv420p`;
export const FRAME_BYTES = (CHECK_SIZE[0] * CHECK_SIZE[1] * 3) / 2;

export function fingerprint(tools: BenchTools, hw: BenchHw, gpu = true): string {
  const gpus = (hw.gpus || [])
    .map((g) => `${g.name}@${g.driver || ''}`)
    .sort()
    .join(';');
  const text = [
    PROBE_VERSION,
    tools.version || '',
    tools.ffmpeg || '',
    gpus,
    hw.nvidiaDriver || '',
    `${os.platform()} ${os.release()}`,
    gpu ? 'gpu' : 'cpu',
  ].join('|');
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

export function outSize(res: string, maxHeight?: number): [number, number] {
  const [w, h] = res === '2160' ? [3840, 2160] : [1920, 1080];
  let oh = Math.min(h, maxHeight || 1080);
  oh -= oh % 2;
  let ow = Math.round((w * oh) / h);
  ow -= ow % 2;
  return [ow, oh];
}

export function referenceArgs(files: readonly string[], sizes: readonly (readonly [number, number])[]): string[] {
  const args = ['-hide_banner', '-nostdin', '-v', 'error', '-filter_threads', '1'];
  for (const f of files) args.push('-threads', '1', '-i', f);
  files.forEach((_f, i) => {
    const [w = 0, h = 0] = sizes[i] ?? [];
    args.push(
      '-map',
      `${i}:v:0`,
      '-frames:v',
      '1',
      '-vf',
      `select=eq(n\\,${CHECK_FRAME}),${hwaccel.videoFilter('none', w, h)},${CHECK_SCALE}`,
      '-f',
      'rawvideo',
      `pipe:${3 + i}`,
    );
  });
  return args;
}

// Software decoding of the light clips runs 300-1000 fps: longer segments so they last 0.2-0.4 s.
export function segmentOf(clip: BenchClip, method: string): { loops: number; frames: number } {
  const want = (SEGMENT_FRAMES[clip.res] || 60) * (method === 'none' ? CPU_SEGMENTS : 1);
  const loops = Math.max(1, Math.ceil(want / (clip.frames || 30)));
  return { loops, frames: loops * (clip.frames || 30) };
}

export function loopList(dir: string, file: string, loops: number): string {
  const list = path.join(dir, `${path.basename(file).replace(/[^\w.-]/g, '_')}.${loops}.ffconcat`);
  if (!fs.existsSync(list)) {
    // ffconcat quoting: 'path', a ' inside as '\''.
    const line = `file '${path.resolve(file).replace(/\\/g, '/').replace(/'/g, "'\\''")}'\n`;
    fs.writeFileSync(list, `ffconcat version 1.0\n${line.repeat(loops)}`);
  }
  return list;
}

// A concat list, not -stream_loop: a loop seeks back and flushes the decoder (qsv then drops frames and sets up again).
export function runArgs(
  method: string,
  items: readonly BenchItem[],
  size: readonly [number, number],
  listDir?: string | null,
  gpuFilters?: hwaccel.FilterSet | null,
): string[] {
  const [w, h] = size;
  const filters = items.map((it) => hwaccel.gpuFilter(method, gpuFilters, it));
  const args = ['-hide_banner', '-nostdin', '-v', 'verbose'];
  const starts: number[] = [];
  let total = 0;
  items.forEach((it, i) => {
    const { loops, frames } = segmentOf(it, method);
    starts.push(total);
    total += frames;
    const file = it.path || it.file;
    const input = listDir
      ? ['-f', 'concat', '-safe', '0', '-i', loopList(listDir, file, loops)]
      : ['-stream_loop', String(loops - 1), '-i', file];
    args.push('-r', String(CHECK_RATE + i), ...hwaccel.inputArgs(method, filters[i]), ...input);
  });
  const chains = items.map(
    (it, i) =>
      `[${i}:v:0]${hwaccel.videoFilter(method, w, h, filters[i], it.depth)},setsar=1,metadata=mode=add:key=vpe:value=${i}[s${i}]`,
  );
  const pick = starts.map((s) => `eq(n\\,${s + CHECK_FRAME})`).join('+');
  const graph =
    `${chains.join(';')};${items.map((_, i) => `[s${i}]`).join('')}concat=n=${items.length}:v=1:a=0,metadata=mode=print:key=vpe,split=2[out][chk];` +
    `[chk]select=${pick},${CHECK_SCALE}[k]`;
  args.push('-filter_complex', graph, '-map', '[out]', '-f', 'null', '-', '-map', '[k]', '-f', 'rawvideo', 'pipe:3');
  return args;
}

/** Frames per second over the frame times (ms), skipping the decoder's slow start; 0 with too few frames. */
export function segmentSpeed(times: readonly number[]): number {
  const skip = Math.min(SKIP_FRAMES, Math.max(0, times.length - 6));
  const span = (times[times.length - 1] ?? 0) - (times[skip] ?? 0);
  return times.length - skip >= 6 && span > 0 ? ((times.length - 1 - skip) * 1000) / span : 0;
}

export function decodedPerInput(stderr: string | null | undefined): Record<string, { frames: number; errors: number }> {
  const out: Record<string, { frames: number; errors: number }> = {};
  const re = /Input stream #(\d+):\d+ \(video\): \d+ packets read[^;\n]*; (\d+) frames decoded; (\d+) decode errors/g;
  for (const m of (stderr || '').matchAll(re)) out[m[1] ?? ''] = { frames: Number(m[2]), errors: Number(m[3]) };
  return out;
}

/** The first comfortable method in order; a later one only when it beats a slow pick by the hysteresis. */
export function pickMethod<T extends Pick<Tried, 'ok' | 'fps'>>(tried: readonly T[], need = COMFORT_FPS): T | null {
  let best: T | null = null;
  for (const t of tried) {
    if (!t.ok || !(t.fps > 0)) continue;
    if (!best) best = t;
    else if (best.fps < need && t.fps >= best.fps * HYSTERESIS) best = t;
  }
  return best;
}

/** The most telling line of an ffmpeg log, without its [context] prefix. */
export function firstError(stderr: string | null | undefined): string {
  const lines = String(stderr || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const l =
    lines.find((x) => /error|fail|cannot|not supported|unsupported|invalid/i.test(x) && !/ 0 decode errors/.test(x)) ||
    lines[lines.length - 1] ||
    '';
  return l.replace(/^\[[^\]]*\]\s*/g, '').slice(0, 200);
}
