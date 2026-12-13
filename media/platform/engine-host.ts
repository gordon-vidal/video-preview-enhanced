import type { ByteSource } from './byte-source';

export type EngineReport =
  | { readonly type: 'playing' }
  | { readonly type: 'cannotPlay'; readonly message: string }
  /** `codec` is 'audio-<codec>' for sound. */
  | { readonly type: 'wcFailed'; readonly codec: string; readonly reason: string }
  | DecodeSpeedSample;

export interface DecodeSpeedSample {
  readonly type: 'decodeSpeed';
  readonly codec: string;
  readonly depth: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly vmode: string;
  readonly playing: boolean;
  readonly rate: number;
  readonly hidden: boolean;
  readonly sinceEventMs: number;
  readonly native?: true;
  readonly remoteStream?: true;
  readonly realtime: boolean;
  readonly ratio: number;
}

export type NativeCommand =
  | { readonly type: 'open'; readonly hdr?: true; readonly view?: PictureArea; readonly wantsAudio?: false }
  | { readonly type: 'wantsAudio'; readonly on: boolean; readonly t?: number }
  | { readonly type: 'config'; readonly video: string; readonly audio: string; readonly deep?: boolean }
  | { readonly type: 'seek'; readonly gen: number; readonly t: number; readonly [field: string]: unknown }
  | { readonly type: 'more'; readonly gen: number; readonly limit: number; readonly videoUntil?: number }
  | { readonly type: 'view'; readonly w: number; readonly h: number; readonly zoomed?: true; readonly playing?: true }
  | { readonly type: 'hidden' | 'skipNonRef' | 'fastDecode'; readonly on: boolean }
  | { readonly type: 'playback'; readonly playing: boolean }
  | { readonly type: 'audioRate'; readonly rate: number }
  | { readonly type: 'transport'; readonly failed: string }
  | { readonly type: 'selectAudio'; readonly id: unknown; readonly mode: string; readonly t: number }
  | { readonly type: 'selectSub'; readonly id: unknown; readonly t: number }
  | { readonly type: 'videoMode'; readonly video: string }
  | { readonly type: 'rereadVideo'; readonly gen: number; readonly t: number }
  | { readonly type: 'remoteLink'; readonly gen: number; readonly [field: string]: unknown }
  | { readonly type: 'remoteAudioFailed'; readonly message: string }
  | { readonly type: 'fill'; readonly id: number; readonly from: number; readonly to: number }
  | { readonly type: 'sharp'; readonly id: number; readonly t: number }
  | { readonly type: 'fillMore' | 'sharpMore'; readonly id: number }
  | { readonly type: 'fillStop' | 'sharpStop' };

export interface PictureArea {
  readonly w: number;
  readonly h: number;
}

export type HostThumbMode = 'key' | 'near' | 'exact' | 'run' | 'sweep';

export interface HostThumbAsk {
  readonly t: number;
  readonly w: number;
  readonly h: number;
  readonly mode: HostThumbMode;
  readonly pass?: boolean;
  readonly to?: number;
  readonly step?: number;
  readonly gpu?: boolean;
}

export interface HostThumbPicture {
  readonly rel: number;
  readonly data: Uint8Array;
}

export interface HostThumb {
  readonly rel: number | undefined;
  readonly w: number | undefined;
  readonly h: number | undefined;
  readonly fmt: string | undefined;
  readonly data: Uint8Array;
  readonly next: HostThumbPicture | undefined;
  /** null: the host knows there is no keyframe after this one. */
  readonly kn: null | undefined;
  readonly more: HostThumbPicture[] | undefined;
  readonly end: boolean;
  /** ms of host CPU */
  readonly cpu: number | undefined;
  readonly gpu: string | undefined;
}

type Fields = { readonly [field: string]: unknown };

export type NativeMessage = Fields &
  (
    | { readonly type: 'streams'; readonly info: unknown }
    | { readonly type: 'link'; readonly mode: string; readonly url: string }
    | { readonly type: 'transport' | 'size'; readonly width: number; readonly height: number }
    | { readonly type: 'configured'; readonly video: string; readonly audio: string }
    | { readonly type: 'seeked' | 'batch'; readonly gen: number }
    | { readonly type: 'transcodeInfo'; readonly transcode: unknown }
    | { readonly type: 'log'; readonly msg: string }
    | { readonly type: 'error'; readonly where: string; readonly message: string; readonly gen?: number }
    | {
        readonly type:
          | 'refresh'
          | 'fillBatch'
          | 'sharpFrame'
          | 'quickFrame'
          | 'subs'
          | 'videoMode'
          | 'videoReread'
          | 'remoteNotice';
      }
  );

/** One raw frame: Y, then U and V at `ys` and `ys * 5 / 4` (8-bit, or 16-bit words for HDR). */
export interface NativeVideoFrame {
  readonly gen: number;
  /** seconds */
  readonly t: number;
  readonly src?: number;
  readonly w: number;
  readonly h: number;
  readonly ys: number;
  readonly data: Uint8Array;
}

/** Interleaved stereo float32 samples at the rate the page asked for. */
export interface NativeAudioChunk {
  readonly gen: number;
  readonly t: number;
  readonly rate?: number;
  /** samples per channel */
  readonly n: number;
  readonly data: Uint8Array;
}

export type NativeReply =
  | { readonly type: 'message'; readonly message: NativeMessage }
  | { readonly type: 'video'; readonly frame: NativeVideoFrame }
  | { readonly type: 'audio'; readonly audio: NativeAudioChunk }
  | { readonly type: 'resize' };

export interface NativeDecoderHost {
  post(command: NativeCommand): void;
  onReply(listener: (reply: NativeReply) => void): () => void;
  /** null when the host has no picture, the ask was aborted or timed out. */
  thumbnail(ask: HostThumbAsk, signal: AbortSignal): Promise<HostThumb | null>;
}

export interface EngineHost {
  /** Called once per decoder; the caller owns (and disposes) the source. */
  openBytes(size: number): ByteSource;
  report(report: EngineReport): void;
  /** null: no native decoder here (a web page). */
  readonly native: NativeDecoderHost | null;
  dispose(): void;
}
