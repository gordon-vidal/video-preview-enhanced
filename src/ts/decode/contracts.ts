// What a host-side decoder (native ffmpeg frames, encoded stream) exchanges with its session, whatever runs inside.
import type { FfmpegInput } from '../ffmpeg';
import type { HostClock } from '../platform/clock';
import type { MediaProcessHost } from '../platform/process/media-process-host';
import type { LinkSample } from '../stream-adapt';

/** The probed video stream, as src/probe.js reports it. */
export interface ProbedVideo {
  readonly index: number;
  readonly codec: string;
  readonly width: number;
  readonly height: number;
  readonly pixFmt?: string | undefined;
  readonly fps?: number | undefined;
  readonly timeBase?: string | undefined;
  readonly bitRate?: number | undefined;
  /** Seconds the stream starts after the container (decoded from 0 and cut, not sought). */
  readonly lead?: number | undefined;
  readonly colorSpace?: string | undefined;
  readonly colorTransfer?: string | undefined;
  readonly colorPrimaries?: string | undefined;
  readonly dv?: unknown;
}

export interface ProbedAudio {
  readonly index: number;
  readonly codec: string;
  readonly sampleRate?: number | undefined;
  readonly channels?: number | undefined;
  readonly bitRate?: number | undefined;
}

export interface ProbeResult {
  readonly duration?: number | undefined;
  readonly video: ProbedVideo | null | undefined;
  readonly audio: ProbedAudio | null | undefined;
  readonly counts?: unknown;
}

/** A located ffmpeg installation; decoders remember per-installation failures by this object's identity. */
export interface DecoderTools {
  readonly ffmpeg: string;
  readonly ffprobe: string;
  readonly legacy?: boolean | undefined;
  readonly gpuFilters?: ReadonlySet<string> | null | undefined;
}

export type DecoderInput = FfmpegInput;

/** A message to the page, through the session's decoder channel. */
export interface DecoderReply {
  readonly type: string;
  readonly [field: string]: unknown;
}

export type DecoderPost = (message: DecoderReply) => void;
export type DecoderLog = (line: string) => void;
/** `rejectedMedia`: ffmpeg ran and refused this file (not a spawn error or an external kill). */
export type DecoderFail = (why: string, rejectedMedia: boolean) => void;

/** The page's decoder requests (media/decoder-worker.js speaks the same ones). */
export type DecoderRequest =
  | { readonly type: 'open'; readonly hdr?: boolean | undefined; readonly view?: unknown }
  | { readonly type: 'config' }
  | { readonly type: 'more'; readonly gen: number }
  | { readonly type: 'seek'; readonly gen: number; readonly t: number; readonly back?: unknown; readonly recoverTransport?: boolean | undefined }
  | { readonly type: 'transport'; readonly failed?: unknown }
  | { readonly type: 'view'; readonly w?: unknown; readonly h?: unknown }
  | { readonly type: 'hidden'; readonly on?: unknown }
  | { readonly type: 'audioRate'; readonly rate?: unknown };

/** The packets the page already holds after a seek (media/engine/packet-cache.ts). */
export interface HeldPackets {
  readonly keyT: number;
  readonly lastT: number;
  readonly enc?: number | undefined;
  readonly audioUntil?: number | undefined;
}

export interface StreamSeek {
  readonly type: 'seek';
  readonly gen: number;
  readonly t: number;
  readonly have?: HeldPackets | null | undefined;
  readonly playing?: boolean | undefined;
  /** Tile role and test hooks ride on each seek. */
  readonly fastFirst?: boolean | undefined;
  readonly quick?: boolean | null | undefined;
  readonly warm?: boolean | undefined;
  readonly clock?: boolean | undefined;
  readonly priority?: boolean | undefined;
}

export interface StreamLinkReport extends LinkSample {
  readonly type: 'remoteLink';
  readonly gen: number;
  readonly debugRate?: unknown;
}

