import type { EpochTracker } from './epoch';

/** How the picture reaches the page: the same names as DecoderPort's `info().kind`. */
export type RenditionRoute = 'webcodecs' | 'wasm' | 'native' | 'remote';

/** What is decoded: a change is an explicit event (ADR 0012's coordinator keys tiles on it). */
export interface Rendition {
  readonly width: number;
  readonly height: number;
  readonly lossy: boolean;
  readonly route: RenditionRoute;
}

/** The read channel to the worker: at most one request in flight, and EOF only after the decoders flushed. */
export type ReadState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'requesting' }
  | { readonly kind: 'flushing'; readonly flush: FlushToken }
  | { readonly kind: 'eof' };

/** A failed WebCodecs decoder resumed in place: reads and EOF wait until the worker has rewound. */
export type RereadState =
  | { readonly kind: 'none' }
  | { readonly kind: 'rereading'; readonly gen: number; readonly eofHeld: boolean };

export type SoftwareCause = 'decode-errors' | 'open-gop';

/** WebCodecs → software: each way out is taken once per player. */
export type RecoveryState =
  | { readonly kind: 'none' }
  | { readonly kind: 'reconfiguring' }
  | { readonly kind: 'switching' }
  | { readonly kind: 'software'; readonly cause: SoftwareCause }
  | { readonly kind: 'failed'; readonly error: string };

/** Playing on a starved picture: the clock holds until the picture flows again. */
export type RebufferState =
  | { readonly kind: 'flowing' }
  | { readonly kind: 'waiting'; readonly sinceMs: number; readonly at: number | undefined };

export interface LiveState {
  readonly kind: 'live';
  readonly read: ReadState;
  readonly reread: RereadState;
  readonly recovery: RecoveryState;
  readonly rebuffer: RebufferState;
  readonly rendition: Rendition | null;
  readonly rewinds: number;
}

export type PipelineState = LiveState | { readonly kind: 'disposed' };

/** The presentation and rewind count an EOF flush began in: a seek or a rewind since then voids it. */
export interface FlushToken {
  readonly gen: number;
  readonly rewinds: number;
}

export type FlushOutcome = 'stale' | 'rewound' | 'held' | 'eof';
export type RereadOutcome = 'stale' | 'rewound' | 'resumed' | 'eof';
export type RestoredRead = 'idle' | 'requesting' | 'eof';

export interface RebufferInput {
  readonly nowMs: number;
  /** The producer said the picture ends (a remote stream's last batch). */
  readonly videoEnd: boolean;
  /** Seconds of picture queued, first to last plus one frame; null when the queue is empty. */
  readonly queuedS: number | null;
  /** The queue can still grow (bytes under the budget). */
  readonly room: boolean;
}

export interface DecodePipelineOptions {
  readonly rebufferS?: number;
  readonly rebufferMaxMs?: number;
}

/** Measured: resuming on the first frame back bounced and crackled; 0.4 s queued rides out link jitter. */
export const REBUFFER_S = 0.4;
export const REBUFFER_MAX_MS = 2500;
const REBUFFER_STREAK_MS = 15000;
const REBUFFER_GROWN_MAX_S = 3.2;
const REBUFFER_GROWN_MAX_MS = 8000;

const IDLE: ReadState = Object.freeze({ kind: 'idle' });
const REQUESTING: ReadState = Object.freeze({ kind: 'requesting' });
const EOF: ReadState = Object.freeze({ kind: 'eof' });
const NO_REREAD: RereadState = Object.freeze({ kind: 'none' });
const NO_RECOVERY: RecoveryState = Object.freeze({ kind: 'none' });
const FLOWING: RebufferState = Object.freeze({ kind: 'flowing' });
const DISPOSED: PipelineState = Object.freeze({ kind: 'disposed' });

const sameRendition = (a: Rendition | null, b: Rendition): boolean =>
  !!a && a.width === b.width && a.height === b.height && a.lossy === b.lossy && a.route === b.route;

/**
 * The decode pipeline's lifecycle as one typed state, driven by events from media/engine.js. Every event names the
 * presentation it belongs to through the EpochTracker: a reply to an older one, or any event after dispose, is dropped.
 */
export class DecodePipeline {
  private live: LiveState | null;
  private readonly rebufferS: number;
  private readonly rebufferMaxMs: number;
  private watermarkS: number;
  private lastWaitMs: number | null = null;

  constructor(
    private readonly epochs: EpochTracker,
    options: DecodePipelineOptions = {},
  ) {
    this.rebufferS = options.rebufferS ?? REBUFFER_S;
    this.rebufferMaxMs = options.rebufferMaxMs ?? REBUFFER_MAX_MS;
    this.watermarkS = this.rebufferS;
    this.live = epochs.disposed
      ? null
      : Object.freeze({
          kind: 'live',
          read: IDLE,
          reread: NO_REREAD,
          recovery: NO_RECOVERY,
          rebuffer: FLOWING,
          rendition: null,
          rewinds: 0,
        });
  }

  get state(): PipelineState {
    return this.live ?? DISPOSED;
  }

  get disposed(): boolean {
    return this.live === null || this.epochs.disposed;
  }

