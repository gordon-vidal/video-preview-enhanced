import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import type { ClipId, IPagePlatform, TileSizeReport } from './session';

/**
 * Lends the decoder's canvases to the stage's tile slots. `version` bumps whenever a slot's canvas, or its size,
 * changes, so the tile size report follows.
 */
export class CanvasSlots {
  version = $state(0);
  readonly #canvasOf: (clipId: ClipId) => HTMLCanvasElement | null;
  readonly #watch: () => void;

  /** `watch` reads the session and clock updates after which every slot asks for its canvas again. */
  constructor(canvasOf: (clipId: ClipId) => HTMLCanvasElement | null, watch: () => void) {
    this.#canvasOf = canvasOf;
    this.#watch = watch;
  }

  /**
   * A decoder that restarts under the same clip brings a new canvas, so every session or clock update asks again;
   * the same element is left where it is.
   */
  slot(clipId: ClipId): Attachment<HTMLElement> {
    return (node) => {
      let shownCanvas: HTMLCanvasElement | null = null;
      let sizeObserver: MutationObserver | null = null;
      const watchCanvas = (canvas: HTMLCanvasElement | null): void => {
        sizeObserver?.disconnect();
        sizeObserver = null;
        if (!canvas) return;
        sizeObserver = new MutationObserver(() => {
          this.version += 1;
        });
        sizeObserver.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
      };
      const off = $effect.root(() => {
        $effect(() => {
          this.#watch();
          const canvas = this.#canvasOf(clipId);
          if (canvas === shownCanvas) return;
          if (shownCanvas?.parentNode === node) shownCanvas.remove();
          shownCanvas = canvas;
          watchCanvas(canvas);
          if (canvas && canvas.parentNode !== node) node.append(canvas);
          this.version += 1;
        });
      });
      return () => {
        off();
        sizeObserver?.disconnect();
        sizeObserver = null;
        if (shownCanvas?.parentNode === node) shownCanvas.remove();
        shownCanvas = null;
      };
    };
  }
}

/**
 * Reports the tile sizes to the platform on every resize of `node` and whenever what `watch` reads changes; `fast`
 * is read without tracking at each report.
 */
export function observeTileSize(
  node: HTMLElement,
  platform: Pick<IPagePlatform, 'reportTileSize'>,
  read: () => TileSizeReport | null,
  fast: () => boolean,
  watch: () => void,
): () => void {
  const report = (): void => platform.reportTileSize(read, untrack(fast));
  const observer = new ResizeObserver(report);
  observer.observe(node);
  const off = $effect.root(() => {
    $effect(() => {
      watch();
      report();
    });
  });
  return () => {
    off();
    observer.disconnect();
  };
}
