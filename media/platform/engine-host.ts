import type { ByteSource } from './byte-source';
import type { BlockReply } from './vscode-byte-source';

/** What the engine reports to its host: nothing here changes playback, the host may ignore all of it. */
export type EngineReport =
  /** The first picture (or, without one, the first sound) is ready. */
  | { readonly type: 'playing' }
  /** The picture decodes in WebAssembly; a VS Code host may offer native ffmpeg (src/remoteff.js). */
  | { readonly type: 'softVideo'; readonly codec: string; readonly depth: number }
  /** A WebCodecs decoder failed here; `codec` is 'audio-<codec>'. The host remembers it for the next page. */
  | { readonly type: 'wcFailed'; readonly codec: string; readonly reason: string }
  | DecodeSpeedSample;

/** Whether this machine decodes the video in real time (src/decode-speed.js keeps the samples). */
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

/**
 * Commands to a native decoder (src/native.js, src/stream.js): the same messages the WebAssembly worker takes, so
 * the engine drives both alike. Only the most-used fields are spelled out; the receiver validates every field.
 */
export type NativeCommand =
  | { readonly type: 'open'; readonly hdr?: true; readonly view?: PictureArea }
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

export interface PictureArea { readonly w: number; readonly h: number }

export type HostThumbMode = 'key' | 'near' | 'exact' | 'run' | 'sweep';

/** A seek-bar picture decoded by the host. `t`, `to`: seconds from the start of the stream. */
export interface HostThumbAsk {
  readonly t: number;
  readonly w: number;
  readonly h: number;
  readonly mode: HostThumbMode;
  /** A background pass (one thread). */
  readonly pass?: boolean;
  readonly to?: number;
  readonly step?: number;
  /** The sweep is worth the GPU. */
  readonly gpu?: boolean;
}

export interface HostThumbPicture { readonly rel: number; readonly data: Uint8Array }

/** The host's fields are passed on as sent (src/thumbhost.js fills them for every picture). */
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
  /** the method the host used */
  readonly gpu: string | undefined;
}

/**
 * A decoder that runs beside the page (native ffmpeg in the extension host, or Live transcode streamed from a
 * remote one). Its replies reach the engine through the page's message routes (media/player-unified.js 'nd').
 */
export interface NativeDecoderHost {
  post(command: NativeCommand): void;
  /** null when the host has no picture (or the ask was aborted, or timed out). */
  thumbnail(ask: HostThumbAsk, signal: AbortSignal): Promise<HostThumb | null>;
}

/** Host -> engine replies to what the host object itself asked. Decoder traffic ('nd', 'ndv', ...) is routed by the page. */
export type HostReply = BlockReply | HostThumbReply;

export interface HostThumbReply {
  readonly type: 'thumb';
  readonly page?: number;
  readonly id: number;
  readonly rel?: number;
  readonly w?: number;
  readonly h?: number;
  readonly fmt?: string;
  readonly data?: ArrayLike<number> | ArrayBuffer | null;
  readonly next?: { readonly rel: number; readonly data?: ArrayLike<number> | ArrayBuffer | null } | null;
  readonly more?: ReadonlyArray<{ readonly rel: number; readonly data?: ArrayLike<number> | ArrayBuffer | null } | null>;
  readonly end?: boolean;
  readonly kn?: null;
  readonly cpu?: number;
  readonly gpu?: string;
}

/**
 * Everything media/engine.js needs from where it runs, for one decoder (one player). The page makes one per
 * decoder and the engine disposes it.
 */
export interface EngineHost {
  /** The opened file's bytes. Called once per decoder; the caller owns (and disposes) the source. */
  openBytes(size: number): ByteSource;
  report(report: EngineReport): void;
  /** null: no native decoder here (a web page). */
  readonly native: NativeDecoderHost | null;
  /** A reply the page routed to this decoder. */
  receive(reply: HostReply): void;
  dispose(): void;
}
