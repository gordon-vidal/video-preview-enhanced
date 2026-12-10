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
}

export interface DecoderFacts {
  gen: Gen;
  ready: boolean;
  /** false: a decoder with no picture counter (the core takes `ready` as its first picture) */
  reportsPictures: boolean;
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

export interface Want {
  /** Retries keep the same generation. */
  readonly gen: Gen;
  /** Null leaves position alone, including for an unseekable source. */
  readonly pos: { readonly frame: number; readonly gen: Gen; readonly land?: number } | null;
  readonly playing: boolean;
  readonly rate: number;
  readonly loop: boolean;
  readonly follow: string | null;
  readonly hidden: boolean;
}

export interface Have {
  readonly facts: DecoderFacts;
  readonly applied: { readonly controls: Gen | null; readonly pos: Gen | null };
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
  tick(now: number): void;
  play(): void;
  pause(): void;
  seekFrame(frame: number, stepping?: boolean, land?: number): void;
  seekTime(time: number, stepping?: boolean, preview?: boolean, land?: number): void;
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

export interface LegacyDecoder {
  firstShown?: boolean;
  ready?: boolean;
  shown?: number;
  shownCount?: number;
  shownStale?: boolean;
  seekTarget?: number | null;
  n?: number;
  eof?: boolean;
  waitPic?: boolean;
  catchUp?: boolean;
  skipping?: boolean;
  bitmaps?: unknown;
  playing?: boolean;
  vmode?: string;
  loop?: boolean;
  gen?: number;
  currentFrame?(): number;
  playbackPhase?(): DecoderPhase;
  isPlaying?(): boolean;
  settled?(): boolean;
  setLoop?(loop: boolean): void;
}

export type Decoder = Partial<DecoderPort> & LegacyDecoder;

const UNKNOWN: DecoderFacts = Object.freeze({
  gen: 0,
  ready: false,
  reportsPictures: true,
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

function legacyFacts(p: LegacyDecoder): DecoderFacts {
  const has = (k: keyof LegacyDecoder) => p[k] !== undefined;
  const frame = typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : NaN;
  const playing =
    typeof p.isPlaying === 'function' ? !!p.isPlaying() : typeof p.playing === 'boolean' ? p.playing : null;
  const pendingSeek = p.seekTarget !== null && p.seekTarget !== undefined;
  const presented = p.firstShown === true || (typeof p.shown === 'number' && p.shown >= 0) || Number(p.shownCount) > 0;
  let busy: boolean;
  if (typeof p.settled === 'function') busy = !p.settled();
  else if (playing) busy = true;
  // A frame player draws its target once the picture has arrived and decoded: until then each tick looks again.
  else if (typeof p.shown === 'number' && p.bitmaps && Number.isFinite(frame) && p.shown !== frame) busy = true;
  else busy = pendingSeek || !!p.shownStale;
  const owesFrame = !('seekTarget' in p)
    ? busy
    : pendingSeek || !!p.shownStale || !!p.catchUp || !!p.skipping || (p.firstShown === false && !p.eof);
  const shown = presented ? (p.bitmaps ? p.shown : frame) : null;
  return {
    gen: Number(p.gen) || 0,
    ready: !!p.ready,
    reportsPictures: has('firstShown') || has('shown'),
    presented,
    shown: typeof shown === 'number' && Number.isFinite(shown) ? shown : null,
    shownCount: Number(p.shownCount) || 0,
    frame,
    frames: Number(p.n) || 0,
    playing,
    phase: typeof p.playbackPhase === 'function' ? p.playbackPhase() : null,
    pendingSeek,
    stale: p.shownStale === true && p.vmode !== 'none',
    owesFrame,
    busy,
    waitingPicture: !!p.waitPic,
    previewReady: false,
    loop: typeof p.loop === 'boolean' ? p.loop : null,
  };
}

/** A decoder that throws reads as one that knows nothing yet. */
export function factsOf(p: Decoder | null | undefined): DecoderFacts {
  if (!p) return UNKNOWN;
  try {
    return typeof p.portFacts === 'function' ? p.portFacts() : legacyFacts(p);
  } catch {
    return UNKNOWN;
  }
}

export function applyLoop(p: Decoder, loop: boolean) {
  if (typeof p.setLoop === 'function') p.setLoop(loop);
  else p.loop = loop;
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
