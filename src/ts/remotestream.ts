import type { RunTool } from './ffmpeg';
import type { EncoderTools } from './transcode_probe';

/** The parts of the hand-written src/stream.js this module re-exports. */
interface StreamModule {
  readonly EncodedStream: new (options: Readonly<Record<string, unknown>>) => object;
  readonly PCM_KBPS: number;
  readonly OPUS_KBPS: number;
  audioEncoderFor(tools: EncoderTools, exec?: RunTool): Promise<string | null>;
  opusArgs(encoder: string): string[];
}

const stream = require('../stream') as StreamModule;

export const { EncodedStream, PCM_KBPS, OPUS_KBPS, audioEncoderFor, opusArgs } = stream;
/** The remote-session name of the same encoder: one class serves local transcodes and Remote-SSH streaming. */
export const RemoteStream = EncodedStream;
export { LINK_SETTLE_MS, LINK_TIERS } from './stream-adapt';
export { CPU_ENCODERS, GPU_ENCODERS, buildDirectStreamArgs, encoderArgs, encoderFrame } from './transcode_args';
export { canDirectStreamVideo } from './transcode_policy';
export { ENCODER_KEY, cpuEncoder, encoderFailed, encoderFor, probeEncoder, renderNodes } from './transcode_probe';

/** The probed video's essentials; anything else in the probe result is ignored. */
export interface WantedProbe {
  readonly video?: { readonly codec?: string | undefined; readonly pixFmt?: string | undefined } | null | undefined;
}

// Webviews decode only 8-bit 4:2:0 H.264 and VP8; everything else is worth streaming.
export function wanted(pr: WantedProbe | null | undefined): boolean {
  const v = pr?.video;
  if (!v) return false;
  if (v.codec === 'vp8') return false;
  if (v.codec === 'h264' && /^(yuv420p|yuvj420p)$/.test(v.pixFmt || '')) return false;
  return true;
}

export interface EnabledInput {
  /** The remoteStream setting: 'on', 'off' or 'auto'. */
  readonly setting?: string | undefined;
  readonly remote?: boolean | undefined;
  readonly nativeChosen?: boolean | undefined;
}

export function enabled({ setting, remote, nativeChosen }: EnabledInput): boolean {
  if (setting === 'on') return true;
  if (setting === 'off') return false;
  return !!remote && !nativeChosen;
}
