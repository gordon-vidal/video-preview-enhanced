import { sameValue } from './barView';
import type { CompareLayout } from './barView';
import type { TileOverlayIcons, TileOverlayProps } from './TileOverlay';

export type TileAct = 'enlarge' | 'remove' | 'nudge' | 'openVid' | 'info' | 'sound' | 'move';

export interface StageRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** media/player-state.js deriveUi's cell roles. */
export type CellRole = 'single' | 'grid' | 'hero' | 'strip' | 'split-a' | 'split-b';

export interface StageCellInput {
  readonly clip: string;
  readonly role: CellRole;
  readonly letter: string;
  /** Where the cell is drawn, a drag's preview included. */
  readonly rect: StageRect;
  /** The picture in cell px (letterbox, crop, zoom and pan); null: it fills the cell. */
  readonly picture: StageRect | null;
  readonly pan: { readonly x: number; readonly y: number };
}

export interface TileStatsRow {
  readonly label: string;
  readonly value: string;
  readonly diff: boolean;
}

export interface TileStatsCard {
  readonly title: string;
  readonly sub: string;
  readonly rows: readonly TileStatsRow[];
}

export interface StageClipInput {
  readonly vid: number;
  readonly name: string;
  readonly hasAudio: boolean;
  readonly heard: boolean;
  readonly blocked: boolean;
  readonly isClock: boolean;
  readonly offsetShort: string;
  readonly offsetLong: string;
  /** The frame this tile shows, and whether the shared time is outside its clip. */
  readonly frame: number;
  readonly out: boolean;
  /** Only while its card is open. */
  readonly stats: TileStatsCard | null;
}

export interface StageSplitter extends StageRect {
  readonly orientation: 'horizontal' | 'vertical';
}

export interface StageIcons extends TileOverlayIcons {
  readonly up: string;
  readonly down: string;
}

/** What the page knows about the stage on one render. */
export interface StageFacts {
  readonly size: { readonly w: number; readonly h: number };
  readonly multi: boolean;
  readonly layout: CompareLayout;
  readonly dense: boolean;
  /** The tiles in order (A, B, ...). */
  readonly order: readonly string[];
  readonly cells: readonly StageCellInput[];
  readonly clips: Readonly<Record<string, StageClipInput>>;
  readonly addSlot: StageRect | null;
  readonly splitter: StageSplitter | null;
  readonly heroRatio: number;
  readonly split: number;
  readonly removeConfirm: string | null;
  readonly picture: { readonly mode: string; readonly zoom: number };
  readonly lifted: { readonly clip: string; readonly dx: number; readonly dy: number } | null;
  readonly skeleton: { readonly rect: StageRect; readonly label: string } | null;
  readonly icons: StageIcons;
}

/** What engine.draw gets for one tile, its frame aside. */
export interface CellPicture {
  readonly width: number;
  readonly height: number;
  readonly splitClipRatio: number | null;
  readonly splitClipX: number | null;
  readonly picMode: string;
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
}

export interface MoveArrow {
  readonly d: -1 | 1;
  readonly label: string;
  readonly disabled: boolean;
  readonly icon: string;
}

/** One tile as drawn; everything in it but `frame` changes only with the layout or the tile's facts. */
export interface CellView {
  readonly clip: string;
  readonly vid: number;
  readonly role: CellRole;
  readonly letter: string;
  readonly split: boolean;
  readonly rect: StageRect;
  readonly insets: { readonly l: string; readonly t: string; readonly r: string; readonly b: string };
  readonly lift: { readonly dx: number; readonly dy: number } | null;
  readonly confirming: boolean;
  readonly statsOpen: boolean;
  readonly overlay: TileOverlayProps | null;
  readonly move: readonly MoveArrow[] | null;
  readonly stats: TileStatsCard | null;
  readonly picture: CellPicture;
  readonly frame: CellFrame;
}

/** What changes on every frame. */
export interface CellFrame {
  readonly frame: number;
  readonly label: string;
  /** No picture: the shared time is outside the clip (grid and Spotlight tiles). */
  readonly ended: boolean;
  /** Split Wipe: one side has no picture. */
  readonly oneSideOut: boolean;
}

export interface StageView {
  readonly size: { readonly w: number; readonly h: number };
  readonly multi: boolean;
  readonly dense: boolean;
  readonly heroRatio: number;
  /** In layout order. */
  readonly cells: readonly CellView[];
  readonly addSlot: StageRect | null;
  readonly splitter: (StageSplitter & { readonly percent: number }) | null;
  readonly divider: { readonly left: number; readonly top: number; readonly height: number; readonly percent: number } | null;
  /** Stage px of the Split Wipe picture, for the divider drag. */
  readonly splitPicture: StageRect | null;
  readonly skeleton: { readonly rect: StageRect; readonly label: string } | null;
  readonly closeIcon: string;
}