/** The page's requests to an encoded stream (media/engine.js remote transcode). */
export type StreamRequest =
  | { readonly type: 'open'; readonly hidden?: boolean | undefined; readonly wantsAudio?: boolean | undefined; readonly view?: { readonly w?: unknown; readonly h?: unknown } | null | undefined }
  | { readonly type: 'view'; readonly w?: unknown; readonly h?: unknown; readonly playing?: boolean | undefined }
  | { readonly type: 'playback'; readonly playing?: boolean | undefined }
  | { readonly type: 'wantsAudio'; readonly on?: boolean | undefined; readonly t?: unknown }
  | { readonly type: 'remoteAudioFailed'; readonly message?: string | undefined }
  | { readonly type: 'config'; readonly video?: string | undefined; readonly audio?: string | undefined }
  | { readonly type: 'more'; readonly gen: number; readonly limit?: number | undefined; readonly videoUntil?: number | undefined }
  | StreamSeek
  | StreamLinkReport
  | { readonly type: 'hidden'; readonly on?: unknown }
  | { readonly type: 'fill'; readonly id: unknown; readonly from: unknown; readonly to: unknown }
  | { readonly type: 'fillMore' | 'sharpMore'; readonly id: unknown }
  | { readonly type: 'fillStop' | 'sharpStop' }
  | { readonly type: 'sharp'; readonly id: unknown; readonly t: unknown };

/** What every host decoder reports to the debug probes. */
export interface DecoderDebugBase {
  readonly size: readonly [number, number];
  readonly pendingRestart: boolean;
  readonly ffmpegProcesses: number;
}

/** The native decoder's debug state: its frame transport besides the shared fields. */
export interface DecoderDebugState extends DecoderDebugBase {
  readonly transport: string | undefined;
}

/** The encoded stream's debug state: the size a pending restart moves to, its link tier and tone-mapper. */
export interface StreamDebugState extends DecoderDebugBase {
  readonly targetSize: readonly [number, number] | null;
  readonly tier: number;
  readonly slowLink: boolean;
  readonly tonemap: string | null;
}

/** What a session holds of any host decoder; `M` is the page requests it speaks, `D` its debug state. */
export interface HostDecoder<M = DecoderRequest, D extends DecoderDebugBase = DecoderDebugBase> {
  handle(message: M): Promise<unknown>;
  /** A hidden tab stops its decode until the page seeks again. */
  setHidden(on: boolean): void;
  /** True when the page's picture is not the source's own (scaled or converted). */
  lossy(): boolean;
  debugState(): D;
  /** Still delivering what the page asked for (the host waits for it before an update). */
  busy?(): boolean;
  dispose(): void;
}

/** Where a decoder's replies go once the page exists (a prestarted decoder attaches later). */
export interface DecoderSink {
  readonly post: DecoderPost;
  readonly postRaw: DecoderPost;
  readonly onFail: DecoderFail;
  readonly origin?: string | null | undefined;
}

export type DecoderFactory<O, D extends HostDecoder<never> = HostDecoder> = (options: O) => D;

export interface NativeDecoderOptions {
  readonly tools: DecoderTools;
  readonly file?: string | null;
  readonly input?: DecoderInput | null;
  /** Probed by open() when absent. */
  readonly probed?: ProbeResult | null;
  readonly post: DecoderPost;
  readonly postRaw: DecoderPost;
  readonly log: DecoderLog;
  readonly onFail?: DecoderFail;
  readonly maxHeight?: number;
  readonly messageMaxHeight?: number;
  readonly method?: string;
  /** The method is a guess (no GPU test yet): a failure falls back to ffmpeg's own pick first. */
  readonly methodGuessed?: boolean;
  readonly stats?: boolean;
  /** 'message', 'http', 'ws' ('fail': tests, a refused token). */
  readonly transport?: string;
  readonly origin?: string | null;
  readonly maxQueued?: number;
  readonly onMessages?: (() => void) | null;
  readonly fitView?: boolean;
  readonly view?: unknown;
  readonly largeGrid?: boolean;
  readonly processHost?: MediaProcessHost;
  readonly clock?: HostClock;
}
