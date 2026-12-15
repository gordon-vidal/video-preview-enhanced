import type { EndReason } from './transport';
import type { TileSync } from './sync';
import { consoleError } from './best-effort';

export type Gen = number;
export type DecoderPhase =
  | 'idle'
  | 'loading'
  | 'paused'
  | 'seeking'
  | 'scrubbing'
  | 'waking'
  | 'playing'
  | 'ended'
  | 'stopped'
  | 'error';
export type DecoderKind = 'webcodecs' | 'wasm' | 'native' | 'remote' | 'frames' | 'fake';
export type PictureQuality = 'quick' | 'sharp' | 'full';
/** exact: a frame step reaches the source's next picture; resampled: a constant-rate grid of it; unavailable: none. */
export type StepAdjacency = 'exact' | 'resampled' | 'unavailable';

export interface PictureInfo {
  pts: number;
  srcPts?: number;
  frame: number;
  gen: Gen;
  quality: PictureQuality;
  replaces?: number;
  width: number;
  height: number;
}

export interface DecoderInfo {
  kind: DecoderKind;
  startT: number;
  duration: number | null;
  fps: number;
  frames: number;
  width: number;
  height: number;
  hasAudio: boolean;
  /** Shown pixels differ from the file's (Live transcode, scaled native): exact grabs go through the host. */
  lossy: boolean;
  seekable: boolean;
  stepAdjacency: StepAdjacency;
}

export interface DecoderFacts {
  gen: Gen;
  /** The gen of the position this decode serves: the decoder's own further seek for it (a step back) keeps it. */
  positionGen: Gen;
  ready: boolean;
  presented: boolean;
  /** null before the first picture */
  shown: number | null;
  shownCount: number;
  /** NaN when the decoder has no position */
  frame: number;
  frames: number;
  playing: boolean | null;
  phase: DecoderPhase | null;
  pendingSeek: boolean;
  stale: boolean;
  owesFrame: boolean;
  busy: boolean;
  waitingPicture: boolean;
  /** A quick low-resolution picture of the pending seek's target is on stage; the exact one is still owed. */
  previewReady: boolean;
  loop: boolean | null;
}

export interface SeekedEvent {
  gen: Gen;
  pts: number;
  frame: number;
}
export interface EndEvent {
  gen: Gen;
  reason: EndReason;
  terminal: boolean;
  lastPts: number;
}
export interface ErrorEvent {
  gen: Gen;
  where: string;
  message: string;
  fatal: boolean;
  spot?: number;
}
export interface StatsEvent {
  decodeRate: number | null;
  mediaRate: number | null;
  behind?: boolean;
}
export type FollowerClock = () => number;

export type Position =
  | { readonly kind: 'seek'; readonly frame: number; readonly rel?: number; readonly gen: Gen }
  | { readonly kind: 'step'; readonly delta: number; readonly gen: Gen; readonly attempt?: number };

export interface Want {
  /** Retries keep the same generation. */
  readonly gen: Gen;
  /** Null leaves position alone; an unseekable (live) source takes none, an audio-only one does. */
  readonly pos: Position | null;
  readonly playing: boolean;
  readonly rate: number;
  readonly loop: boolean;
  readonly follow: string | null;
  readonly hidden: boolean;
}

export interface AppliedPosition {
  readonly gen: Gen;
  readonly frame: number;
  readonly rel?: number;
}

export interface StagePicture {
  readonly frame: number;
  readonly rel: number;
}

export interface Have {
  readonly facts: DecoderFacts;
  readonly applied: { readonly controls: Gen | null; readonly pos: AppliedPosition | null };
  readonly stage?: StagePicture | null;
  readonly stepFrom?: StagePicture & { readonly gen: Gen };
}

export type AckEvent = { operation: 'controls'; gen: Gen } | { operation: 'position'; gen: Gen; frame: number };

export interface DecoderEvents {
  ack: AckEvent;
  picture: PictureInfo;
  seeked: SeekedEvent;
  end: EndEvent;
  error: ErrorEvent;
  stats: StatsEvent;
}

export type ServeCost = 'cached' | 'packets' | 'decode' | 'restart';
export interface CanServeResult {
  cost: ServeCost;
  ms?: number;
}
export type ServeTarget = { frame: number } | { pts: number };
export type OutputSizeWhen = 'now' | 'next-seek';

