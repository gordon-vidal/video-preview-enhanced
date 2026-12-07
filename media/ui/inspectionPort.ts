import type { ReadonlySignal } from '@preact/signals-core';
import type { ChapterMark, InspectionControls } from '../session/HostPorts';
import type { PixelRead, PixelTarget } from './PixelProbe';

export interface ScopesHandle {
  /** Call every animation frame while shown; it samples at most every 100 ms while playing. */
  tick(now: number): void;
  dispose(): void;
}

/** The X-ray strip's elements, which the Svelte bar owns and media/xray.js draws into. */
export interface XrayParts {
  readonly canvas: HTMLCanvasElement;
  readonly legend: HTMLElement;
  readonly tip: HTMLElement;
  readonly hoverTarget: HTMLElement;
}

export interface XrayHandle {
  dispose(): void;
}

/** media/page/InspectionSurface.ts: the legacy tools' switches plus the page's pictures, scopes and X-ray strip. */
export interface InspectionPort extends InspectionControls {
  readonly chapters: ReadonlySignal<readonly ChapterMark[]>;
  /** Changes when a paused exact frame lands (Live transcode): the pixel overlay reads its pixels again. */
  readonly exactFrames?: ReadonlySignal<number>;
  /** Scopes over `source` (a clip canvas from ClipSurfacePort.canvasOf) drawn into `view`; null when unavailable. */
  createScopes(view: HTMLCanvasElement, source: HTMLCanvasElement): ScopesHandle | null;
  /** The strip is X-ray's while the handle lives; dispose() ends its worker too. */
  createXray(parts: XrayParts): XrayHandle;
  /** The clock tile's picture on screen and its pixel size (the exact frame's when one is held). */
  picture(): PixelTarget | null;
  /** (x, y) are picture pixels. */
  probe(x: number, y: number): PixelRead | null;
  /** The pixel grid is drawn for one picture only. */
  gridAllowed(): boolean;
}