  /** A read or an EOF flush is in flight. */
  get requesting(): boolean {
    const kind = this.live?.read.kind;
    return kind === 'requesting' || kind === 'flushing';
  }

  get eof(): boolean {
    return this.live?.read.kind === 'eof';
  }

  get drained(): boolean {
    return this.eof && !this.rereading && !this.recovering;
  }

  private get recovering(): boolean {
    const kind = this.live?.recovery.kind;
    return kind === 'reconfiguring' || kind === 'switching';
  }

  /** A re-read for the shown presentation is pending: packets read before the rewind must not reach the decoder. */
  get rereading(): boolean {
    const r = this.live?.reread;
    return r?.kind === 'rereading' && this.epochs.isPresentation(r.gen);
  }

  /** Nothing in flight, not at the end, no re-read pending: the worker may be asked for more. */
  get canRead(): boolean {
    return !this.disposed && this.live?.read.kind === 'idle' && !this.rereading;
  }

  get waitingForPicture(): boolean {
    return this.live?.rebuffer.kind === 'waiting';
  }

  /** Where the clock holds while a dry remote stream refills. */
  get heldAt(): number | undefined {
    const r = this.live?.rebuffer;
    return r?.kind === 'waiting' ? r.at : undefined;
  }

  get recovery(): RecoveryState {
    return this.live?.recovery ?? NO_RECOVERY;
  }

  get rendition(): Rendition | null {
    return this.live?.rendition ?? null;
  }

  get rewinds(): number {
    return this.live?.rewinds ?? 0;
  }

  // ---- read channel ----------------------------------------------------------------------------------------------

  /** The engine asks the worker for more. */
  request(): boolean {
    if (!this.live || !this.canRead) return false;
    return this.set({ read: REQUESTING });
  }

  /** The producer answered the read in flight (a batch, a seeked, a native frame, an error). An EOF flush waits on. */
  answered(): boolean {
    if (this.live?.read.kind !== 'requesting') return false;
    return this.set({ read: IDLE });
  }

  /** A seek, skip or rebuilt request: a new read is in flight and the end is no longer reached. */
  restart(): boolean {
    if (!this.live) return false;
    return this.set({ read: REQUESTING, reread: NO_REREAD });
  }

  /** The worker rewound (a track switch, a re-read): the end is not reached any more and a running flush is void. */
  rewound(): boolean {
    if (!this.live) return false;
    const { read } = this.live;
    return this.set({ read: read.kind === 'eof' ? IDLE : read, rewinds: this.live.rewinds + 1 });
  }

  /** The producer's last batch: the decoders flush before the end counts. */
  beginFlush(): FlushToken | null {
    if (!this.live) return null;
    const flush: FlushToken = Object.freeze({ gen: this.epochs.presentation, rewinds: this.live.rewinds });
    this.set({ read: Object.freeze({ kind: 'flushing', flush }) });
    return flush;
  }

  /**
   * The flush began with `token` finished: the end is reached unless a seek, rewind or re-read came in between, or
   * WebCodecs is giving way to software (the failed decoder did not reach the end; the recovery seeks again).
   */
  flushed(token: FlushToken): FlushOutcome {
    const live = this.live;
    if (!live || this.disposed || !this.epochs.isPresentation(token.gen)) return 'stale';
    if (live.read.kind !== 'flushing' || live.read.flush !== token) return 'stale';
    if (token.rewinds !== live.rewinds) {
      this.set({ read: IDLE });
      return 'rewound';
    }
    if (this.rereading && live.reread.kind === 'rereading') {
      this.set({ read: IDLE, reread: Object.freeze({ ...live.reread, eofHeld: true }) });
      return 'held';
    }
    if (this.recovering) {
      this.set({ read: live.recovery.kind === 'switching' ? REQUESTING : IDLE });
      return 'held';
    }
    this.set({ read: EOF });
    return 'eof';
  }

  /** Runs `then` with the outcome once every decoder flushed, unless the pipeline is disposed first. */
  whenFlushed(flushes: readonly Promise<unknown>[], then: (outcome: FlushOutcome) => void): FlushToken | null {
    const settled = flushes.map((f) => f.catch(() => undefined));
    const token = this.beginFlush();
    if (!token) return null;
    void Promise.all(settled).then(() => {
      const outcome = this.flushed(token);
      if (outcome !== 'stale') then(outcome);
    });
    return token;
  }

  /** A player rebuilt from state, or a harness, sets the read channel directly. */
  restoreRead(read: RestoredRead): void {
    if (!this.live) return;
    this.set({ read: read === 'eof' ? EOF : read === 'requesting' ? REQUESTING : IDLE });
  }

  // ---- WebCodecs recovery ----------------------------------------------------------------------------------------

  /** A failed decoder resumes in place: reads and EOF wait for the worker's rewind. Returns the gen to stamp. */
  beginReread(): number | null {
    if (!this.live || this.disposed) return null;
    const gen = this.epochs.presentation;
    const prev = this.live.reread;
    const eofHeld = prev.kind === 'rereading' && prev.gen === gen ? prev.eofHeld : false;
    this.set({ reread: Object.freeze({ kind: 'rereading', gen, eofHeld }) });
    return gen;
  }

