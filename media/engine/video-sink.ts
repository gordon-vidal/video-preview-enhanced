import type { FrameLike, YuvBacking } from './types';

/** quick: a low-quality still while seeking; sharp: its replacement; full: a picture of the decode run. */
export type PictureQuality = 'quick' | 'sharp' | 'full';

/** What was put on screen, for consumers that must stay locked to the picture shown (scopes, inspector, annotations). */
export interface PresentationReceipt {
  readonly pts: number;
  readonly srcPts: number | null;
  /**
   * Seconds from the clip's first picture, by the source's own timestamp where the decoder has one: the time the
   * host's exact frame of this picture is asked for. Carried here because a quick still is on screen before the
   * decoder's shown time moves to it.
   */
  readonly sourceTime: number;
  readonly frame: number | null;
  /** The picture as drawn (a scaled native or Live transcode picture can be smaller than its source). */
  readonly width: number;
  readonly height: number;
  /** The source's own size: source-pixel annotations and the Pixel Inspector map through it. */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly rotation: number;
  readonly quality: PictureQuality;
  readonly gen: number;
  /** This sink's lifetime: unique in the page, so a recreated sink's revision 1 never matches an earlier one's. */
  readonly sink: number;
  /** Rises by one with every presentation of this sink. */
  readonly revision: number;
  /**
   * The `pts` of the picture of this sink that this presentation refines (a sharp still of it); null for a picture of
   * its own. The refined picture stays the same logical picture: nothing compares times within a tolerance to tell.
   */
  readonly replaces: number | null;
}

export type PresentationMeta = Omit<PresentationReceipt, 'revision' | 'sink' | 'replaces'> & {
  readonly replaces?: number;
};

const LIFETIMES = Symbol.for('vpe.sinkLifetimes');

/**
 * The next sink lifetime of this page. The frame player (media/playback/frame-player.ts) counts on the same global:
 * the engine and the playback core ship in separate bundles, so a module counter would repeat across them.
 */
export function nextSinkLifetime(): number {
  const next = Number(Reflect.get(globalThis, LIFETIMES) ?? 0) + 1;
  Reflect.set(globalThis, LIFETIMES, next);
  return next;
}

export type PresentedListener = (receipt: PresentationReceipt) => void;

/** A picture in memory: I420 planes (media/engine.js `yuv`). */
export interface YuvFrame extends YuvBacking {
  readonly width: number;
  readonly height: number;
}

/** Where LibavPlayer puts pictures. The caller keeps ownership of a VideoFrame: a sink never closes one. */
export interface VideoSink {
  presentVideoFrame(vf: FrameLike, meta: PresentationMeta): PresentationReceipt;
  presentYuv(yuv: YuvFrame, meta: PresentationMeta): PresentationReceipt;
  setRotation?(deg: number): void;
  setHdrPeak?(nits: number): void;
  onPresented(listener: PresentedListener): () => void;
  /** The picture on screen now: the last receipt, or null before the first. */
  committed(): PresentationReceipt | null;
  dispose(): void;
}

interface Entry {
  readonly fn: PresentedListener;
  live: boolean;
}

/** Numbers receipts and hands each to every listener; one listener's throw never stops the others. */
export class PresentedEmitter {
  private entries: Entry[] = [];
  private revision = 0;
  private last: PresentationReceipt | null = null;
  private disposed = false;
  readonly lifetime = nextSinkLifetime();

  /** onError: where a listener's throw goes (default: an unhandled rejection, so it is never silent). */
  constructor(
    private readonly onError: (err: unknown) => void = (err) => {
      void Promise.reject(err);
    },
  ) {}

  get lastRevision(): number {
    return this.revision;
  }

  get listenerCount(): number {
    return this.entries.length;
  }

  get committed(): PresentationReceipt | null {
    return this.last;
  }

  on(fn: PresentedListener): () => void {
    if (this.disposed) return () => {};
    const entry: Entry = { fn, live: true };
    // Copy on write: an emit in progress keeps its own list.
    this.entries = [...this.entries, entry];
    return () => {
      if (!entry.live) return;
      entry.live = false;
      this.entries = this.entries.filter((e) => e !== entry);
    };
  }

  emit(meta: PresentationMeta): PresentationReceipt {
    this.revision += 1;
    const receipt: PresentationReceipt = Object.freeze({
      ...meta,
      replaces: meta.replaces ?? null,
      sink: this.lifetime,
      revision: this.revision,
    });
    this.last = receipt;
    for (const entry of this.entries) {
      // A listener removed by an earlier one in this emit is not called.
      if (!entry.live) continue;
      try {
        entry.fn(receipt);
      } catch (err) {
        this.onError(err);
      }
    }
    return receipt;
  }

  dispose(): void {
    this.disposed = true;
    this.last = null;
    for (const e of this.entries) e.live = false;
    this.entries = [];
  }
}

/** Draws nothing: headless tests and players without a screen still get receipts. */
export class NullVideoSink implements VideoSink {
  protected readonly emitter: PresentedEmitter;
  rotation = 0;
  hdrPeak = 0;

  constructor(onError?: (err: unknown) => void) {
    this.emitter = new PresentedEmitter(onError);
  }

  presentVideoFrame(_vf: FrameLike, meta: PresentationMeta): PresentationReceipt {
    return this.emitter.emit(meta);
  }

  presentYuv(_yuv: YuvFrame, meta: PresentationMeta): PresentationReceipt {
    return this.emitter.emit(meta);
  }

  setRotation(deg: number): void {
    this.rotation = deg;
  }

  setHdrPeak(nits: number): void {
    this.hdrPeak = nits;
  }

  onPresented(listener: PresentedListener): () => void {
    return this.emitter.on(listener);
  }

  committed(): PresentationReceipt | null {
    return this.emitter.committed;
  }

  get listenerCount(): number {
    return this.emitter.listenerCount;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** What the sink needs of media/gl-renderer.js (its HDR twin and buffer handback stay inside the renderer). */
export interface RendererLike {
  drawFrame(vf: FrameLike): void;
  drawYuv(yuv: YuvFrame): void;
  setRotation(deg: number): void;
  hdrPeak: number;
}

/**
 * LibavPlayer's default sink: draws through its renderer, looked up on every call (tests wrap the renderer's
 * methods after construction). Disposing the sink leaves the renderer alone: the player owns it.
 */
export class RendererVideoSink implements VideoSink {
  private readonly emitter: PresentedEmitter;

  constructor(
    private readonly renderer: RendererLike,
    onError?: (err: unknown) => void,
  ) {
    this.emitter = new PresentedEmitter(onError);
  }

  presentVideoFrame(vf: FrameLike, meta: PresentationMeta): PresentationReceipt {
    this.renderer.drawFrame(vf);
    return this.emitter.emit(meta);
  }

  presentYuv(yuv: YuvFrame, meta: PresentationMeta): PresentationReceipt {
    this.renderer.drawYuv(yuv);
    return this.emitter.emit(meta);
  }

  setRotation(deg: number): void {
    this.renderer.setRotation(deg);
  }

  setHdrPeak(nits: number): void {
    this.renderer.hdrPeak = nits;
  }

  onPresented(listener: PresentedListener): () => void {
    return this.emitter.on(listener);
  }

  committed(): PresentationReceipt | null {
    return this.emitter.committed;
  }

  get listenerCount(): number {
    return this.emitter.listenerCount;
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
