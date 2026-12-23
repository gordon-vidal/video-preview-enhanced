import { signal, type ReadonlySignal, type Signal } from '@preact/signals-core';
import type { ClipId } from '../session/contracts';
import type { ShownPicture } from '../ui/PictureProvenance';
import type { ClipSurfacePort, PlaybackClockSnapshot } from '../ui/view-mount';
import type { PresentationHub } from './PresentationHub';
import type { PageEngine } from './types';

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

export interface ClipSurfacesDeps {
  canvasOf(clipId: ClipId): HTMLCanvasElement | null;
  tiles(): readonly ClipId[];
  readonly feed: PlaybackClockFeed;
  readonly presentations: Pick<PresentationHub, 'picture' | 'onPicture'>;
  readonly engine: Pick<PageEngine, 'thumbnail' | 'thumbnailLeave'>;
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

  picture(clipId: ClipId): ShownPicture | null {
    return this.deps.presentations.picture(clipId);
  }

  onPicture(clipId: ClipId, poke: () => void): () => void {
    return this.deps.presentations.onPicture(clipId, poke);
  }

  drawPreview(target: HTMLCanvasElement, clipId: ClipId, seconds: number, shown: (frame: number) => void): boolean {
    if (this.mountSignal.aborted || !Number.isFinite(seconds) || !this.deps.tiles().includes(clipId)) return false;
    this.deps.engine.thumbnail(clipId, Math.max(0, seconds), target, false, shown);
    return true;
  }

  leavePreview(immediate: boolean): void {
    if (!this.mountSignal.aborted) this.deps.engine.thumbnailLeave(immediate);
  }
}
