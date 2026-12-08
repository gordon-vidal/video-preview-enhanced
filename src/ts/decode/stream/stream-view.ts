// The encoded stream's state as its extracted steps see it: one instance holds generation, process identity, overlap
// and the seek history together, so a step never splits one transition across two owners.
import type { Admission, AdmissionTicket, GpuPriority, GpuSessionArbiter, GpuToken } from '../../gpu-session-arbiter';
import type { HostClock, TimerHandle } from '../../platform/clock';
import type { MediaProcessHost } from '../../platform/process/media-process-host';
import type { LinkAdaptController, LinkSnapshot } from '../../stream-adapt';
import type { SeekHistoryBuffer, StoredAudio, VideoPacket } from '../../stream-buffer';
import type { PipelineVideo } from '../../transcode_args';
import type { WarmDecoder, WarmProcess } from '../../warm-decoder';
import type { DecoderLog, DecoderPost, DecoderTools } from '../contracts';
import type { OggOpus } from '../../remoteopus';
import type { CpuSharpJob, TranscodeHostState } from './transcode-host-state';

/** An error's message, or the thrown value itself as text. */
export const messageOf = (e: unknown): string => String((typeof e === 'object' && e !== null && 'message' in e && e.message) || e);

export interface StreamVideo extends PipelineVideo {
  readonly index: number;
  readonly codec: string;
  readonly pixFmt?: string;
  readonly fps?: number;
  readonly bFrames?: boolean;
  readonly cfr?: boolean | undefined;
  readonly fieldOrder?: string | null | undefined;
  readonly fileStart?: number | null | undefined;
  readonly startTime?: number | string | null | undefined;
}

/** The probe result as the stream reads it (src/ts/ffmpeg/probe-parse.ts). */
export interface StreamProbe {
  readonly duration?: number | undefined;
  readonly formatName?: string | undefined;
  readonly video: StreamVideo | null | undefined;
  readonly audio: { readonly index: number } | null | undefined;
}

export interface StreamTools extends DecoderTools {
  readonly gpuFilters?: ReadonlySet<string> | null | undefined;
}

export interface ProcOutput {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  pause(): unknown;
  resume(): unknown;
  isPaused(): boolean;
  destroy(): unknown;
}