export interface DecoderLoopRange {
  readonly start: number;
  readonly end: number;
}

export interface DecoderPort {
  /** A newer snapshot supersedes a queued one. The follower clock yields tile-local absolute PTS in seconds. */
  setWant(want: Want, followerClock?: FollowerClock): void;
  portHave(): Have;
  portFacts(): DecoderFacts;
  portInfo(): DecoderInfo | null;
  onPort<K extends keyof DecoderEvents>(event: K, cb: (e: DecoderEvents[K]) => void): () => void;
  canServe(target: ServeTarget): CanServeResult;
  setOutputSize(width: number, height: number, o: { when: OutputSizeWhen }): boolean;
  setHidden(hidden: boolean): void;
  /** idempotent */
  close(): void;
  tick(now: number, range?: DecoderLoopRange | null): void;
  play(): void;
  pause(): void;
  seekFrame(frame: number): void;
  seekTime(time: number, stepping?: boolean, preview?: boolean): void;
  stepFrame(delta: number, fromPts?: number): boolean;
  setRate(rate: number): void;
  setLoop(loop: boolean): void;
  frameSeekTime(frame: number): number;
  syncState(): TileSync;
  setFollowerMode(clock: FollowerClock | null): void;
  holdAt(pts: number): void;
  /** Whether the Compare group this tile sounds for plays at real time (sync.ts GroupCadence); optional: no sound. */
  setGroupGate?(realTime: boolean): void;
  now(): number;
  rel(pts: number): number;
}

export type Decoder = DecoderPort;

/** Native ffmpeg resamples onto avg_frame_rate, the remote routes seek on their output grid (Live and Direct Stream). */
export function stepAdjacencyOf(kind: DecoderKind, o: { seekable: boolean; video: boolean }): StepAdjacency {
  if (!o.seekable || !o.video) return 'unavailable';
  return kind === 'native' || kind === 'remote' ? 'resampled' : 'exact';
}

export const seekableOf = (p: Pick<DecoderPort, 'portInfo'>): boolean => p.portInfo()?.seekable !== false;

const UNKNOWN: DecoderFacts = Object.freeze({
  gen: 0,
  positionGen: 0,
  ready: false,
  presented: false,
  shown: null,
  shownCount: 0,
  frame: NaN,
  frames: 0,
  playing: null,
  phase: null,
  pendingSeek: false,
  stale: false,
  owesFrame: false,
  busy: false,
  waitingPicture: false,
  previewReady: false,
  loop: null,
});

export function haveOf(p: Decoder | null | undefined): Have | null {
  try {
    return p ? p.portHave() : null;
  } catch {
    return null;
  }
}

/** A decoder that throws reads as one that knows nothing yet. */
export function factsOf(p: Decoder | null | undefined): DecoderFacts {
  if (!p) return UNKNOWN;
  try {
    return p.portFacts();
  } catch {
    return UNKNOWN;
  }
}

type ListenerError = (error: unknown, event: keyof DecoderEvents) => void;
const reportToConsole: ListenerError = (error, event) => consoleError(`DecoderPort ${event} listener:`, error);

/** A throwing listener is reported and skipped; clear() (close) stops a delivery under way. */
export function createPortEvents(o: { onListenerError?: ListenerError } = {}) {
  const report = o.onListenerError ?? reportToConsole;
  let epoch = 0;
  const listeners = new Map<keyof DecoderEvents, Set<(e: never) => void>>();
  function on<K extends keyof DecoderEvents>(event: K, cb: (e: DecoderEvents[K]) => void) {
    let group = listeners.get(event);
    if (!group) listeners.set(event, (group = new Set()));
    group.add(cb as (e: never) => void);
    return () => {
      group.delete(cb as (e: never) => void);
    };
  }
  function emit<K extends keyof DecoderEvents>(event: K, data: DecoderEvents[K]) {
    const group = listeners.get(event);
    if (!group) return;
    const at = epoch;
    for (const cb of [...group]) {
      if (epoch !== at) return;
      if (!group.has(cb)) continue;
      try {
        (cb as (e: DecoderEvents[K]) => void)(data);
      } catch (error) {
        report(error, event);
      }
    }
  }
  function clear() {
    epoch++;
    listeners.clear();
  }
  return { on, emit, clear };
}
