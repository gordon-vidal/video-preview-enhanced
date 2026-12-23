// The ffmpeg command line of each encode: live video, sound, the kept-running decoder's, sharp and quick pictures.
import { buildDirectStreamArgs, buildVideoPipeline, decodeWithoutSession, seekArgs } from '../../transcode_args';
import { AUDIO_RATE } from '../../stream-buffer';
import { WARM_INPUT, WARM_OUTPUT, warmKeyArgs, warmSelect } from '../../warm-decoder';
import { opusArgs } from './audio-track';
import { quickSize, videoOf } from './output-size';
import type { ArgsOptions, StreamView } from './stream-view';

// 0.5 s when started paused: a step back across a keyframe then decodes at most half a second on the page.
export const PLAY_GOP_S = 2;
export const PAUSED_GOP_S = 0.5;
const BT709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];

/** True when an H.264 access unit is an IDR that carries its own SPS and PPS (the webview decoder can start on it). */
export function spliceKeyframe(packet: { readonly idr: boolean; readonly data: Uint8Array }): boolean {
  if (!packet.idr) return false;
  const data = Buffer.from(packet.data.buffer, packet.data.byteOffset, packet.data.byteLength);
  const prefix = Buffer.from([0, 0, 1]);
  let sps = false;
  let pps = false;
  for (let i = data.indexOf(prefix); i >= 0 && i + 3 < data.length; i = data.indexOf(prefix, i + 3)) {
    const type = (data[i + 3] ?? 0) & 31;
    if (type === 7) sps = true;
    if (type === 8) pps = true;
    if (type === 5) return sps && pps;
  }
  return false;
}

/** Appends `-frames:v n` before the output (the last argument). */
export function limitFrames(argv: string[], frames: number): string[] {
  argv.splice(argv.length - 1, 0, '-frames:v', String(frames));
  return argv;
}

/** Records the pipeline it builds on the stream (mode, tone-mapper, GPU decode): callers that must not change it restore them. */
export function encodeArgs(s: StreamView, t: number, audio: boolean, opts: ArgsOptions = {}): string[] {
  const { exactAudio = false, sharp = false, firstKeyBits = 0, warm = false, quick = false, size = undefined } = opts;
  const v = videoOf(s);
  if (!audio && !warm && s.useDirectStream()) {
    s.pipelineMode = 'direct-stream';
    return buildDirectStreamArgs({ file: s.file, streamIndex: v.index, startTime: t });
  }
  const cap = s.activeCapKbps();
  const pipe = audio
    ? { pre: [], vf: '', encArgs: [], mode: 'cpu', tonemap: null, gpuDecode: undefined }
    : buildVideoPipeline({
        encoder: s.encoder,
        device: s.device,
        decodeMethod: s.decodeMethod,
        gpuFilters: s.tools && s.tools.gpuFilters ? s.tools.gpuFilters : null,
        video: v,
        w: quick ? quickSize(s.w) : size ? size.w : s.w,
        h: quick ? quickSize(s.h) : size ? size.h : s.h,
        fps: s.fps,
        maxKbps: cap,
        gopS: s.playing && !warm ? PLAY_GOP_S : PAUSED_GOP_S,
        sharp,
        firstKeyBits,
        badTonemap: s.badTonemap,
      });
  if (!audio) {
    s.pipelineMode = pipe.mode;
    s.tonemapKind = pipe.tonemap;
    s.gpuDecode = !!pipe.gpuDecode;
  }
  const args = ['-hide_banner', '-nostdin', '-v', 'error', ...pipe.pre];
  if (warm) {
    args.push(
      ...WARM_INPUT,
      '-map',
      '0:v:0',
      '-vf',
      `${warmSelect(s.fps)},${pipe.vf}`,
      '-fps_mode',
      'passthrough',
      ...pipe.encArgs,
      ...warmKeyArgs(s.encoder, PAUSED_GOP_S, s.fps),
      ...BT709,
      '-bsf:v',
      'h264_metadata=aud=insert',
      ...WARM_OUTPUT,
      'pipe:1',
    );
    return args;
  }
  // Video: from the keyframe at or before t, never the one before it (transcode_args.ts seekArgs).
  const seek = audio ? { input: [], vf: '' } : seekArgs(t, { formatName: s.pr.formatName ?? '', bFrames: !!v.bFrames });
  if (audio && t > 0) args.push('-ss', (exactAudio ? t : Math.max(0, t - 0.0005)).toFixed(exactAudio ? 6 : 4));
  args.push(...seek.input, '-noautorotate', '-protocol_whitelist', 'file', '-i', s.file);
  // Separate processes: a full PCM pipe must not stall video, nor a video encoder change move the audio clock.
  if (audio) {
    return args.concat(
      '-map',
      `0:${s.pr.audio?.index}`,
      '-af',
      `aresample=${AUDIO_RATE}:async=1:first_pts=0`,
      '-ac',
      '2',
      '-ar',
      String(AUDIO_RATE),
      ...(s.audioEncoder ? [...opusArgs(s.audioEncoder), '-page_duration', '20000', '-f', 'opus'] : ['-f', 's16le']),
      'pipe:1',
    );
  }
  args.push(
    '-map',
    `0:${v.index}`,
    '-vf',
    seek.vf ? `${seek.vf},${pipe.vf}` : pipe.vf,
    ...(s.tools && s.tools.legacy ? ['-vsync', 'cfr'] : ['-fps_mode', 'cfr']),
    '-r',
    String(s.fps),
    ...pipe.encArgs,
    ...BT709,
    '-bsf:v',
    'h264_metadata=aud=insert',
    '-f',
    'h264',
    'pipe:1',
  );
  return args;
}

export interface SideJob extends ArgsOptions {
  /** No encoder session is free: the CPU encoder. */
  readonly onCpu?: boolean;
}

/** The arguments of a paused one-shot encode beside the live stream, whose own pipeline must read as before. */
export function sideArgs(s: StreamView, t: number, { onCpu = false, ...opts }: SideJob = {}): string[] {
  const { pipelineMode, tonemapKind, gpuDecode, encoder, decodeMethod, device, playing } = s;
  try {
    s.playing = false;
    if (onCpu) {
      s.encoder = String(s.cpuEncoder);
      s.decodeMethod = decodeWithoutSession(encoder, decodeMethod);
      s.device = undefined;
    }
    return s.args(t, false, opts);
  } finally {
    Object.assign(s, { pipelineMode, tonemapKind, gpuDecode, encoder, decodeMethod, device, playing });
  }
}

/** The encode settings a held region was made with: only regions of the current ones play again. */
export function cacheConfiguration(s: StreamView): string {
  // Direct Stream can have B-frame DTS/PTS reorder: only transcode regions go in the GOP LRU cache.
  if (s.pipelineMode === 'direct-stream') return '';
  return JSON.stringify([
    s.w,
    s.h,
    s.activeCapKbps(),
    s.tier,
    s.maxBitrateMbps,
    s.pipelineMode,
    s.audioEncoder,
    s.encoder,
    s.tonemapKind,
  ]);
}
