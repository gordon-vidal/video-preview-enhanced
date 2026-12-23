import type { PictureAnchor } from './anchor';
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
  /** null: live */
  duration: number | null;
  fps: number;
  frames: number;
  width: number;
  height: number;
  hasAudio: boolean;
  /** Shown pixels differ from the file's (Live transcode, scaled native): exact grabs go through the host. */
  lossy: boolean;
  stepAdjacency: StepAdjacency;
}

export interface DecoderFacts {
  gen: Gen;
  ready: boolean;
  presented: boolean;
  /** null before the first picture */
  shown: number | null;
  shownCount: number;
  /** Rises with every seek or step asked of the decoder, by anyone; the decodes it makes for a step keep it. */
  op: number;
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
  /**
   * A picture after the shown one is known to exist (decoded or queued). False when none is known, not proof of the
   * end: dense VFR can give the last frame number two pictures, and only the second is the clip's last.
   */
  laterPicture: boolean;
  /**
   * The step on its way takes more pictures the same way at once, and still lands by the decode under way. Bounded, so
   * that a held key cannot move the target ahead of a slow decoder forever: false once that would delay the landing.
   */
  amendable: boolean;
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

/**
 * The part of a VideoSink PresentationReceipt (media/engine/video-sink.ts) the port reads and hands on: the picture a
 * landed position put on stage.
 */
export interface PortReceipt {
  /** Decoder-absolute: anchorOfReceipt (anchor.ts) makes it clip-relative. */
  readonly pts: number;
  readonly frame: number | null;
  readonly quality: PictureQuality;
  /** The decoder generation that drew it. */
  readonly gen: Gen;
  /** The sink's lifetime, unique in the page (nextSinkLifetime). */
  readonly sink: number;
  /** Rises by one with every presentation of the port's sink. */
  readonly revision: number;
}

const LIFETIMES = Symbol.for('vpe.sinkLifetimes');

/** Shares its global with media/engine/video-sink.ts nextSinkLifetime: the two ship in separate bundles. */
export function nextSinkLifetime(): number {
  const next = Number(Reflect.get(globalThis, LIFETIMES) ?? 0) + 1;
  Reflect.set(globalThis, LIFETIMES, next);
  return next;
}

/**
 * `steps` pictures from `from`, the receipt the step counts from (null: the picture on stage when first sent). The same
 * request with more steps is the step grown on its way, still counted from there.
 */
export interface WantStep {
  readonly steps: number;
  readonly from: PortReceipt | null;
}

export interface WantPosition {
  readonly frame: number;
  readonly gen: Gen;
  /** The logical request: a retry, or a step that grew, is a new `gen` of the same request. */
  readonly request?: number;
  readonly land?: number;
  /** When set, the port seeks this picture and `frame` only names it to callers that still count frames. */
  readonly anchor?: PictureAnchor;
  /** When set, the port steps and `frame` only names the expected picture. */
  readonly step?: WantStep;
}

export interface Want {
  /** Every send, a retry included, is a new generation. */
  readonly gen: Gen;
  /** Null leaves position alone, including for an unseekable source. */
  readonly pos: WantPosition | null;
  readonly playing: boolean;
  readonly rate: number;
  readonly loop: boolean;
  readonly follow: string | null;
  readonly hidden: boolean;
}

export interface Have {
  readonly facts: DecoderFacts;
  readonly applied: { readonly controls: Gen | null; readonly pos: Gen | null };
  /** The receipt that answered `applied.pos`: null before one, or for a source without pictures. */
  readonly landed: PortReceipt | null;
  /** The receipt of the picture on stage now, a quick one included: null before one. */
  readonly stage: PortReceipt | null;
}

export type AckEvent =
  | { readonly operation: 'controls'; readonly gen: Gen }
  | { readonly operation: 'position'; readonly gen: Gen; readonly frame: number; readonly receipt: PortReceipt | null };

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

/**
 * What the playback core and the page ask of a decoder. Every position and transport decision (play, pause, seek,
 * step, rate, Loop, follower clock, visibility) goes through setWant, and the decoder answers in portHave.
 */
export interface Decoder {
  /** A newer snapshot supersedes a queued one. The follower clock yields tile-local absolute PTS in seconds. */
  setWant(want: Want, followerClock?: FollowerClock): void;
  portHave(): Have;
  portFacts(): DecoderFacts;
  portInfo(): DecoderInfo | null;
  onPort<K extends keyof DecoderEvents>(event: K, cb: (e: DecoderEvents[K]) => void): () => void;
  canServe(target: ServeTarget): CanServeResult;
  setOutputSize(width: number, height: number, o: { when: OutputSizeWhen }): boolean;
  /** idempotent */
  close(): void;
  tick(now: number, range?: DecoderLoopRange | null): void;
  frameSeekTime(frame: number): number;
  syncState(): TileSync;
  holdAt(pts: number): void;
  /** Whether the Compare group this tile sounds for plays at real time (sync.ts GroupCadence); optional: no sound. */
  setGroupGate?(realTime: boolean): void;
  now(): number;
  rel(pts: number): number;
}

/**
 * The whole contract a decoder implements (ADR 0007): the Decoder its callers see, and the moves its own
 * EnginePortAdapter turns a Want into.
 */
export interface DecoderPort extends Decoder {
  setHidden(hidden: boolean): void;
  play(): void;
  pause(): void;
  seekFrame(frame: number, stepping?: boolean, land?: number): void;
  seekTime(time: number, stepping?: boolean, preview?: boolean, land?: number): void;
  /** Pauses and moves `steps` pictures from the one shown; false when no picture lies that way (it shows the last). */
  stepFrame(steps: number): boolean;
  setRate(rate: number): void;
  setLoop(loop: boolean): void;
  setFollowerMode(clock: FollowerClock | null): void;
}

/** Native ffmpeg resamples onto avg_frame_rate, the remote routes seek on their output grid (Live and Direct Stream). */
export function stepAdjacencyOf(kind: DecoderKind, o: { seekable: boolean; video: boolean }): StepAdjacency {
  if (!o.seekable || !o.video) return 'unavailable';
  return kind === 'native' || kind === 'remote' ? 'resampled' : 'exact';
}

const UNKNOWN: DecoderFacts = Object.freeze({
  gen: 0,
  ready: false,
  presented: false,
  shown: null,
  shownCount: 0,
  op: 0,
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
  laterPicture: false,
  amendable: false,
  loop: null,
});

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
