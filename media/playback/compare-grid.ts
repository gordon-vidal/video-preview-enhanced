export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Size {
  w: number;
  h: number;
}
export type Dock = 'top' | 'bottom' | 'left' | 'right';
export interface SpotlightRect extends Rect {
  hero: boolean;
  slot: number;
}
export interface Splitter extends Rect {
  dir: 'h' | 'v';
}
export interface SpotlightInput {
  order: readonly number[];
  dock?: string | undefined;
  heroRatio?: number | undefined;
  width: number;
  height: number;
  gap?: number | undefined;
  pad?: number | undefined;
}
export interface SpotlightLayout {
  rects: Record<number, SpotlightRect>;
  splitter: Splitter | null;
  stripBounds: Rect | null;
}
export interface Cell extends Rect {
  tiles: number[];
  pic: Rect;
  full: Rect;
  split?: boolean;
  hero?: boolean;
  add?: boolean;
}
export interface CellsInput {
  order: readonly number[];
  mode: string;
  dock?: string | undefined;
  heroRatio?: number | undefined;
  width: number;
  height: number;
  maxTiles: number;
  pictureRect: (i: number, w: number, h: number) => Rect;
}
export interface TileSource {
  readonly cv?: { readonly width?: number; readonly height?: number } | null | undefined;
  readonly meta?: { readonly width?: number; readonly height?: number } | null | undefined;
}
export interface TileClipFacts {
  readonly w?: number;
  readonly h?: number;
  readonly fps?: number;
  readonly frames?: number;
  readonly codec?: string;
}
export type MemoryBudget = Readonly<Record<string, number>>;
export interface Offset {
  readonly v?: number;
  readonly unit?: string;
}

/** Engine keys are these letters; the scan's 'sA' / 'sB' end in one. */
export const TILE_KEYS = 'ABCDEFGHIJKLMNOP';
export const MAX_VIDEOS = TILE_KEYS.length;
export const DEFAULT_MAX = 8;
export const LARGE = 5;

export function clampMax(v: unknown): number {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.max(2, Math.min(MAX_VIDEOS, n)) : DEFAULT_MAX;
}

export const isLarge = (n: number) => n >= LARGE;

export const SPOTLIGHT_MIN = 0.1;
export const SPOTLIGHT_MAX = 0.9;
export const SPOTLIGHT_DEFAULT = 0.72;
export const DOCKS: readonly Dock[] = ['top', 'bottom', 'left', 'right'];

export function clampHeroRatio(r: unknown): number {
  const n = Number(r);
  return Number.isFinite(n) ? Math.max(SPOTLIGHT_MIN, Math.min(SPOTLIGHT_MAX, n)) : SPOTLIGHT_DEFAULT;
}

export function clampDock(d: unknown): Dock {
  return DOCKS.includes(d as Dock) ? (d as Dock) : 'top';
}

export function detectEdgeDock(px: number, py: number, W: number, H: number): Dock | null {
  if (!(W > 0 && H > 0)) return null;
  const mX = W * 0.22,
    mY = H * 0.24;
  const dists = [
    { edge: 'top' as const, d: py / mY },
    { edge: 'bottom' as const, d: (H - py) / mY },
    { edge: 'left' as const, d: px / mX },
    { edge: 'right' as const, d: (W - px) / mX },
  ].sort((a, b) => a.d - b.d);
  const nearest = dists[0];
  return nearest && nearest.d <= 1 ? nearest.edge : null;
}

export function gridFor(n: number, mode?: string): { cols: number; rows: number } {
  if (mode === 'split' || mode === 'spotlight') return { cols: 1, rows: 1 };
  if (mode === 'side' || n <= 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  const cols = Math.ceil(Math.sqrt(n));
  return { cols, rows: Math.ceil(n / cols) };
}

export const gridCellCount = (n: number, max: number, cols: number, rows: number) =>
  n + Number(n < max && n < cols * rows);

/** `swap`: the old saved pair-swap flag, still read. */
export function tileOrder(n: number, saved?: unknown, swap = false): number[] {
  const indices = Array.from({ length: n }, (_, i) => i);
  const order: number[] = Array.isArray(saved) ? saved : swap && n >= 2 ? [1, 0] : [];
  return [...new Set([...order.filter((i) => Number.isInteger(i) && i >= 0 && i < n), ...indices])];
}

export function moveTile<T extends readonly unknown[]>(order: T, from: number, to: number): T {
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to < 0 ||
    from >= order.length ||
    to >= order.length ||
    from === to
  )
    return order;
  const next = order.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next as readonly unknown[] as T;
}

