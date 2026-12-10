import * as path from 'node:path';
import { inputArgs } from './ffmpeg';
import type { FfmpegInput } from './ffmpeg';

/** An ffprobe stream entry, as far as clip export reads it. */
export interface ClipStream {
  readonly index: number;
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly disposition?: { readonly attached_pic?: number | boolean };
}

export interface ClipStreams<S extends ClipStream = ClipStream> {
  video: S | undefined;
  audio: S[];
  subtitles: S[];
}

/** An A-B range in player time; `early` is how far before a frame's PTS the player shows it. */
export interface ClipRange {
  readonly a: number;
  readonly b: number;
  readonly early: number;
}

/** One video frame from ffprobe: source PTS and duration in seconds. */
export interface ClipFrame {
  readonly t: number;
  readonly duration: number;
}

export interface FrameSelection {
  first: number;
  last: number;
  start: number;
  end: number;
  startDelta: number;
  endDelta: number;
}

export interface CopyOptions {
  readonly video: number;
  readonly streams: readonly number[];
  readonly start: number;
  readonly seek?: number;
  readonly duration: number;
  readonly exact?: boolean;
  readonly attachments?: boolean;
  readonly audio?: readonly Pick<ClipStream, 'codec_name'>[];
  readonly subtitles?: readonly Pick<ClipStream, 'index'>[];
}

const movInputs = new Set(['.mp4', '.mov', '.m4v']);
const fallbackMuxers = new Map([
  ['webm', '.webm'],
  ['avi', '.avi'],
  ['asf', '.wmv'],
  ['mxf', '.mxf'],
  ['mpegts', '.ts'],
  ['mpeg', '.mpg'],
  ['flv', '.flv'],
  ['ogg', '.ogv'],
]);

export function containerFor(file: string, format: string): string {
  const ext = path.extname(file).toLowerCase();
  const formats = format.split(',');
  if (formats.includes('mov') && movInputs.has(ext)) return ext === '.mov' ? '.mov' : '.mp4';
  return '.mp4';
}

export function fallbackFor(file: string, format: string): string | undefined {
  const ext = path.extname(file).toLowerCase();
  // The two demuxers share a format name, but the muxers accept different codecs.
  if (format.includes('matroska')) return ext === '.webm' ? '.webm' : '.mkv';
  return fallbackMuxers.get(format.split(',')[0] ?? '');
}

export function streamsForClip<S extends ClipStream>(streams: readonly S[]): ClipStreams<S> {
  return {
    video: streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic),
    audio: streams.filter((s) => s.codec_type === 'audio'),
    subtitles: streams.filter((s) => s.codec_type === 'subtitle'),
  };
}

export function validRange(r: Partial<ClipRange> | null | undefined): boolean {
  return (
    !!r &&
    Number.isFinite(r.a) &&
    Number.isFinite(r.b) &&
    (r.a ?? NaN) <= (r.b ?? NaN) &&
    Number.isFinite(r.early) &&
    (r.early ?? NaN) >= 0 &&
    (r.early ?? NaN) <= 1
  );
}

// ffprobe gives source PTS; the player measures time from the first video presentation.
export function selectRange(
  range: ClipRange,
  frames: readonly ClipFrame[],
  videoStart: number,
  tick: number,
  videoEnd: number,
): FrameSelection {
  const { a, b, early } = range;
  if (a < -tick / 2 || b + videoStart >= videoEnd) {
    throw new Error('the mapped range falls outside the video');
  }
  // Include rounding of a source timestamp delivered through a microsecond webview clock.
  const eps = Math.max(0.000002, tick / 2);
  const target = (t: number): number => {
    let i = frames.length - 1;
    while (i >= 0 && !((frames[i]?.t ?? NaN) <= videoStart + t + early + eps)) i--;
    return i;
  };
  const first = target(a),
    last = target(b);
  const head = frames[first];
  const tail = frames[last];
  if (first < 0 || last < first || !head || !tail) throw new Error('could not find the marked video frames');
  const start = head.t;
  const end = frames[last + 1]?.t ?? tail.t + tail.duration;
  if (!(end > tail.t) || b + videoStart >= end + eps) {
    throw new Error('could not determine the end of the last marked frame');
  }
  return { first, last, start, end, startDelta: start - videoStart - a, endDelta: tail.t - videoStart - b };
}

export const seconds = (value: number): string => value.toFixed(6);

export function copyArgs(file: FfmpegInput, output: string, options: CopyOptions): string[] {
  const { video, streams, start, seek = start, duration, exact, attachments, audio = [], subtitles = [] } = options;
  const args = ['-v', 'error', '-xerror', '-nostdin', '-n'];
  // FFmpeg's input seek is relative to format start. Copy keeps the decode preroll.
  if (seek > 0) args.push('-ss', seconds(seek));
  if (exact && seek !== start) args.push('-itsoffset', seconds(seek - start));
  args.push(...inputArgs(file));
  if (exact && subtitles.length) {
    // Subtitle demux seeking can miss a cue that started before the video preroll.
    args.push('-itsoffset', seconds(-start), '-vn', '-an', ...inputArgs(file));
  }
  for (const index of [video, ...streams]) {
    args.push('-map', `${exact && subtitles.some((s) => s.index === index) ? 1 : 0}:${index}`);
  }
  if (attachments) args.push('-map', '0:t?');
  args.push('-map_chapters', '-1', '-c', 'copy', '-t', seconds(duration));
  if (exact) {
    if (subtitles.length) {
      const end = seconds(duration);
      // Clip before MOV muxing to keep the cue data and prevent an edit from moving later cues.
      args.push(
        '-bsf:s',
        String.raw`noise=amount=0:drop=lte(pts+duration\,0)+gte(pts*tb\,${end}),` +
          String.raw`setts=pts=max(PTS\,0):dts=max(DTS\,0):duration=min(PTS+DURATION\,${end}/TB)-max(PTS\,0)`,
      );
    }
    audio.forEach((track, i) => {
      const codec = track.codec_name;
      if (codec !== undefined && /^pcm_(?:[su]\d+(?:le|be)?|f(?:32|64)(?:le|be))$/.test(codec)) {
        // MOV readers decode a whole PCM packet across the edit boundary: keep PCM, cut the samples before muxing.
        args.push(`-c:a:${i}`, codec, `-filter:a:${i}`, `atrim=start=0:end=${seconds(duration)}`);
      }
    });
    args.push(
      '-avoid_negative_ts',
      'disabled',
      '-use_editlist',
      '1',
      '-movie_timescale',
      '1000000',
      '-movflags',
      '+faststart',
      '-write_tmcd',
      '0',
    );
  } else args.push('-avoid_negative_ts', 'make_zero');
  return [...args, output];
}
