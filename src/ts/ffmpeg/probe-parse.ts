import { fpsOr } from '../frame-rate';

/** One stream as `ffprobe -print_format json -show_streams` prints it (only the fields read here). */
export interface RawStream {
  readonly index?: number;
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly profile?: string;
  readonly pix_fmt?: string;
  readonly width?: number;
  readonly height?: number;
  readonly field_order?: string;
  readonly nb_frames?: string;
  readonly bit_rate?: string;
  readonly duration?: string;
  readonly start_time?: string;
  readonly time_base?: string;
  readonly avg_frame_rate?: string;
  readonly r_frame_rate?: string;
  readonly has_b_frames?: number;
  readonly color_space?: string;
  readonly color_transfer?: string;
  readonly color_primaries?: string;
  readonly channels?: number;
  readonly sample_rate?: string;
  readonly disposition?: { readonly attached_pic?: number } | null;
  readonly tags?: Readonly<Record<string, string | undefined>> | null;
  readonly side_data_list?: readonly ({
    readonly side_data_type?: string;
    readonly dv_profile?: number;
    readonly dv_bl_signal_compatibility_id?: number;
  } | null)[];
}

export interface RawFormat {
  readonly duration?: string;
  readonly start_time?: string;
  readonly bit_rate?: string;
  readonly format_name?: string;
  readonly format_long_name?: string;
}

export interface RawProbe {
  readonly streams?: readonly RawStream[];
  readonly format?: RawFormat;
}

export interface DolbyVision {
  readonly profile: number;
  readonly compat: number;
}

export interface ProbedVideo {
  readonly index: number | undefined;
  readonly codec: string | undefined;
  readonly profile: string;
  readonly pixFmt: string;
  readonly width: number | undefined;
  readonly height: number | undefined;
  readonly fps: number;
  readonly fieldOrder: string;
  readonly frames: number;
  readonly bitRate: number;
  readonly colorSpace: string;
  readonly colorTransfer: string;
  readonly colorPrimaries: string;
  /** How much later the picture starts than the file (HLS/DASH without edit lists): a seek adds it. */
  readonly lead: number;
  readonly timeBase: string;
  readonly startTime: number | null;
  readonly dv: DolbyVision | null;
  /** Constant frame rate and file start: src/ts/warm-decoder.ts finds frames by their time on that grid. */
  readonly cfr: boolean;
  readonly fileStart: number | null;
  /** Any stream with a reorder delay (B-frames): ffmpeg then seeks some containers earlier (transcode_args seekArgs). */
  readonly bFrames: boolean;
}

export interface ProbedAudio {
  readonly index: number | undefined;
  readonly codec: string | undefined;
  readonly channels: number | undefined;
  readonly sampleRate: number;
  readonly bitRate: number;
}

export interface ProbeResult {
  readonly duration: number;
  readonly bitRate: number;
  readonly video: ProbedVideo | null;
  readonly audio: ProbedAudio | null;
  readonly counts: { readonly audio: number; readonly sub: number };
  readonly format: string;
  readonly formatName: string;
}

function leadOf(v: RawStream, format: RawFormat | undefined): number {
  const d = Number(v.start_time) - Number(format?.start_time);
  return d > 0 && d < 2 ? d : 0;
}

function dolbyVision(s: RawStream): DolbyVision | null {
  const d = (s.side_data_list || []).find((x) => x && /DOVI configuration/i.test(x.side_data_type || ''));
  return d && Number.isFinite(Number(d.dv_profile))
    ? { profile: Number(d.dv_profile), compat: Number(d.dv_bl_signal_compatibility_id) || 0 }
    : null;
}

function rateOf(s: RawStream | undefined): number {
  if (!s) return 0;
  for (const k of ['avg_frame_rate', 'r_frame_rate'] as const) {
    const [n = 0, d = 0] = String(s[k] || '0/0')
      .split('/')
      .map(Number);
    if (n > 0 && d > 0 && n / d < 1000) return n / d;
  }
  return 0;
}