export interface ProcErrors {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

/** An ffmpeg child (or a kept-running decoder's segment that looks like one): 'exit' then 'close', kill(). */
export interface FfmpegProc {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode?: string | null | undefined;
  readonly stdout: ProcOutput;
  readonly stderr?: ProcErrors | null | undefined;
  kill(signal?: NodeJS.Signals): unknown;
  on(event: 'exit' | 'close', listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown;
}

/** The kept-running decoder's own ffmpeg (and its remuxes). */
export type WarmChild = WarmProcess & { once(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown };

export interface GpuAdmissionInfo {
  readonly waitMs: number;
  readonly preempted: number;
  readonly outcome: string;
}

/** A video or sound encode of this stream, with what it was started for. */
export interface StreamProc extends FfmpegProc {
  t?: number;
  directStream?: boolean;
  err: { text: string };
  gpuToken?: GpuToken;
  admission?: GpuAdmissionInfo | null;
  firstKeyBits?: number;
  markedSmall?: boolean;
  adopted?: boolean;
  readonly warm?: boolean;
  stalled?: boolean;
  timer?: TimerHandle | null;
}

export interface Overlap {
  readonly proc: StreamProc;
  readonly spliceT: number;
  readonly buf: SeekHistoryBuffer;
  readonly mode: string;
}

export interface GpuFallback {
  readonly encoder: string;
  readonly decodeMethod: string;
  readonly device: string | undefined;
}

export interface FillJob {
  readonly id: unknown;
  readonly proc: FfmpegProc;
  readonly buf: SeekHistoryBuffer;
  sent: number;
  ended: boolean;
  waiting: boolean;
  failed: string;
  readonly t0: number;
  readonly from: number;
  readonly frames: number;
  bytes: number;
}

export interface SharpJob {
  readonly id: unknown;
  readonly t: number;
  proc: FfmpegProc | null;
  chunks: Buffer[];
  data: Buffer | null;
  sent: number;
  waiting: boolean;
  ended: boolean;
  failed: string;
  readonly t0: number;
  readonly token: GpuToken | null;
  readonly w: number;
  readonly h: number;
  readonly level: number;
  cpuSlot: 'queued' | 'running' | null;
  cpuJob: CpuSharpJob | null;
  releaseCpu: (() => void) | null;
}

export interface QuickJob {
  readonly gen: number;
  readonly t: number;
  readonly proc: FfmpegProc;
  chunks: Buffer[];
  readonly t0: number;
  ended: boolean;
  timer: TimerHandle | null;
  readonly holdMs: number;
}

/** The page's `more`: the reply waits until there is something to send. */
export interface MoreRequest {
  readonly gen: number;
  readonly limit?: number | undefined;
  readonly videoUntil?: number | undefined;
}

export interface ArgsOptions {
  readonly exactAudio?: boolean;
  readonly sharp?: boolean;
  readonly firstKeyBits?: number;
  readonly warm?: boolean;
  readonly quick?: boolean;
  readonly size?: { readonly w: number; readonly h: number } | undefined;
}

export interface ViewSize {
  readonly w: number;
  readonly h: number;
}

export interface TranscodeInfo {
  readonly encoder: string;
  readonly mode: string;
  readonly lossy: boolean;
  readonly remote: boolean;
  readonly maxKbps: number;
  readonly hdrTonemap: boolean;
  readonly tonemap: string | null;
  readonly w: number;
  readonly h: number;
  readonly tier: number;
  readonly adapting: boolean;
  readonly locked: number;
  readonly adaptingDir: string | null;
  readonly label: string;
}

export interface EncodedStreamOptions {
  readonly tools: StreamTools;
  readonly file: string;
  readonly post: DecoderPost;
  readonly log: DecoderLog;
  readonly probed: StreamProbe;
  readonly maxHeight?: number | undefined;
  readonly onFail?: ((why: string) => void) | undefined;
  readonly onEncoderFail?: ((encoder: string) => void) | undefined;
  readonly stats?: boolean | undefined;
  readonly encoder?: string | null | undefined;
  readonly device?: string | undefined;
  readonly cpuEncoder?: string | null | undefined;
  readonly decodeMethod?: string | undefined;
  readonly audioEncoder?: string | null | undefined;
  readonly fitView?: boolean | undefined;
  readonly maxKbps?: number | undefined;
  readonly maxBitrateMbps?: number | undefined;
  readonly allowLinkAdapt?: boolean | undefined;
  readonly remote?: boolean | undefined;
  readonly allowSoftwareFallback?: boolean | undefined;
  readonly hidden?: boolean | undefined;
  readonly allowOverlap?: boolean | undefined;
  readonly rotation?: number | undefined;
  /** A fixed output height (transcodeResolution); 0 adapts. */
  readonly resolution?: unknown;
  readonly initialLink?: LinkSnapshot | undefined;
  readonly onLinkUpdate?: ((snapshot: LinkSnapshot) => void) | undefined;
  readonly gpuSessions?: GpuSessionArbiter | undefined;
  /** The kept-running decoder may serve paused seeks (the clock tile). */
  readonly warm?: boolean | undefined;
  /** The clock tile: ahead of the others for GPU sessions (defaults to `warm`). Not a HostClock: that is `hostClock`. */
  readonly clock?: boolean | undefined;
  readonly processHost?: MediaProcessHost | undefined;
  readonly hostClock?: HostClock | undefined;
  readonly hostState?: TranscodeHostState | undefined;
}

/** Everything the extracted steps read and move on the one EncodedStream instance (legacy tests poke the same names). */
export interface StreamView {
  // Ports and host-wide state.
  readonly processHost: MediaProcessHost;
  readonly hostClock: HostClock;
  readonly host: TranscodeHostState;
  readonly gpu: GpuSessionArbiter;
  readonly link: LinkAdaptController;
  readonly buf: SeekHistoryBuffer;
  readonly tools: StreamTools;
  readonly file: string;
  readonly pr: StreamProbe;
  post: DecoderPost;
  log: DecoderLog;
  onFail: (why: string) => void;
  onEncoderFail: (encoder: string) => void;
  // Encoder and pipeline choice.
  encoder: string;
  cpuEncoder: string | null;
  device: string | undefined;
  decodeMethod: string;
  pipelineMode: string;
  gpuDecode: boolean;
  tonemapKind: string | null;
  tonemapOk: string | null;
  readonly badTonemap: Set<string>;
  readonly hdr: boolean;
  readonly rotation: number;
  readonly remote: boolean;
  readonly stats: boolean;
  readonly allowSoftwareFallback: boolean;
  readonly allowOverlap: boolean;
  readonly allowLinkAdapt: boolean;
  directStreamFailed: boolean;
  audioEncoder: string | null;
  // Output size and caps.
  w: number;
  h: number;
  maxHeight: number;
  lockHeight: number;
  maxBitrateMbps: number;
  fitView: boolean;
  view: ViewSize | null;
  resizePending: boolean;
  growQueued: boolean;
  debugResizeTarget: [number, number] | null;
  debugSlowLink: boolean;
  tier: number;
  // GPU sessions.
  gpuToken: GpuToken | null;
  readonly gpuProcs: Map<GpuToken, Set<FfmpegProc>>;
  admission: AdmissionTicket | null;
  admitted: boolean;
  gpuAdmission: GpuAdmissionInfo | null;
  gpuFallback: GpuFallback | null;
  clockTile: boolean;
  priorityTile: boolean | null;
  readonly gpuPriority: GpuPriority;
  // Kept-running decoder.
  warmWanted: boolean;
  warm: WarmDecoder | null;
  warmOff: string;
  warmStalls: number;
  warmRetryAt: number;
  warmStallMs: number | undefined;
  // Lifecycle, generation and processes.
  disposed: boolean;
  failed: boolean;
  hidden: boolean;
  hiddenRefresh: boolean;
  playing: boolean;
  gen: number;
  proc: StreamProc | null;
  audioProc: StreamProc | null;
  standby: StreamProc | null;
  overlap: Overlap | null;
  seekStart: boolean;
  spawns: number;
  lastSpawnAt: number;
  lastSeekAt: number;
  deferredSince: number | null;
  startTimer: TimerHandle | null;
  wantsAudio: boolean;
  readonly audioOn: boolean;
  restored: boolean;
  mixedHistoryFrom: number | null;
  videoEnded: boolean;
  audioEnded: boolean;
  audioPaused: boolean;
  waiting: MoreRequest | null;
  waitingSince: number;
  videoFragment: { packet: VideoPacket; offset: number } | null;
  gotOutput: boolean;
  sentAt: number;
  st: { t0: number; n: number; bytes: number } | null;
  keyBytes: number;
  keyBytesFor: string;
  quickHook: boolean | undefined;
  fastFirstHook: boolean | undefined;
  filling: FillJob | null;
  sharping: SharpJob | null;
  quick: QuickJob | null;
  // The seek history's state under the stream's own names.
  base: number;
  vBase: number;
  frameIndex: number;
  vAll: VideoPacket[];
  vNext: number;
  aStore: StoredAudio[];
  aEnd: number;
  ogg: OggOpus | null;
  aRest: Buffer;
  aNext: number;
  pending: Buffer;
  seekT: number;
  fps: number;

  // Steps that legacy tests replace on the instance or its prototype go through these names.
  launch(t: number, audio?: boolean, opts?: ArgsOptions): StreamProc;
  args(t: number, audio: boolean, opts?: ArgsOptions): string[];
  spawnEncoder(argv: string[]): StreamProc;
  spawnJob(argv: string[]): FfmpegProc;
  spawnWarm(cmd: string, argv: string[]): WarmChild;
  spawnNow(): void;
  spawnVideo(): boolean;
  spawnAudio(t: number, exact?: boolean): void;
  restartVideo(next?: number, admit?: boolean): void;
  transitionVideo(playing: boolean): void;
  spliceVideo(): boolean;
  cancelOverlap(): void;
  overlapFallback(why: string): void;
  skipHeld(have: unknown): boolean;
  reuseHistory(t: number): boolean;
  continueRegion(): void;
  answer(): void;
  account(n: number, bytes: number, audio?: unknown): void;
  fillMore(m: { readonly id: unknown }): void;
  sharpMore(m: { readonly id: unknown }): void;
  stopFill(): void;
  stopSharp(): void;
  stopQuick(): void;
  startQuick(t: number): void;
  stopProcess(proc: FfmpegProc | null | undefined): void;
  takeStandby(t: number): StreamProc | null;
  prepareLoop(): void;
  kill(): void;
  reset(t: number): void;
  fail(why: string): void;
  encoderFallback(why: string): void;
  audioFailed(why: string): void;
  audioFallback(why: string): void;
  addAudio(d: Buffer): void;
  onExit(proc: FfmpegProc, finish: (code: number | null, signal: string | null) => void): void;
  exitReason(proc: StreamProc, code: number | null, signal: string | null): string;
  notice(kind: string, text: string): void;
  slowLink(detail: string): void;
  sizeVideo(): void;
  fitSize(linkLimited: boolean): { w: number; h: number };
  inspectSize(): { w: number; h: number };
  viewCap(): number;
  activeCapKbps(): number;
  useDirectStream(): boolean;
  defaultPipelineMode(): string;
  lossy(): boolean;
  readonly videoEncoder: string;
  transcodeInfo(extra?: { readonly adaptingDir?: string | null } | null): TranscodeInfo;
  cacheConfiguration(): string;
  nextVideoTime(): number;
  fastFirstBits(): number;
  fullKeyOnLink(): { key: number; ms: number };
  holdGpu(): void;
  regainGpu(): void;
  releaseGpu(): void;
  trackGpu(proc: StreamProc, token: GpuToken): void;
  waitForGpu(then?: () => void): boolean;
  warmHasSession(): boolean;
  admit(a: Admission): void;
  cancelAdmission(): void;
  watchVideo(proc: StreamProc, overlap?: Overlap | null): void;
  warmRefusal(): string;
  warmSegment(t: number): StreamProc | null;
  startWarm(argv: string[], key: string): boolean;
  disposeWarm(why?: string): void;
  setWarmWanted(on: boolean): void;
  warmFailed(why: string): void;
  warmStalled(why: string): void;
  tonemapUnproven(): boolean;
}