const px = (v: number): string => `${Math.max(0, Math.round(v))}px`;
const frameLabel = (frame: number, out: boolean): string => (out ? '—' : `#${frame}`);

function overlayOf(f: StageFacts, cell: StageCellInput, clip: StageClipInput): TileOverlayProps {
  return {
    vid: clip.vid, letter: cell.letter, name: clip.name, tileCount: f.order.length,
    side: cell.role === 'split-a' ? 'L' : cell.role === 'split-b' ? 'R' : '',
    isHero: cell.role === 'hero', confirming: f.removeConfirm === cell.clip, statsOn: !!clip.stats,
    hasAudio: clip.hasAudio, heard: clip.heard, blocked: clip.blocked, isClock: clip.isClock,
    offsetShort: clip.offsetShort, offsetLong: clip.offsetLong, icons: f.icons,
  };
}

function movesOf(f: StageFacts, cell: StageCellInput, clip: StageClipInput): readonly MoveArrow[] {
  const pos = f.order.indexOf(cell.clip);
  return ([-1, 1] as const).map((d) => ({
    d, label: `Move ${clip.name} ${d < 0 ? 'earlier' : 'later'}`, disabled: pos + d < 0 || pos + d >= f.order.length,
    icon: d < 0 ? f.icons.up : f.icons.down,
  }));
}

/** What one tile shows on this frame. */
export function frameOf(f: StageFacts, cell: StageCellInput): CellFrame {
  const clip = f.clips[cell.clip];
  const out = !!clip?.out;
  const split = cell.role === 'split-a' || cell.role === 'split-b';
  const splitA = cell.role === 'split-b' ? f.cells.find((c) => c.role === 'split-a') : undefined;
  return {
    frame: clip ? clip.frame : 0, label: frameLabel(clip ? clip.frame : 0, out),
    ended: f.multi && !split && out,
    oneSideOut: cell.role === 'split-b' && (out || (!!splitA && !!f.clips[splitA.clip]?.out)),
  };
}

/** The two describe the same stage, every tile's frame aside. */
export function sameFacts(a: StageFacts, b: StageFacts): boolean {
  for (const k of Object.keys(a) as (keyof StageFacts)[]) if (k !== 'clips' && !sameValue(a[k], b[k])) return false;
  const ids = Object.keys(a.clips);
  if (ids.length !== Object.keys(b.clips).length) return false;
  for (const id of ids) {
    const x = a.clips[id], y = b.clips[id];
    if (!x || !y) return false;
    for (const k of Object.keys(x) as (keyof StageClipInput)[]) if (k !== 'frame' && k !== 'out' && !sameValue(x[k], y[k])) return false;
  }
  return true;
}

/** The stage the facts describe: geometry, the tiles' overlays and pictures, and the handles. */
export function stageView(f: StageFacts): StageView {
  const splitA = f.cells.find((c) => c.role === 'split-a');
  let splitPicture: StageRect | null = null;
  if (splitA) {
    const pic = splitA.picture ?? { x: 0, y: 0, w: splitA.rect.w, h: splitA.rect.h };
    const x = Math.max(0, pic.x), y = Math.max(0, pic.y);
    splitPicture = {
      x: splitA.rect.x + x, y: splitA.rect.y + y,
      w: Math.max(0, Math.min(splitA.rect.w, pic.x + pic.w) - x), h: Math.max(0, Math.min(splitA.rect.h, pic.y + pic.h) - y),
    };
  }
  const cells: CellView[] = [];
  for (const cell of f.cells) {
    const clip = f.clips[cell.clip];
    if (!clip) continue;
    const split = cell.role === 'split-a' || cell.role === 'split-b';
    const r = cell.rect;
    const pic = cell.picture ?? { x: 0, y: 0, w: r.w, h: r.h };
    const lifted = f.lifted && f.lifted.clip === cell.clip ? { dx: f.lifted.dx, dy: f.lifted.dy } : null;
    cells.push({
      clip: cell.clip, vid: clip.vid, role: cell.role, letter: cell.letter, split, rect: r,
      insets: { l: px(pic.x), t: px(pic.y), r: px(r.w - pic.x - pic.w), b: px(r.h - pic.y - pic.h) },
      lift: lifted,
      confirming: f.multi && f.removeConfirm === cell.clip,
      statsOpen: f.multi && !split && !!clip.stats,
      overlay: f.multi ? overlayOf(f, cell, clip) : null,
      move: f.multi && !split ? movesOf(f, cell, clip) : null,
      stats: f.multi && !split ? clip.stats : null,
      picture: {
        width: r.w, height: r.h,
        splitClipRatio: cell.role === 'split-b' ? f.split : null,
        splitClipX: cell.role === 'split-b' && splitPicture ? (splitPicture.x - r.x) + splitPicture.w * f.split : null,
        picMode: f.picture.mode, zoom: f.picture.zoom, panX: cell.pan.x, panY: cell.pan.y,
      },
      frame: frameOf(f, cell),
    });
  }
  const sp = f.layout === 'spotlight' ? f.splitter : null;
  const pic = splitPicture ?? { x: 0, y: 0, w: f.size.w, h: f.size.h };
  return {
    size: f.size, multi: f.multi, dense: f.dense, heroRatio: f.heroRatio, cells,
    addSlot: f.addSlot,
    splitter: sp ? { ...sp, percent: Math.round(f.heroRatio * 100) } : null,
    divider: f.layout === 'split' && f.multi ? {
      left: Math.round(pic.x + pic.w * f.split), top: Math.round(pic.y), height: Math.round(pic.h), percent: Math.round(f.split * 100),
    } : null,
    splitPicture,
    skeleton: f.skeleton,
    closeIcon: f.icons.close,
  };
}

