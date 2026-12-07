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
  /** Event-driven: updated every animation frame while playing, idle when paused. */
  readonly clock: ReadonlySignal<PlaybackClockSnapshot>;
  /** null when the clip changed or the mount ended during the read. */
  readPixels(clipId: ClipId): Promise<ImageData | null>;
  /**
   * Paints the clip's picture at `seconds` into the seek preview, now or once it is decoded; false when there is
   * none to wait for. A later call or leavePreview() drops a paint still due.
   */
  drawPreview?(target: HTMLCanvasElement, clipId: ClipId, seconds: number): boolean;
  /** The seek preview closed; `immediate`: also stop what the decoder fetches for it. */
  leavePreview?(immediate: boolean): void;
}

/** What the composition root lends a view: no host messages, no webview API, no window globals. */
export interface PageViewContext {
  readonly root: HTMLElement;
  readonly session: ISessionController;
  readonly platform: IPagePlatform;
  readonly surfaces: ClipSurfacePort;
  readonly scope: MountScope;
}

/** `dispose()` is idempotent and leaves the session and the platform intact. */
export interface PageViewHandle {
  dispose(): void;
}

export type PageViewMount = (ctx: PageViewContext) => PageViewHandle;
