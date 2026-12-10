import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { inputArgs, isPlaylistFile, run as runTool } from './ffmpeg';
import { trimMovie } from './clipmovie';
import { streamsForClip, validRange, selectRange, copyArgs, seconds } from './cliprange';
import type { ClipFrame, ClipRange, ClipStream, FrameSelection } from './cliprange';
import { messageOf } from './activation/errors';

const TIMEOUT = 600000;
const PROBE_MARGIN = 2;

export interface ClipTools {
  readonly ffmpeg: string;
  readonly ffprobe: string;
  readonly legacy?: boolean | undefined;
}

export interface ProbeStream extends ClipStream {
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly time_base: string;
  readonly start_time?: string;
  readonly duration?: string;
  readonly sample_rate?: string;
}

interface ProbeFormat {
  readonly format_name: string;
  readonly start_time?: string;
  readonly duration?: string;
}

interface ProbeFrame {
  readonly best_effort_timestamp_time?: string;
  readonly duration_time?: string;
  readonly pkt_duration_time?: string;
  readonly key_frame?: number;
  readonly nb_samples?: number | string;
}

interface ProbePacket {
  readonly pts_time?: string;
  readonly duration_time?: string;
  readonly size?: string;
  readonly flags: string;
  readonly data_hash?: string;
}

export interface ProbedFrame extends ClipFrame {
  readonly key: boolean;
}

/** An A-B range from the page; `native` when it was marked or mapped with native playback or Live transcode. */
export type ExportRange = Partial<ClipRange> & { readonly native?: unknown };

export interface ClipSource extends FrameSelection {
  readonly frames: readonly ProbedFrame[];
  readonly begin: number;
  readonly origin: number;
  readonly tick: number;
  readonly video: ProbeStream;
  readonly audio: readonly ProbeStream[];
  readonly subtitles: readonly ProbeStream[];
  readonly format: string;
}

export interface ClipOptions {
  readonly exact: boolean;
  readonly dropAudio?: boolean | undefined;
  readonly dropSubtitles?: boolean | undefined;
}

export interface ClipResult {
  readonly startDelta: number;
  readonly endDelta: number;
  readonly missing: number;
}

