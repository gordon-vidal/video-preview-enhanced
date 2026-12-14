import type { ClipId, DockSide, LayoutView, PictureMode, TileView } from './session';

/** Cells per Grid layout, so a spare cell can offer "Add video". */
export const GRID_SLOTS: Readonly<Record<number, number>> = { 2: 2, 3: 4, 4: 4, 5: 6, 6: 6, 7: 9, 8: 9, 9: 9 };

export const GRID: Readonly<Record<number, string>> = {
  2: 'grid-cols-2 grid-rows-1',
  3: 'grid-cols-2 grid-rows-2',
  4: 'grid-cols-2 grid-rows-2',
  5: 'grid-cols-3 grid-rows-2',
  6: 'grid-cols-3 grid-rows-2',
  7: 'grid-cols-3 grid-rows-3',
  8: 'grid-cols-3 grid-rows-3',
  9: 'grid-cols-3 grid-rows-3',
};

export const DOCK = {
  top: {
    stage: 'grid-rows-[minmax(0,calc(var(--vpe-hero)*100%))_minmax(0,1fr)]',
    hero: 'col-span-full row-start-1',
    strip: 'row-start-2',
  },
  bottom: {
    stage: 'grid-rows-[minmax(0,1fr)_minmax(0,calc(var(--vpe-hero)*100%))]',
    hero: 'col-span-full row-start-2',
    strip: 'row-start-1',
  },
  left: {
    stage: 'grid-cols-[minmax(0,calc(var(--vpe-hero)*100%))_minmax(0,1fr)]',
    hero: 'row-span-full col-start-1',
    strip: 'col-start-2',
  },
  right: {
    stage: 'grid-cols-[minmax(0,1fr)_minmax(0,calc(var(--vpe-hero)*100%))]',
    hero: 'row-span-full col-start-2',
    strip: 'col-start-1',
  },
} as const;

export const PICTURE: Readonly<Record<PictureMode, string>> = {
  fit: '[&>canvas]:size-full [&>canvas]:object-contain',
  fill: '[&>canvas]:size-full [&>canvas]:object-cover',
  stretch: '[&>canvas]:size-full [&>canvas]:object-fill',
  actual: [
    '[&>canvas]:object-none [&>canvas]:absolute [&>canvas]:top-1/2 [&>canvas]:left-1/2 [&>canvas]:size-auto',
    '[&>canvas]:max-w-none [&>canvas]:max-h-none',
    '[&>canvas]:[translate:calc(var(--vpe-pan-x,0%)_-_50%)_calc(var(--vpe-pan-y,0%)_-_50%)]',
  ].join(' '),
};

export function pictureStyle(p: LayoutView['picture']): { transform: string | undefined; pan: string | undefined } {
  const shift = (c: number): string => `${(0.5 - c) * 100}%`;
  const actual = p.mode === 'actual';
  return {
    transform: !p.zoomed
      ? undefined
      : actual
        ? `scale(${p.zoom})`
        : `scale(${p.zoom}) translate(${shift(p.cx)}, ${shift(p.cy)})`,
    pan: actual ? `--vpe-pan-x: ${shift(p.cx)}; --vpe-pan-y: ${shift(p.cy)}` : undefined,
  };
}

export const HERO_MIN = 0.1;
export const HERO_MAX = 0.9;
export const SPLIT_STEP = 0.01;
export const SPLIT_PAGE = 0.1;

/** Where the stage's context menu opens, in stage pixels; `clipId` names the tile it was opened on. */
export interface StageMenuAnchor {
  readonly x: number;
  readonly y: number;
  readonly clipId: ClipId | null;
}

interface Box {
  readonly l: number;
  readonly t: number;
  readonly w: number;
  readonly h: number;
}

/** The hero and strip areas, in stage percent, for a Spotlight docked on `dock` at `hero` of the stage. */
export function dockBoxes(dock: DockSide, hero: number): { readonly hero: Box; readonly strip: Box } {
  const h = hero * 100;
  const s = 100 - h;
  switch (dock) {
    case 'top':
      return { hero: { l: 0, t: 0, w: 100, h }, strip: { l: 0, t: h, w: 100, h: s } };
    case 'bottom':
      return { hero: { l: 0, t: s, w: 100, h }, strip: { l: 0, t: 0, w: 100, h: s } };
    case 'left':
      return { hero: { l: 0, t: 0, w: h, h: 100 }, strip: { l: h, t: 0, w: s, h: 100 } };
    case 'right':
      return { hero: { l: s, t: 0, w: h, h: 100 }, strip: { l: 0, t: 0, w: s, h: 100 } };
  }
}

/** The tile's sync offset in seconds. */
export function offsetSeconds(tile: TileView | undefined, fps: number): number {
  if (!tile) return 0;
  const v = Number.isFinite(tile.offset.value) ? tile.offset.value : 0;
  if (tile.offset.unit === 'ms') return v / 1000;
  return fps > 0 ? v / fps : 0;
}

export interface ScreenBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export function shownPicture(box: ScreenBox, mode: PictureMode, cw: number, ch: number): ScreenBox {
  if (mode !== 'fit' || !(cw > 0) || !(ch > 0)) return box;
  const scale = Math.min(box.width / cw, box.height / ch);
  const width = cw * scale;
  const height = ch * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

/** The picture inside the tile, as the decoder must draw it: a letterboxed clip without its bars. */
export function pictureSize(
  canvas: HTMLCanvasElement | null,
  mode: PictureMode,
  w: number,
  h: number,
): { w: number; h: number } {
  const cw = canvas?.width ?? 0;
  const ch = canvas?.height ?? 0;
  if (!cw || !ch || mode === 'fill' || mode === 'stretch') return { w, h };
  if (mode === 'actual') return { w: Math.min(cw, w), h: Math.min(ch, h) };
  const scale = Math.min(w / cw, h / ch);
  return { w: cw * scale, h: ch * scale };
}