export const orderAfterRemoval = (order: readonly number[], i: number) =>
  order.filter((j) => j !== i).map((j) => (j > i ? j - 1 : j));

export function tileMemory(
  mem: MemoryBudget | null | undefined,
  n: number,
): { frames: number; scale: number; engine: Record<string, number> | undefined } {
  n = Math.max(1, n);
  const total = mem?.['frames'] ?? 0;
  const scale = total > 0 ? Math.min(1, total / 400e6) : 1;
  const large = isLarge(n);
  const frames = (n <= 2 ? 250e6 : large ? 480e6 / n : 120e6) * scale;
  if (!mem) return { frames, scale, engine: undefined };
  const of = (k: string) => Number(mem[k]);
  const engine: Record<string, number> = {
    ...mem,
    frames: of('frames') / n,
    pool: of('pool') / n,
    thumbs: of('thumbs') / n,
    workers: large ? Math.floor(of('workers') / n) : Math.max(1, Math.floor(of('workers') / n)),
    blocks: large ? of('blocks') / n : Math.max(16e6, of('blocks') / n),
  };
  if (large) {
    engine['batch'] = of('batch') / n;
    engine['freeBufs'] = of('freeBufs') / n;
  }
  return { frames, scale, engine };
}

/** All tiles of a large grid together hold one 4K picture (33 MB at 4 bytes per pixel); 0: no cap. */
export const GRID_PIXELS = 3840 * 2160;
export const texturePixels = (n: number) => (isLarge(n) ? Math.floor(GRID_PIXELS / n) : 0);

export function capSize(w: number, h: number, max: number): Size {
  if (!(max > 0) || w * h <= max) return { w, h };
  const s = Math.sqrt(max / (w * h));
  return { w: Math.max(1, Math.floor(w * s)), h: Math.max(1, Math.floor(h * s)) };
}

/** Fewer per tile in a large grid: frames queue in every tile's socket and page. */
export const nativeCredits = (large: boolean) => (large ? { batch: 2, cap: 4 } : { batch: 8, cap: 16 });

export const nativeQueuePerTile = (queue: number, n: number) => Math.max(1, Math.floor(queue / Math.max(1, n)));

export function compareVisibility(apply: (visible: boolean) => void) {
  let panelVisible = true;
  return (documentHidden: boolean, visible = panelVisible) => {
    panelVisible = visible;
    apply(panelVisible && !documentHidden);
  };
}

export function reorderSession<T extends readonly unknown[]>(order: T, from: number) {
  let preview = order;
  return {
    get preview() {
      return preview;
    },
    over(to: number) {
      preview = to < 0 ? order : moveTile(order, from, to);
      return preview;
    },
    commit() {
      return preview;
    },
    cancel() {
      preview = order;
      return order;
    },
  };
}

export const canRemoveTile = (n: number) => n > 2;
/** `name` must already be HTML-escaped. */
export function removeButtonHtml(
  n: number,
  i: number,
  ...[name, icon, confirming = false]: [name: string, icon: string, confirming?: boolean]
): string {
  if (!canRemoveTile(n)) return '';
  const label = confirming ? `Confirm remove ${name} from Compare` : `Remove ${name} from Compare`;
  const cls = confirming ? 'tbtn rm confirm' : 'tbtn rm';
  return `<button class="${cls}" data-act="remove" data-i="${i}" aria-label="${label}" title="${confirming ? 'Click again to remove' : 'Remove from Compare'}">${confirming ? 'Remove?' : icon}</button>`;
}

export function toggleStats(ids: Set<number>, i: number): boolean {
  if (ids.has(i)) {
    ids.delete(i);
    return false;
  }
  ids.add(i);
  return true;
}

