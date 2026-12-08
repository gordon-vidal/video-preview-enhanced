// What a host-side decoder (native ffmpeg frames, encoded stream) exchanges with its session, whatever runs inside.
import type { FfmpegInput } from '../ffmpeg';
import type { HostClock } from '../platform/clock';
import type { MediaProcessHost } from '../platform/process/media-process-host';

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

export interface DecoderDebugState {
  readonly transport: string | undefined;
  readonly size: readonly [number, number];
  readonly pendingRestart: boolean;
  readonly ffmpegProcesses: number;
}

/** What a session holds of any host decoder. */
export interface HostDecoder {
  handle(message: DecoderRequest): Promise<unknown>;
  /** A hidden tab stops its decode until the page seeks again. */
  setHidden(on: boolean): void;
  /** True when the page's picture is not the source's own (scaled or converted). */
  lossy(): boolean;
  debugState(): DecoderDebugState;
  dispose(): void;
}

/** Where a decoder's replies go once the page exists (a prestarted decoder attaches later). */
export interface DecoderSink {
  readonly post: DecoderPost;
  readonly postRaw: DecoderPost;
  readonly onFail: DecoderFail;
  readonly origin?: string | null | undefined;
}

export type DecoderFactory<O, D extends HostDecoder = HostDecoder> = (options: O) => D;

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