const num = (x: unknown): number => (Number(x) > 0 ? Number(x) : 0);
const finiteOrNull = (x: unknown): number | null => (Number.isFinite(Number(x)) ? Number(x) : null);
const pixels = (s: RawStream | undefined): number => (s?.width || 0) * (s?.height || 0);
const largest = (list: readonly RawStream[]): RawStream | undefined =>
  list.reduce<RawStream | undefined>((b, s) => (!b || pixels(s) > pixels(b) ? s : b), undefined);

/**
 * The streams to play: a file's first video, a URL's largest video (of the picked HLS/DASH variant when its
 * `variant_bitrate` tag matches `want`), and the audio of that variant.
 */
function pickStreams(
  streams: readonly RawStream[],
  url: boolean,
  want: string,
): { v: RawStream | undefined; a: RawStream | undefined } {
  const videos = streams.filter((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const ofVariant = (s: RawStream): boolean => !!want && !!s.tags && String(s.tags['variant_bitrate']) === want;
  const v = url ? largest(videos.some(ofVariant) ? videos.filter(ofVariant) : videos) : videos[0];
  const audios = streams.filter((s) => s.codec_type === 'audio');
  const vBitrate = v?.tags?.['variant_bitrate'];
  const a =
    audios.find(ofVariant) ||
    (vBitrate !== undefined ? audios.find((s) => s.tags?.['variant_bitrate'] === vBitrate) : undefined) ||
    audios[0];
  return { v, a };
}

/** ffprobe's JSON as the player's metadata; `want` is the picked variant's bandwidth ('' for none). */
export function parseProbe(j: RawProbe, url: boolean, want = ''): ProbeResult {
  const streams = j.streams || [];
  const format = j.format;
  const { v, a } = pickStreams(streams, url, want);
  const duration = Number(format?.duration || v?.duration || 0);
  const fps = fpsOr(rateOf(v));
  // Video bit rate (b/s): the stream's, else the file's minus the other streams' (MKV/WebM give none per stream).
  const others = streams.filter((s) => s !== v).reduce((n, s) => n + num(s.bit_rate), 0);
  const bitRate = v ? num(v.bit_rate) || Math.max(0, num(format?.bit_rate) - others) : 0;
  return {
    duration,
    bitRate: num(format?.bit_rate),
    video: v
      ? {
          index: v.index,
          codec: v.codec_name,
          profile: v.profile || '',
          pixFmt: v.pix_fmt || '',
          width: v.width,
          height: v.height,
          fps,
          fieldOrder: v.field_order || '',
          frames: Number(v.nb_frames) || Math.round(duration * fps),
          bitRate,
          colorSpace: v.color_space || '',
          colorTransfer: v.color_transfer || '',
          colorPrimaries: v.color_primaries || '',
          lead: leadOf(v, format),
          timeBase: v.time_base || '',
          startTime: finiteOrNull(v.start_time),
          dv: dolbyVision(v),
          cfr: !!v.avg_frame_rate && v.avg_frame_rate === v.r_frame_rate && v.avg_frame_rate !== '0/0',
          fileStart: format ? finiteOrNull(format.start_time) : null,
          bFrames: streams.some((s) => s.codec_type === 'video' && Number(s.has_b_frames) > 0),
        }
      : null,
    audio: a
      ? {
          index: a.index,
          codec: a.codec_name,
          channels: a.channels,
          sampleRate: Number(a.sample_rate) || 0,
          bitRate: num(a.bit_rate),
        }
      : null,
    counts: {
      audio: streams.filter((s) => s.codec_type === 'audio').length,
      sub: streams.filter((s) => s.codec_type === 'subtitle').length,
    },
    format: format ? format.format_long_name || format.format_name || '' : '',
    formatName: format?.format_name || '',
  };
}