export function spotlightLayout({
  order,
  dock = 'top',
  heroRatio = SPOTLIGHT_DEFAULT,
  width: W,
  height: H,
  gap = GAP,
  pad = 0,
}: SpotlightInput): SpotlightLayout {
  const n = order.length;
  const dk = clampDock(dock);
  const ratio = clampHeroRatio(heroRatio);
  const innerW = Math.max(0, W - pad * 2);
  const innerH = Math.max(0, H - pad * 2);
  const rects: Record<number, SpotlightRect> = {};
  const [first, ...strip] = order;
  if (first === undefined || n <= 1) {
    if (first !== undefined) rects[first] = { x: pad, y: pad, w: innerW, h: innerH, hero: true, slot: 0 };
    return { rects, splitter: null, stripBounds: null };
  }
  const subN = n - 1;
  const horizontal = dk === 'top' || dk === 'bottom';
  if (horizontal) {
    const heroH = Math.round(Math.max(0, innerH - gap) * ratio);
    const stripH = Math.max(0, innerH - gap - heroH);
    const heroY = dk === 'top' ? pad : pad + stripH + gap;
    const stripY = dk === 'top' ? pad + heroH + gap : pad;
    rects[first] = { x: pad, y: heroY, w: innerW, h: heroH, hero: true, slot: 0 };
    const subW = Math.max(0, innerW - gap * (subN - 1)) / subN;
    for (const [k, i] of strip.entries()) {
      rects[i] = { x: pad + k * (subW + gap), y: stripY, w: subW, h: stripH, hero: false, slot: k + 1 };
    }
    const splitY = dk === 'top' ? heroY + heroH : stripY + stripH;
    return {
      rects,
      splitter: { dir: 'h', x: pad, y: splitY - 4, w: innerW, h: gap + 8 },
      stripBounds: { x: pad, y: stripY, w: innerW, h: stripH },
    };
  }
  const heroW = Math.round(Math.max(0, innerW - gap) * ratio);
  const stripW = Math.max(0, innerW - gap - heroW);
  const heroX = dk === 'left' ? pad : pad + stripW + gap;
  const stripX = dk === 'left' ? pad + heroW + gap : pad;
  rects[first] = { x: heroX, y: pad, w: heroW, h: innerH, hero: true, slot: 0 };
  const subH = Math.max(0, innerH - gap * (subN - 1)) / subN;
  for (const [k, i] of strip.entries()) {
    rects[i] = { x: stripX, y: pad + k * (subH + gap), w: stripW, h: subH, hero: false, slot: k + 1 };
  }
  const splitX = dk === 'left' ? heroX + heroW : stripX + stripW;
  return {
    rects,
    splitter: { dir: 'v', x: splitX - 4, y: pad, w: gap + 8, h: innerH },
    stripBounds: { x: stripX, y: pad, w: stripW, h: innerH },
  };
}

export function tileStatsRows(clip: TileClipFacts | null | undefined, ref?: TileClipFacts | null) {
  const fmtSize = (c: TileClipFacts | null | undefined) => (c?.w && c.h && c.w > 0 && c.h > 0 ? `${c.w}×${c.h}` : '—');
  const fmtFps = (c: TileClipFacts | null | undefined) => (c?.fps && c.fps > 0 ? Number(c.fps).toFixed(2) : '—');
  const fmtFrames = (c: TileClipFacts | null | undefined) => (c?.frames && c.frames > 0 ? `${c.frames} f` : '—');
  const fmtCodec = (c: TileClipFacts | null | undefined) => (c && c.codec ? String(c.codec) : '—');
  const a = { size: fmtSize(clip), fps: fmtFps(clip), frames: fmtFrames(clip), codec: fmtCodec(clip) };
  const r = ref ? { size: fmtSize(ref), fps: fmtFps(ref), frames: fmtFrames(ref), codec: fmtCodec(ref) } : a;
  const diff = (k: keyof typeof a) => !!ref && a[k] !== '—' && r[k] !== '—' && a[k] !== r[k];
  return [
    { key: 'Size', value: a.size, diff: diff('size') },
    { key: 'FPS', value: a.fps, diff: diff('fps') },
    { key: 'Frames', value: a.frames, diff: diff('frames') },
    { key: 'Codec', value: a.codec, diff: diff('codec') },
  ];
}

