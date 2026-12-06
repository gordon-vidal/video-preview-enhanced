import type { ReadonlySignal } from '@preact/signals-core';
import type { ClipId, IPagePlatform, ISessionController } from '../session/contracts';
import type { MountScope } from './ViewShell';

export interface PlaybackClockSnapshot {
  readonly time: number;
  readonly frame: number;
  readonly duration: number;
  readonly frames: number;
  readonly fps: number;
  readonly playing: boolean;
  readonly bufferedEnd: number;
}

export interface ClipSurfacePort {
  canvasOf(clipId: ClipId): HTMLCanvasElement | null;
  readonly clock: ReadonlySignal<PlaybackClockSnapshot>;
  /** Resolves null when the clip has no decoded picture yet. */
  readPixels(clipId: ClipId): Promise<ImageData | null>;
}

export interface PageViewContext {
  readonly root: HTMLElement;
  /** Lent by the composition root, which disposes it after the view. */
  readonly session: ISessionController;
  /** Lent by the composition root, which disposes it after the session. */
  readonly platform: IPagePlatform;
  readonly surfaces: ClipSurfacePort;
  readonly scope: MountScope;
}

export interface PageViewHandle {
  /** Must be idempotent. */
  dispose(): void;
}

export type PageViewMount = (ctx: PageViewContext) => PageViewHandle;
