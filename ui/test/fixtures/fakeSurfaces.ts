import { signal, type Signal } from '@preact/signals-core';
import { NullVideoSink } from '../../../media/engine/index';
import type { ClipSurfacePort, PlaybackClockSnapshot } from '../../src/lib/clock';
import type { PictureTiming } from '../../src/lib/overlayTrack';
import { clockAt } from './fakeSession';

export interface ShownFields {
  readonly sourceTime: number;
  readonly rotation?: number;
  readonly timing?: PictureTiming;
}

export interface FakeSurfaces extends ClipSurfacePort {
  readonly clockState: Signal<PlaybackClockSnapshot>;
  /** Creates the clip's canvas, as the decoder does when it opens the clip. */
  open(clipId: string): HTMLCanvasElement;
  /** Puts a picture of the clip on screen through a real sink, which tells the watchers in the same turn. */
  present(clipId: string, shown: ShownFields): void;
  /** How many watch the clip's pictures. */
  watchers(clipId: string): number;
}

export function fakeSurfaces(clipIds: readonly string[] = []): FakeSurfaces {
  const canvases = new Map<string, HTMLCanvasElement>();
  const sinks = new Map<string, NullVideoSink>();
  const timings = new Map<string, PictureTiming>();
  const clockState = signal(clockAt(0));
  const open = (clipId: string): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.dataset['clip'] = clipId;
    canvas.width = 64;
    canvas.height = 36;
    canvases.set(clipId, canvas);
    return canvas;
  };
  const sinkOf = (clipId: string): NullVideoSink => {
    const sink = sinks.get(clipId) ?? new NullVideoSink();
    sinks.set(clipId, sink);
    return sink;
  };
  for (const id of clipIds) open(id);
  return {
    clockState,
    clock: clockState,
    open,
    canvasOf: (clipId) => canvases.get(clipId) ?? null,
    present(clipId, { sourceTime, rotation = 0, timing = 'source' }) {
      timings.set(clipId, timing);
      const size = { width: 64, height: 36 };
      sinkOf(clipId).presentYuv(size, {
        ...size,
        pts: sourceTime,
        srcPts: sourceTime,
        sourceTime,
        frame: null,
        sourceWidth: 64,
        sourceHeight: 36,
        rotation,
        quality: 'full',
        gen: 0,
      });
    },
    watchers: (clipId) => sinkOf(clipId).listenerCount,
    picture(clipId) {
      const committed = sinkOf(clipId).committed();
      return committed ? { ...committed, timing: timings.get(clipId) ?? 'source' } : null;
    },
    onPicture: (clipId, poke) => sinkOf(clipId).onPresented(poke),
  };
}