class ClipVideoError extends Error {}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Clip export lost track of ${what}`);
  return value;
}

function findLastIndex<T>(items: readonly T[], test: (item: T, index: number) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item !== undefined && test(item, i)) return i;
  }
  return -1;
}

async function run(cmd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const r = await runTool(cmd, args, TIMEOUT, signal);
  signal?.throwIfAborted();
  if (r.code !== 0 || r.stderr.trim()) {
    throw new Error(r.stderr.trim().split(/\r?\n/).slice(0, 3).join(' ') || 'Native ffmpeg did not complete');
  }
  return r.stdout;
}

async function probe<T>(tools: ClipTools, file: string, args: readonly string[], signal?: AbortSignal): Promise<T> {
  const json = await run(tools.ffprobe, ['-v', 'error', ...args, '-of', 'json', ...inputArgs(file)], signal);
  return JSON.parse(json) as T;
}

async function videoFrames(
  tools: ClipTools,
  file: string,
  index: number,
  interval: string | null,
  signal?: AbortSignal,
): Promise<ProbedFrame[]> {
  const args = [
    '-select_streams',
    String(index),
    '-show_frames',
    '-show_entries',
    'frame=best_effort_timestamp_time,duration_time,pkt_duration_time,key_frame',
  ];
  if (interval) args.push('-read_intervals', interval);
  const data = await probe<{ readonly frames?: readonly ProbeFrame[] }>(tools, file, args, signal);
  return (data.frames || [])
    .map((f) => ({
      t: Number(f.best_effort_timestamp_time),
      duration: Number(f.duration_time ?? f.pkt_duration_time),
      key: f.key_frame === 1,
    }))
    .filter((f) => Number.isFinite(f.t));
}

function streamTick(stream: Pick<ProbeStream, 'time_base'>): number {
  const [num, den] = stream.time_base.split('/').map(Number);
  return (num ?? NaN) / (den ?? NaN);
}

const isRange = (range: ExportRange | null | undefined): range is ExportRange & ClipRange => validRange(range);

export async function inspectSource(
  tools: ClipTools,
  file: string,
  range: ExportRange | null | undefined,
  signal?: AbortSignal,
): Promise<ClipSource> {
  if (!isRange(range)) throw new Error('Set an A-B loop first with A and B');
  if (range.native) {
    throw new Error(
      'Exact clip export is unavailable for ranges marked or mapped with native playback or Live transcode. ' +
        'Switch to a built-in decoder (or turn off Live transcode) and set A and B again.',
    );
  }
  if (
    !path.isAbsolute(file) ||
    /^[/\\]{2}/.test(file) ||
    !(await fs.stat(file)).isFile() ||
    (await isPlaylistFile(file))
  ) {
    throw new Error('Clip export requires a regular video file on this host');
  }
  const { streams, format } = await probe<{ readonly streams: readonly ProbeStream[]; readonly format: ProbeFormat }>(
    tools,
    file,
    ['-show_streams', '-show_format'],
    signal,
  );
  const { video, audio, subtitles } = streamsForClip(streams);
  if (!video) throw new Error('There is no video stream to export');
  const tick = streamTick(video);
  const origin = Number(format.start_time) || 0;
  const declaredStart = Number(video.start_time);
  const scanStart = Number.isFinite(declaredStart) ? declaredStart : origin;
  // Some demuxers expose an earlier stream start than the first picture (e.g. AVI with B-frames).
  const head = await videoFrames(tools, file, video.index, `%${seconds(scanStart + PROBE_MARGIN)}`, signal);
  const videoStart = head[0]?.t;
  if (videoStart === undefined || !Number.isFinite(videoStart))
    throw new Error('Could not find the first video timestamp');
  const videoEnd =
    Number(video.duration) > 0 ? scanStart + Number(video.duration) : origin + (Number(format.duration) || Infinity);
  if (range.a < -tick / 2 || range.b + videoStart >= videoEnd) {
    throw new Error('the mapped range falls outside the video');
  }
  let begin = videoStart + range.a - PROBE_MARGIN;
  const stop = seconds(videoStart + range.b + PROBE_MARGIN);
  let frames: ProbedFrame[];
  try {
    frames = await videoFrames(tools, file, video.index, `${begin > origin ? seconds(begin) : ''}%${stop}`, signal);
  } catch (e) {
    signal?.throwIfAborted();
    if (video.codec_name !== 'h264' || begin <= origin) throw e;
    // A seek into an open GOP can leave the probing decoder without its earlier references.
    begin = origin;
    frames = await videoFrames(tools, file, video.index, `%${stop}`, signal);
  }
  const selected = selectRange(range, frames, videoStart, tick, videoEnd);
  return { ...selected, frames, begin, origin, tick, video, audio, subtitles, format: format.format_name };
}

// Hash boundary pictures too: on CFR a shifted sequence can have the right count and spacing from the wrong GOP.
async function boundaryHashes(
  tools: ClipTools,
  file: string,
  index: number,
  seek: number,
  times: readonly number[],
  signal?: AbortSignal,
): Promise<string[]> {
  const unique = [...new Set(times)];
  const args = ['-v', 'error', '-xerror', '-nostdin', '-copyts', '-noaccurate_seek', '-noautorotate'];
  if (seek > 0) args.push('-ss', seconds(seek));
  args.push(
    ...inputArgs(file),
    '-map',
    `0:${index}`,
    '-vf',
    `select='${unique.map((t) => `lt(abs(t-(${seconds(t)})),0.000003)`).join('+')}'`,
    '-frames:v',
    String(unique.length),
    ...(tools.legacy ? ['-vsync', '0'] : ['-fps_mode', 'passthrough']),
    '-f',
    'framemd5',
    '-',
  );
  const md5 = await run(tools.ffmpeg, args, signal);
  return md5
    .split(/\r?\n/)
    .filter((line) => /^\d+,/.test(line))
    .map((line) => (line.split(',').at(-1) ?? '').trim());
}

interface Cue {
  readonly start: number;
  readonly end: number;
  readonly hash: string;
}

async function verifyTracks(
  tools: ClipTools,
  file: string,
  output: string,
  src: readonly ProbeStream[],
  copied: readonly ProbeStream[],
  start: number,
  duration: number,
  signal?: AbortSignal,
): Promise<void> {
  const inputText = src.filter((s) => s.codec_type === 'subtitle');
  const outputText = copied.filter((s) => s.codec_type === 'subtitle');
  async function cues(input: string, track: ProbeStream): Promise<Cue[]> {
    const { packets = [] } = await probe<{ readonly packets?: readonly ProbePacket[] }>(
      tools,
      input,
      [
        '-select_streams',
        String(track.index),
        '-show_packets',
        '-show_data_hash',
        'sha256',
        '-show_entries',
        'packet=pts_time,duration_time,size,flags,data_hash',
      ],
      signal,
    );
    // Empty mov_text samples clear a cue during gaps and are regenerated by the muxer.
    return packets
      .filter((p) => !p.flags.includes('D') && !(track.codec_name === 'mov_text' && Number(p.size) === 2))
      .map((p) => {
        const start = Number(p.pts_time);
        const end = start + Number(p.duration_time);
        if (!Number.isFinite(end) || end < start || !p.data_hash) {
          throw new Error('Could not verify subtitle cue timing');
        }
        return { start, end, hash: p.data_hash };
      });
  }
  // The muxer drops cues in integer ticks; float sums (0.8 + 0.4 > 1.2) must not expect a zero-length cue it dropped.
  const CUE_EPS = 5e-7;
  for (let i = 0; i < inputText.length; i++) {
    const inputTrack = must(inputText[i], 'a subtitle track');
    const outputTrack = must(outputText[i], 'a copied subtitle track');
    const expected = (await cues(file, inputTrack))
      .filter((cue) => cue.end > start + CUE_EPS && cue.start < start + duration - CUE_EPS)
      .map((cue) => ({
        start: Math.max(0, cue.start - start),
        end: Math.min(duration, cue.end - start),
        hash: cue.hash,
      }));
    const actual = await cues(output, outputTrack);
    const eps = Math.max(0.000002, streamTick(inputTrack), streamTick(outputTrack));
    if (
      actual.length !== expected.length ||
      actual.some((cue, j) => {
        const want = expected[j];
        return (
          !want ||
          cue.hash !== want.hash ||
          !(Math.abs(cue.start - want.start) <= eps && Math.abs(cue.end - want.end) <= eps)
        );
      })
    ) {
      throw new Error('Copied subtitle cue timing did not match the marked interval');
    }
  }
  const inputAudio = src.filter((s) => s.codec_type === 'audio');
  const outputAudio = copied.filter((s) => s.codec_type === 'audio');
  for (let i = 0; i < outputAudio.length; i++) {
    const stream = must(outputAudio[i], 'a copied audio track');
    const { frames = [] } = await probe<{ readonly frames?: readonly ProbeFrame[] }>(
      tools,
      output,
      [
        '-select_streams',
        String(stream.index),
        '-show_frames',
        '-show_entries',
        'frame=best_effort_timestamp_time,nb_samples',
      ],
      signal,
    );
    const rate = Number(stream.sample_rate);
    const eps = 0.5 / rate + 0.000001;
    // A millisecond source clock (e.g. MKV) can round the first decoded sample slightly before zero.
    const startEps = streamTick(must(inputAudio[i], 'an audio track')) / 2 + eps;
    const trackEnd = Number(stream.start_time) + Number(stream.duration);
    let last = -Infinity;
    for (const frame of frames) {
      const t = Number(frame.best_effort_timestamp_time);
      const end = t + Number(frame.nb_samples) / rate;
      if (!(t >= -startEps && end <= duration + eps)) {
        throw new Error('Decoded audio samples extend outside the marked interval');
      }
      last = Math.max(last, end);
    }
    if (Number.isFinite(trackEnd) && trackEnd > eps && !(Math.abs(last - trackEnd) <= eps)) {
      throw new Error('Decoded audio samples did not match the track duration');
    }
  }
}

export async function makeClip(
  tools: ClipTools,
  file: string,
  output: string,
  source: ClipSource,
  options: ClipOptions,
  signal?: AbortSignal,
): Promise<ClipResult> {
  const start = source.start - source.origin;
  try {
    return await copyClip(tools, file, output, source, start, options, signal);
  } catch (e) {
    signal?.throwIfAborted();
    if (!options.exact || source.video.codec_name !== 'h264' || !(e instanceof ClipVideoError) || start <= 0) throw e;
  }
  const { frames, first, origin } = source;
  const key = findLastIndex(frames, (f, i) => i <= first && f.key);
  const before = frames[findLastIndex(frames, (f, i) => i < key && f.key)];
  const previous = before ? before.t - origin : NaN;
  // A container keyframe can be an open-GOP recovery point; if the previous one needs references too, retry from 0.
  if (previous > 0) {
    signal?.throwIfAborted();
    await fs.rm(output, { force: true });
    try {
      return await copyClip(tools, file, output, source, previous, options, signal);
    } catch (e) {
      if (!(e instanceof ClipVideoError)) throw e;
    }
  }
  signal?.throwIfAborted();
  await fs.rm(output, { force: true });
  return copyClip(tools, file, output, source, 0, options, signal);
}

async function copyClip(
  tools: ClipTools,
  file: string,
  output: string,
  source: ClipSource,
  seek: number,
  options: ClipOptions,
  signal?: AbortSignal,
): Promise<ClipResult> {
  const { exact, dropAudio, dropSubtitles } = options;
  const { video, audio, subtitles, origin, tick, frames, first, last, start, end } = source;
  const kept = [...(dropAudio ? [] : audio), ...(dropSubtitles ? [] : subtitles)];
  const firstCopied = exact ? first : findLastIndex(frames, (f, i) => i <= first && f.key);
  if (firstCopied < 0) throw new Error('Could not find a preceding keyframe');
  const copyStart = must(frames[firstCopied], 'the first copied frame').t;
  const duration = end - start;
  await run(
    tools.ffmpeg,
    copyArgs(file, output, {
      video: video.index,
      streams: kept.map((s) => s.index),
      start: start - origin,
      seek,
      duration,
      exact,
      audio: dropAudio ? [] : audio,
      subtitles: dropSubtitles ? [] : subtitles,
      attachments: !exact && !dropSubtitles && source.format.includes('matroska') && path.extname(output) === '.mkv',
    }),
    signal,
  );
  if (exact) await trimMovie(output, duration, seek !== start - origin);
  const { streams } = await probe<{ readonly streams: readonly ProbeStream[] }>(
    tools,
    output,
    ['-show_streams'],
    signal,
  );
  const codecs = (tracks: readonly ProbeStream[]): string =>
    tracks
      .map((s) => `${s.codec_type}:${s.codec_name}`)
      .sort()
      .join(',');
  const copied = streams.filter((s) => ['video', 'audio', 'subtitle'].includes(s.codec_type ?? ''));
  if (codecs(copied) !== codecs([video, ...kept])) {
    throw new Error('The output did not retain all selected streams');
  }
  const outputVideo = must(
    copied.find((s) => s.codec_type === 'video'),
    'the copied video',
  ).index;
  let out: ProbedFrame[];
  try {
    out = await videoFrames(tools, output, outputVideo, null, signal);
  } catch (e) {
    throw new ClipVideoError(messageOf(e), { cause: e });
  }
  const eps = Math.max(0.000005, tick + 0.000001);
  const offset = out[0]?.t ?? NaN;
  let lastCopied = firstCopied - 1;
  const timelineMatches =
    out.length > 0 &&
    out.every((f, i) => {
      const t = f.t - offset + copyStart;
      lastCopied++;
      // A packet-order cut may omit pictures near B. Measure those gaps along with the last picture.
      if (!exact && i > 0) {
        while (lastCopied < frames.length && (frames[lastCopied]?.t ?? NaN) < t - eps) lastCopied++;
      }
      return Math.abs(t - (frames[lastCopied]?.t ?? NaN)) <= eps;
    });
  if (!timelineMatches || (exact && (Math.abs(offset) > 0.000005 || out.length !== last - first + 1))) {
    throw new ClipVideoError('Decoded clip did not match the marked presentation interval');
  }
  const copiedEnd = must(frames[lastCopied], 'the last copied frame').t;
  const referenceSeek = seek === start - origin ? source.begin - origin : seek;
  const times = [copyStart, copiedEnd];
  let originalHashes: string[];
  try {
    originalHashes = await boundaryHashes(tools, file, video.index, referenceSeek, times, signal);
  } catch (e) {
    signal?.throwIfAborted();
    if (video.codec_name !== 'h264' || referenceSeek <= 0) throw e;
    originalHashes = await boundaryHashes(tools, file, video.index, 0, times, signal);
  }
  let clipHashes: string[];
  try {
    clipHashes = await boundaryHashes(
      tools,
      output,
      outputVideo,
      0,
      [offset, must(out.at(-1), 'the last clip frame').t],
      signal,
    );
  } catch (e) {
    throw new ClipVideoError(messageOf(e), { cause: e });
  }
  if (originalHashes.length !== (out.length === 1 ? 1 : 2) || originalHashes.join(',') !== clipHashes.join(',')) {
    throw new ClipVideoError('Decoded clip boundary pictures did not match the source');
  }
  if (exact) await verifyTracks(tools, file, output, kept, copied, start, duration, signal);
  return {
    startDelta: copyStart - start,
    endDelta: copiedEnd - must(frames[last], 'the last marked frame').t,
    missing: lastCopied - firstCopied + 1 - out.length,
  };
}
