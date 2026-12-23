import type { ReadonlySignal } from '@preact/signals-core';
import type { ClipId, IPagePlatform, ISessionController } from '../session/contracts';
import type { ShownPicture } from './PictureProvenance';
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
  /** The clip's picture on screen now; null before its first one and while its decoder is being replaced. */
  picture(clipId: ClipId): ShownPicture | null;
  /**
   * `poke` runs in the turn a picture of the clip is drawn, and when its decoder comes, goes or is replaced: read
   * picture() then. Returns the unsubscribe.
   */
  onPicture(clipId: ClipId, poke: () => void): () => void;
  /** Event-driven: updated every animation frame while playing, idle when paused. */
  readonly clock: ReadonlySignal<PlaybackClockSnapshot>;
  /**
   * Paints the clip's picture at `seconds` into the seek preview, now or once it is decoded; false when there is
   * none to wait for. `shown` hears the frame of each decoded picture painted (the nearest the cache has, which
   * may differ from the one asked for). A later call or leavePreview() drops a paint still due.
   */
  drawPreview?(target: HTMLCanvasElement, clipId: ClipId, seconds: number, shown: (frame: number) => void): boolean;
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
  /** Toggles the sidebar's Media info for the page's I key; false without one or once disposed. */
  showMediaInfo?(): boolean;
}

export type PageViewMount = (ctx: PageViewContext) => PageViewHandle;
