import { signal, type ReadonlySignal, type Signal } from '@preact/signals-core';
import type { ClipId } from '../session/contracts';
import type { ClipSurfacePort, PlaybackClockSnapshot } from '../ui/view-mount';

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
  /** False when the engine has no thumbnails; `shown` hears the frame of each decoded picture drawn. */
  show(clipId: ClipId, seconds: number, target: HTMLCanvasElement, shown: (frame: number) => void): boolean;
  leave(immediate: boolean): void;
}

export interface ClipSurfacesDeps {
  canvasOf(clipId: ClipId): HTMLCanvasElement | null;
  tiles(): readonly ClipId[];
  readonly feed: PlaybackClockFeed;
  readonly preview?: PreviewPainter | null;
}

/** One mount's surfaces: its seek previews end with its scope. */
export class ClipSurfaces implements ClipSurfacePort {
  constructor(
    private readonly deps: ClipSurfacesDeps,
    private readonly mountSignal: AbortSignal,
  ) {}

  get clock(): ReadonlySignal<PlaybackClockSnapshot> {
    return this.deps.feed.clock;
  }

  canvasOf(clipId: ClipId): HTMLCanvasElement | null {
    return this.deps.canvasOf(clipId);
  }

  drawPreview(target: HTMLCanvasElement, clipId: ClipId, seconds: number, shown: (frame: number) => void): boolean {
    const painter = this.deps.preview;
    if (!painter || this.mountSignal.aborted || !Number.isFinite(seconds) || !this.deps.tiles().includes(clipId))
      return false;
    return painter.show(clipId, Math.max(0, seconds), target, shown);
  }

  leavePreview(immediate: boolean): void {
    if (!this.mountSignal.aborted) this.deps.preview?.leave(immediate);
  }
}