export function aspectOf(p: TileSource | null | undefined): number {
  const { w, h } = tileNat(p);
  return w / h;
}
export const fitRect = (x: number, y: number, ...[w, h, a]: [w: number, h: number, a: number]): Rect => {
  let fw = w,
    fh = w / a;
  if (fh > h) {
    fh = h;
    fw = h * a;
  }
  return { x: x + (w - fw) / 2, y: y + (h - fh) / 2, w: fw, h: fh };
};
export const GAP = 2;
export function tileNat(p: TileSource | null | undefined): Size {
  if (p && p.cv && p.cv.width && p.cv.height) return { w: p.cv.width, h: p.cv.height };
  if (p && p.meta && p.meta.width && p.meta.height) return { w: p.meta.width, h: p.meta.height };
  return { w: 1600, h: 900 };
}
export function placed(r: Rect, { x, y, w, h }: Rect): { full: Rect; pic: Rect } {
  const full = { x: x + r.x, y: y + r.y, w: r.w, h: r.h };
  const x0 = Math.max(x, full.x),
    y0 = Math.max(y, full.y),
    x1 = Math.min(x + w, full.x + full.w),
    y1 = Math.min(y + h, full.y + full.h);
  return { full, pic: { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) } };
}
export function computeCells({
  order,
  mode,
  dock = 'top',
  heroRatio = SPOTLIGHT_DEFAULT,
  width: W,
  height: H,
  maxTiles,
  pictureRect,
}: CellsInput): Cell[] {
  const n = order.length;
  const place = (i: number, box: Rect) => placed(pictureRect(i, box.w, box.h), box);
  const [l, r] = order;
  if (mode === 'split' && n === 2 && l !== undefined && r !== undefined) {
    return [{ x: 0, y: 0, w: W, h: H, tiles: [l, r], split: true, ...place(l, { x: 0, y: 0, w: W, h: H }) }];
  }
  if (mode === 'spotlight' && n >= 2) {
    const { rects } = spotlightLayout({ order, dock, heroRatio, width: W, height: H, gap: GAP, pad: 0 });
    return order.map((i, k) => {
      const r = rects[i] as SpotlightRect;
      return { x: r.x, y: r.y, w: r.w, h: r.h, tiles: [i], hero: k === 0, ...place(i, r) };
    });
  }
  if (mode === 'side' && n === 2) {
    const w = (W - GAP) / 2;
    return order.map((i, k) => ({
      x: k * (w + GAP),
      y: 0,
      w,
      h: H,
      tiles: [i],
      ...place(i, { x: k * (w + GAP), y: 0, w, h: H }),
    }));
  }
  const { cols, rows } = gridFor(n, 'grid');
  const w = (W - GAP * (cols - 1)) / cols,
    h = (H - GAP * (rows - 1)) / rows;
  const out: Cell[] = [];
  for (let k = 0, count = gridCellCount(n, maxTiles, cols, rows); k < count; k++) {
    const x = (k % cols) * (w + GAP),
      y = Math.floor(k / cols) * (h + GAP);
    const i = order[k];
    if (i !== undefined) out.push({ x, y, w, h, tiles: [i], ...place(i, { x, y, w, h }) });
    else out.push({ x, y, w, h, tiles: [], add: true, pic: { x, y, w, h }, full: { x, y, w, h } });
  }
  return out;
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ENTITIES[c] as string);
export function offText(o: Offset | null | undefined, long = false): string {
  if (!o || !o.v) return long ? 'In step' : '0';
  const sg = o.v > 0 ? '+' : '−';
  const a = Math.abs(o.v);
  if (o.unit === 'ms') return `${sg}${Math.round(a * 10) / 10} ms`;
  return `${sg}${a}${long ? (a === 1 ? ' frame' : ' frames') : ' f'}`;
}

export function frameFactor(cells: readonly Cell[], fitRectFor: (i: number, w: number, h: number) => Size): number {
  let f = 0;
  for (const c of cells) {
    if (c.add) continue;
    const fit = fitRectFor(c.tiles[0] as number, c.w, c.h);
    if (fit.w > 0 && fit.h > 0) f = Math.max(f, c.full.w / fit.w, c.full.h / fit.h);
  }
  return Math.round(Math.max(0.1, Math.min(64, f || 1)) * 100) / 100;
}