/** The two views draw the same, every tile's frame aside. */
export function sameStage(a: StageView, b: StageView): boolean {
  if (a.cells.length !== b.cells.length) return false;
  for (let i = 0; i < a.cells.length; i++) {
    const x = a.cells[i], y = b.cells[i];
    for (const k of Object.keys(x) as (keyof CellView)[]) if (k !== 'frame' && !sameValue(x[k], y[k])) return false;
  }
  for (const k of Object.keys(a) as (keyof StageView)[]) if (k !== 'cells' && !sameValue(a[k], b[k])) return false;
  return true;
}

/** media/compare-grid.js tileStatsRows. */
export type GridStatsRows = (clip: unknown, ref: unknown) => readonly { key: string; value: string; diff: boolean }[];

/**
 * The ⓘ card of one tile: the clip's facts, with its frame count, and the rows that differ from tile A marked.
 * `baseClip` / `baseFacts` null: this is tile A.
 */
/** One value per id, built again when its key changes; keepOnly() lets go of every id no longer shown. */
export class KeyedCache<T> {
  private readonly hits = new Map<string, { readonly key: string; readonly value: T }>();

  get(id: string, key: string, make: () => T): T {
    const hit = this.hits.get(id);
    if (hit && hit.key === key) return hit.value;
    const value = make();
    this.hits.set(id, { key, value });
    return value;
  }

  keepOnly(ids: Iterable<string>): void {
    const keep = new Set(ids);
    for (const id of [...this.hits.keys()]) if (!keep.has(id)) this.hits.delete(id);
  }

  get size(): number {
    return this.hits.size;
  }
}

export function tileStatsCard(o: {
  clip: unknown; facts: { title: string; sub?: string; rows: readonly (readonly string[])[] };
  baseClip?: unknown; baseFacts?: { rows: readonly (readonly string[])[] } | null; gridRows: GridStatsRows;
}): TileStatsCard {
  const base = o.baseFacts ?? null;
  const isBase = !base;
  const st = o.gridRows(o.clip, isBase ? null : o.baseClip ?? null);
  const flag = (key: string) => !!st.find((r) => r.key === key)?.diff;
  const framesRow = st.find((r) => r.key === 'Frames');
  const rows: (readonly string[])[] = [...o.facts.rows];
  if (framesRow && framesRow.value !== '—') rows.splice(1, 0, ['Frames', framesRow.value]);
  const ref = base ? new Map(base.rows.map((r) => [r[0], r[1]])) : null;
  return {
    title: o.facts.title, sub: o.facts.sub ?? '',
    rows: rows.map(([label = '', value = '']) => {
      let diff = false;
      if (!isBase) {
        if (label === 'Frames') diff = flag('Frames');
        else if (label === 'Picture') diff = flag('Size') || flag('FPS');
        else if (label === 'Video') diff = flag('Codec');
        else if (label === 'Quality') diff = !!(ref && ref.has(label) && ref.get(label) !== value);
      }
      return { label, value, diff };
    }),
  };
}
