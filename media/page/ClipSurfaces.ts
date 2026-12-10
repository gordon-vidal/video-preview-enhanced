import { signal, type ReadonlySignal, type Signal } from '@preact/signals-core';
import type { ClipId } from '../session/contracts';
import { ClipGenerations } from '../ui/CaptureTicket';
import type { ClipSurfacePort, PlaybackClockSnapshot } from '../ui/view-mount';

/** Reads a canvas's pixels; the root's own reader draws the picture into a 2D scratch canvas. */
export interface PixelReader {
  read(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<ImageData | null>;
}

export const STOPPED_CLOCK: PlaybackClockSnapshot = Object.freeze({
  time: 0,
  frame: 0,
  duration: 0,
  frames: 0,
  fps: 0,
  playing: false,
  bufferedEnd: 0,
});

const sameClock = (a: PlaybackClockSnapshot, b: PlaybackClockSnapshot): boolean =>
  a.time === b.time &&
  a.frame === b.frame &&
  a.duration === b.duration &&
  a.frames === b.frames &&
  a.fps === b.fps &&
  a.playing === b.playing &&
  a.bufferedEnd === b.bufferedEnd;

/** The page's playback clock as one signal: set from playback events and ticks only, so it rests when they do. */
export class PlaybackClockFeed {
  private readonly value: Signal<PlaybackClockSnapshot> = signal(STOPPED_CLOCK);

  get clock(): ReadonlySignal<PlaybackClockSnapshot> {
    return this.value;
  }

  update(next: PlaybackClockSnapshot): void {
    if (!sameClock(this.value.peek(), next)) this.value.value = next;
  }
}

/** The engine's seek thumbnails (media/player-engine-adapter.js thumbnail / thumbnailLeave). */
export interface PreviewPainter {
  /** False when the engine has no thumbnails. */
  show(clipId: ClipId, seconds: number, target: HTMLCanvasElement): boolean;
  leave(immediate: boolean): void;
}

export interface ClipSurfacesDeps {
  /** The decoder that shows the clip now, as an identity: a restart under the same clip id is a new one. */
  decoderOf(clipId: ClipId): object | null;
  canvasOf(clipId: ClipId): HTMLCanvasElement | null;
  tiles(): readonly ClipId[];
  readonly feed: PlaybackClockFeed;
  readonly reader: PixelReader;
  readonly preview?: PreviewPainter | null;
}

/** One mount's surfaces: its reads end with its scope. */
export class ClipSurfaces implements ClipSurfacePort {
  private readonly generations: ClipGenerations;

  constructor(
    private readonly deps: ClipSurfacesDeps,
    private readonly mountSignal: AbortSignal,
  ) {
    this.generations = new ClipGenerations(deps.tiles);
  }

  get clock(): ReadonlySignal<PlaybackClockSnapshot> {
    return this.deps.feed.clock;
  }

  /** Called on every change of the shown tiles: a clip that left and came back between two reads is a new one. */
  tilesChanged(): void {
    this.generations.sync();
  }

  canvasOf(clipId: ClipId): HTMLCanvasElement | null {
    return this.deps.canvasOf(clipId);
  }

  drawPreview(target: HTMLCanvasElement, clipId: ClipId, seconds: number): boolean {
    const painter = this.deps.preview;
    if (!painter || this.mountSignal.aborted || !Number.isFinite(seconds) || !this.deps.tiles().includes(clipId))
      return false;
    return painter.show(clipId, Math.max(0, seconds), target);
  }

  leavePreview(immediate: boolean): void {
    if (!this.mountSignal.aborted) this.deps.preview?.leave(immediate);
  }

  async readPixels(clipId: ClipId): Promise<ImageData | null> {
    const decoder = this.deps.decoderOf(clipId);
    const canvas = this.deps.canvasOf(clipId);
    const ticket = this.generations.ticket(clipId, [this.mountSignal]);
    if (!ticket || !decoder || !canvas || !ticket.live()) return null;
    const still = () => ticket.live() && this.deps.decoderOf(clipId) === decoder;
    const signal = this.mountSignal;
    let end = (): void => {};
    const ended = new Promise<null>((resolve) => {
      end = () => resolve(null);
    });
    signal.addEventListener('abort', end, { once: true });
    let pixels: ImageData | null = null;
    try {
      pixels = await Promise.race([this.deps.reader.read(canvas, signal), ended]);
    } catch {
      return null;
    } finally {
      signal.removeEventListener('abort', end);
    }
    return still() ? pixels : null;
  }
}

/** Draws the decoder's canvas (2D or WebGL) into a 2D scratch canvas and reads it back. */
export class CanvasPixelReader implements PixelReader {
  constructor(private readonly doc: Document) {}

  async read(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<ImageData | null> {
    const { width, height } = canvas;
    if (!(width > 0 && height > 0) || signal.aborted) return null;
    const source: CanvasImageSource =
      typeof createImageBitmap === 'function' ? await createImageBitmap(canvas) : canvas;
    try {
      if (signal.aborted) return null;
      const scratch = this.doc.createElement('canvas');
      scratch.width = width;
      scratch.height = height;
      const ctx = scratch.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(source, 0, 0);
      return ctx.getImageData(0, 0, width, height);
    } finally {
      if ('close' in source && typeof source.close === 'function') source.close();
    }
  }
}
