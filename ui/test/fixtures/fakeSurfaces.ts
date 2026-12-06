import { signal, type Signal } from '@preact/signals-core';
import type { ClipSurfacePort, PlaybackClockSnapshot } from '../../src/lib/clock';
import { clockAt } from './fakeSession';

export interface FakeSurfaces extends ClipSurfacePort {
  readonly clockState: Signal<PlaybackClockSnapshot>;
  /** Creates the clip's canvas, as the decoder does when it opens the clip. */
  open(clipId: string): HTMLCanvasElement;
}

export function fakeSurfaces(clipIds: readonly string[] = []): FakeSurfaces {
  const canvases = new Map<string, HTMLCanvasElement>();
  const clockState = signal(clockAt(0));
  const open = (clipId: string): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.dataset['clip'] = clipId;
    canvas.width = 64;
    canvas.height = 36;
    canvases.set(clipId, canvas);
    return canvas;
  };
  for (const id of clipIds) open(id);
  return {
    clockState,
    clock: clockState,
    open,
    canvasOf: (clipId) => canvases.get(clipId) ?? null,
    readPixels: async () => null,
  };
}