  /** The worker's answer to a re-read: on 'eof', the end it held back is reached after all (flush again). */
  rereadDone(gen: unknown, rewound: boolean): RereadOutcome {
    const live = this.live;
    if (!live || !this.epochs.isPresentation(gen) || !this.rereading || live.reread.kind !== 'rereading')
      return 'stale';
    const held = live.reread.eofHeld;
    this.set({ reread: NO_REREAD });
    if (rewound) {
      this.rewound();
      return 'rewound';
    }
    return held ? 'eof' : 'resumed';
  }

  /** WebCodecs keeps failing: the worker is configured for software and its 'configured' reply seeks again. */
  reconfigure(): boolean {
    if (this.live?.recovery.kind !== 'none') return false;
    return this.set({ recovery: Object.freeze({ kind: 'reconfiguring' }) });
  }

  /** The worker's 'configured', or its 'config' error ('failed' means the reply was lost; the worker already decodes in software): true when it answers a reconfigure (the caller seeks again). */
  configured(error?: string): boolean {
    if (this.live?.recovery.kind !== 'reconfiguring') return false;
    const recovery: RecoveryState =
      error === undefined ? { kind: 'software', cause: 'decode-errors' } : { kind: 'failed', error };
    return this.set({ recovery: Object.freeze(recovery) });
  }

  /** Open GOP without an IDR to start WebCodecs at: no reads until the worker's 'videoMode' answers. */
  switchToSoftware(): boolean {
    if (this.live?.recovery.kind !== 'none') return false;
    return this.set({ recovery: Object.freeze({ kind: 'switching' }), read: REQUESTING });
  }

  /** The worker's 'videoMode': true when the software decoder took over (the caller seeks again). */
  videoMode(ok: boolean, error = ''): boolean {
    if (this.live?.recovery.kind !== 'switching') return false;
    if (ok) return this.set({ recovery: Object.freeze({ kind: 'software', cause: 'open-gop' }) });
    this.set({
      recovery: Object.freeze({ kind: 'failed', error }),
      ...(this.live.read.kind === 'requesting' ? { read: IDLE } : {}),
    });
    return false;
  }

  // ---- rebuffer --------------------------------------------------------------------------------------------------

  /** Starved: hold the clock for the picture. `at` (a dry remote stream) is where it holds. True when the wait began. */
  holdForPicture(nowMs: number, at?: number): boolean {
    const live = this.live;
    if (!live) return false;
    const r = live.rebuffer;
    if (r.kind === 'waiting') {
      if (at !== undefined && at !== r.at) this.set({ rebuffer: Object.freeze({ ...r, at }) });
      return false;
    }
    const streak = this.lastWaitMs !== null && nowMs - this.lastWaitMs < REBUFFER_STREAK_MS;
    this.watermarkS = streak ? Math.min(REBUFFER_GROWN_MAX_S, this.watermarkS * 2) : this.rebufferS;
    this.lastWaitMs = nowMs;
    return this.set({ rebuffer: Object.freeze({ kind: 'waiting', sinceMs: nowMs, at }) });
  }

  get rebufferTarget(): number {
    return this.watermarkS;
  }

  /** The picture flows again (or a seek, pause or clock handoff ends the wait). */
  releasePicture(): boolean {
    if (this.live?.rebuffer.kind !== 'waiting') return false;
    return this.set({ rebuffer: FLOWING });
  }

  /**
   * A dry remote stream refilling: false once the watermark is queued (REBUFFER_S, doubled for each rebuffer soon after
   * another), at the end, when the queue cannot grow, or after REBUFFER_MAX_MS, scaled likewise (never forever).
   */
  rebuffering(input: RebufferInput): boolean {
    const live = this.live;
    if (!live || live.read.kind === 'eof' || input.videoEnd) return false;
    const since = live.rebuffer.kind === 'waiting' ? live.rebuffer.sinceMs : 0;
    const grown = this.watermarkS / this.rebufferS;
    const maxMs = grown > 1 ? Math.min(REBUFFER_GROWN_MAX_MS, this.rebufferMaxMs * grown) : this.rebufferMaxMs;
    if (input.nowMs - since >= maxMs) return false;
    if (input.queuedS === null) return true;
    if (input.queuedS >= this.watermarkS) return false;
    return input.room;
  }

  // ---- rendition -------------------------------------------------------------------------------------------------

  /** The decoded rendition now: true when it differs from the last one (a new size, route or quality). */
  setRendition(next: Rendition): boolean {
    if (!this.live || sameRendition(this.live.rendition, next)) return false;
    return this.set({ rendition: Object.freeze({ ...next }) });
  }

  /** Ends the pipeline and its EpochTracker: every later event and late flush is dropped. */
  dispose(): void {
    if (!this.live) return;
    this.live = null;
    this.epochs.dispose();
  }

  private set(patch: Partial<Omit<LiveState, 'kind'>>): boolean {
    if (this.disposed || !this.live) return false;
    this.live = Object.freeze({ ...this.live, ...patch });
    return true;
  }
}
