import { ACTUAL_ZOOM_FLOOR, ZOOM_CEILING } from '../playback/picture-geometry';
import { fpsOr } from '../playback/frameRate';
import { TILE_KEYS } from '../wire/tileKeys';

export type LayoutMode = 'grid' | 'spotlight' | 'split';
export type DockSide = 'top' | 'bottom' | 'left' | 'right';
export type OffsetUnit = 'frames' | 'ms';
export type PicMode = 'fit' | 'fill' | 'stretch' | 'actual';

/** ms kept to 1/1000 ms so frames → ms → frames is lossless at 23.976 / 29.97. */
export interface Offset {
  readonly unit: OffsetUnit;
  readonly v: number;
}

/** One tab of the page's workspace: its tiles, the Compare layout and the clock the decoders follow. */
export interface WorkTab {
  readonly id: number;
  readonly tiles: string[];
  readonly capture: boolean;
  readonly layout: LayoutMode;
  readonly spotlightId: string | null;
  readonly dock: DockSide;
  /** 0.10-0.90 */
  readonly heroRatio: number;
  /** 0-1 */
  readonly split: number;
  /** Exactly one entry per tile. */
  readonly offsets: Readonly<Record<string, Offset>>;
  /** Null only when empty. */
  readonly clockId: string | null;
  readonly soundId: string | null;
  readonly statsOpen: string[];
  readonly removeConfirmId: string | null;
  /** 1 = the mode's own size. */
  readonly zoom: number;
  readonly panX: number;
  readonly panY: number;
  readonly picMode: PicMode;
  readonly syncMode: boolean;
  readonly playing: boolean;
  readonly frame: number;
  /** The seek slider's extent: the clip's frames - 1 (0 for one frame). */
  readonly maxFrame: number;
  readonly fps: number;
  readonly muted: boolean;
  readonly maxVideos: number;
}

export interface Workspace {
  readonly tabs: readonly WorkTab[];
  readonly activeTabId: number;
  readonly nextTabId: number;
  readonly maxVideos: number;
}

type TabInit = Partial<Omit<WorkTab, 'offsets'>> & {
  id: number;
  tiles: string[];
  offsets?: Readonly<Record<string, unknown>> | undefined;
};

const DOCKS: readonly string[] = ['top', 'bottom', 'left', 'right'];
const PIC_MODES: readonly string[] = ['fit', 'fill', 'stretch', 'actual'];
const DEFAULT_MAX_VIDEOS = 8;
// Same as media/playback/compare-grid.ts SPOTLIGHT_DEFAULT.
const HERO_DEFAULT = 0.72;
const LAYOUT_ALIASES: Readonly<Record<string, LayoutMode>> = {
  grid: 'grid',
  side: 'grid',
  spotlight: 'spotlight',
  split: 'split',
  wipe: 'split',
};

const clamp = (v: number, lo: number, hi: number): number => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo);
const roundFor = (unit: OffsetUnit, v: number): number => {
  const r = unit === 'ms' ? Math.round(v * 1000) / 1000 : Math.round(v);
  return r === 0 ? 0 : r; // no -0
};

/** A legacy plain number means frames. */
function toOffset(o: unknown): Offset {
  if (typeof o === 'number') return { unit: 'frames', v: Number.isFinite(o) ? roundFor('frames', o) : 0 };
  if (o && typeof o === 'object') {
    const r = o as { unit?: unknown; v?: unknown };
    const unit: OffsetUnit = r.unit === 'ms' ? 'ms' : 'frames';
    const v = Number(r.v);
    return { unit, v: Number.isFinite(v) ? roundFor(unit, v) : 0 };
  }
  return { unit: 'frames', v: 0 };
}

const normalizeLayout = (mode: unknown): LayoutMode | null =>
  typeof mode === 'string' && Object.prototype.hasOwnProperty.call(LAYOUT_ALIASES, mode)
    ? (LAYOUT_ALIASES[mode] ?? null)
    : null;

/** Every tab change goes through here, so no action can leave a dangling id behind. */
function reconcile(t: WorkTab): WorkTab {
  const { tiles } = t;
  const n = tiles.length;
  const first = tiles[0] ?? null;
  const has = (id: string | null | undefined): id is string => id != null && tiles.includes(id);
  let layout = t.layout;
  if (n < 2 || (layout === 'split' && n !== 2)) layout = 'grid';
  const spotlightId = layout === 'spotlight' ? (has(t.spotlightId) ? t.spotlightId : first) : null;
  const offsets: Record<string, Offset> = {};
  for (const id of tiles) offsets[id] = toOffset(t.offsets[id]);
  return {
    ...t,
    layout,
    spotlightId,
    offsets,
    clockId: has(t.clockId) ? t.clockId : first,
    soundId: has(t.soundId) ? t.soundId : first,
    statsOpen: t.statsOpen.filter((id, i, a) => has(id) && a.indexOf(id) === i),
    removeConfirmId: has(t.removeConfirmId) ? t.removeConfirmId : null,
    syncMode: n >= 2 && t.syncMode,
  };
}

function createTab(init: TabInit): WorkTab {
  const offsets: Record<string, Offset> = {};
  for (const [id, o] of Object.entries(init.offsets || {})) offsets[id] = toOffset(o);
  return reconcile({
    id: init.id,
    tiles: Array.from(new Set(init.tiles || [])),
    capture: !!init.capture,
    layout: normalizeLayout(init.layout) || 'grid',
    spotlightId: init.spotlightId ?? null,
    dock: DOCKS.includes(String(init.dock)) ? (init.dock as DockSide) : 'top',
    heroRatio: clamp(init.heroRatio ?? HERO_DEFAULT, 0.1, 0.9),
    split: clamp(init.split ?? 0.5, 0, 1),
    offsets,
    clockId: init.clockId ?? null,
    soundId: init.soundId ?? null,
    statsOpen: Array.isArray(init.statsOpen) ? init.statsOpen.slice() : [],
    removeConfirmId: init.removeConfirmId ?? null,
    zoom: clamp(init.zoom ?? 1, ACTUAL_ZOOM_FLOOR, ZOOM_CEILING),
    panX: Number.isFinite(init.panX) ? Number(init.panX) : 0,
    panY: Number.isFinite(init.panY) ? Number(init.panY) : 0,
    picMode: PIC_MODES.includes(String(init.picMode)) ? (init.picMode as PicMode) : 'fit',
    syncMode: !!init.syncMode,
    playing: !!init.playing,
    frame: Math.max(0, Math.floor(init.frame ?? 48)),
    maxFrame: Number(init.maxFrame) >= 0 ? Math.floor(Number(init.maxFrame)) : 240,
    fps: Math.max(1, fpsOr(init.fps)),
    muted: init.muted !== undefined ? !!init.muted : true,
    maxVideos: Math.max(2, Math.min(TILE_KEYS.length, Math.floor(init.maxVideos || DEFAULT_MAX_VIDEOS))),
  });
}

function getTab(ws: Workspace, tabId?: number): WorkTab {
  const id = tabId !== undefined ? tabId : ws.activeTabId;
  return (ws.tabs.find((t) => t.id === id) || ws.tabs[0]) as WorkTab;
}

const updateTab = (ws: Workspace, tabId: number, fn: (t: WorkTab) => WorkTab): Workspace => ({
  ...ws,
  tabs: ws.tabs.map((t) => (t.id === tabId ? reconcile(fn(t)) : t)),
});

/**
 * The page's workspace: pure, immutable tab state the decoders, tools and probes read. The page session is the truth
 * the Svelte player drives; WorkspaceBridge mirrors it here. Every call returns the same object when nothing changes.
 */
export const WorkspaceModel = {
  TILE_KEYS,

  createWorkspaceState(
    opts: { tiles?: string[]; capture?: boolean; frame?: number; maxVideos?: number } = {},
  ): Workspace {
    const maxVideos = Math.max(2, Math.min(TILE_KEYS.length, Math.floor(opts.maxVideos || DEFAULT_MAX_VIDEOS)));
    const first = createTab({
      id: 1,
      tiles: opts.tiles && opts.tiles.length ? opts.tiles : ['clip-0'],
      capture: !!opts.capture,
      maxVideos,
      frame: opts.frame ?? 48,
    });
    return { tabs: [first], activeTabId: first.id, nextTabId: 2, maxVideos };
  },

  getTab,

  getOffset(tab: WorkTab, clipId: string): Offset {
    return toOffset(tab.offsets[clipId]);
  },

  /** Only one tab captures at a time. */
  toggleCapture(ws: Workspace, tabId?: number): { state: Workspace; toast: string } {
    const target = getTab(ws, tabId);
    const nextOn = !target.capture;
    const tabs = ws.tabs.map((t) => ({ ...t, capture: t.id === target.id ? nextOn : false }));
    // One video: Add mode's own prompt explains it, so no toast says it a second time.
    const toast = nextOn
      ? target.tiles.length === 1
        ? ''
        : 'New videos will open in this compare view'
      : 'Paused — new videos open in their own tab';
    return { state: { ...ws, tabs }, toast };
  },

  openVideo(
    ws: Workspace,
    clipId: string,
    opts: { forceNewTab?: boolean; label?: string } = {},
  ): { state: Workspace; toast: string } {
    const label = opts.label || clipId;
    const active = getTab(ws);
    // Capture pauses while another editor/tab is active: only an active capturing tab catches opens.
    const capTab = !opts.forceNewTab && active.capture ? active : null;
    if (capTab) {
      if (capTab.tiles.includes(clipId))
        return { state: { ...ws, activeTabId: capTab.id }, toast: `${label} is already in this view` };
      if (capTab.tiles.length >= capTab.maxVideos) {
        return { state: { ...ws, activeTabId: capTab.id }, toast: `Maximum ${capTab.maxVideos} videos reached` };
      }
      const tiles = [...capTab.tiles, clipId];
      const state = updateTab({ ...ws, activeTabId: capTab.id }, capTab.id, (t) => ({ ...t, tiles }));
      return { state, toast: `Added ${label} (${tiles.length} videos)` };
    }
    const existingSingle = ws.tabs.find((t) => t.tiles.length === 1 && t.tiles[0] === clipId);
    if (existingSingle && !opts.forceNewTab) return { state: { ...ws, activeTabId: existingSingle.id }, toast: '' };
    if (!opts.forceNewTab && active.tiles.length === 1) {
      return { state: updateTab(ws, active.id, (t) => ({ ...t, tiles: [clipId], offsets: {} })), toast: '' };
    }
    const created = createTab({
      id: ws.nextTabId,
      tiles: [clipId],
      capture: false,
      maxVideos: ws.maxVideos,
      frame: active.frame,
    });
    return {
      state: { ...ws, tabs: [...ws.tabs, created], activeTabId: created.id, nextTabId: ws.nextTabId + 1 },
      toast: `Opened ${label} in new tab`,
    };
  },

  /** Unlike `openVideo` it never joins a capturing tab: the user navigated *this* tab. */
  replaceVideo(ws: Workspace, clipId: string, tabId?: number): Workspace {
    const target = getTab(ws, tabId);
    if (target.tiles.length !== 1 || target.tiles[0] === clipId) return ws;
    return updateTab(ws, target.id, (t) => ({ ...t, tiles: [clipId], offsets: {}, frame: 0, playing: false }));
  },

  replaceTile(ws: Workspace, oldId: string, newId: string, tabId?: number): Workspace {
    const target = getTab(ws, tabId);
    if (typeof newId !== 'string' || !newId || oldId === newId) return ws;
    const idx = target.tiles.indexOf(oldId);
    if (idx < 0 || target.tiles.includes(newId)) return ws;
    const swapId = (id: string | null): string | null => (id === oldId ? newId : id);
    return updateTab(ws, target.id, (t) => {
      const tiles = t.tiles.slice();
      tiles[idx] = newId;
      const offsets: Record<string, Offset> = { ...t.offsets };
      delete offsets[oldId];
      offsets[newId] = { unit: 'frames', v: 0 };
      return {
        ...t,
        tiles,
        offsets,
        spotlightId: swapId(t.spotlightId),
        clockId: swapId(t.clockId),
        soundId: swapId(t.soundId),
        statsOpen: t.statsOpen.filter((id) => id !== oldId),
        removeConfirmId: t.removeConfirmId === oldId ? null : t.removeConfirmId,
      };
    });
  },

  removeTile(ws: Workspace, clipId: string, tabId?: number): { state: Workspace; toast: string } {
    const target = getTab(ws, tabId);
    if (target.tiles.length <= 1 || !target.tiles.includes(clipId)) return { state: ws, toast: '' };
    const tiles = target.tiles.filter((id) => id !== clipId);
    const dropSpot = target.spotlightId === clipId;
    const state = updateTab(ws, target.id, (t) => ({
      ...t,
      tiles,
      layout: dropSpot ? 'grid' : target.layout,
      spotlightId: dropSpot ? null : target.spotlightId,
      removeConfirmId: null,
    }));
    return { state, toast: tiles.length === 1 ? 'Back to single video' : '' };
  },

  /** Offsets, the Spotlight tile and the Split sides follow the clip, not the slot. */
  moveTile(ws: Workspace, from: number, to: number, tabId?: number): Workspace {
    const target = getTab(ws, tabId);
    const n = target.tiles.length;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= n || to < 0 || to >= n || from === to)
      return ws;
    const tiles = target.tiles.slice();
    tiles.splice(to, 0, ...tiles.splice(from, 1));
    return updateTab(ws, target.id, (t) => ({ ...t, tiles }));
  },

  /**
   * `tab.frame` counts clock-video frames, so it is carried over by time. No change returns `ws` itself.
   * `frames` is the clock clip's known length; 0 or absent (unknown) keeps the tab's extent.
   */
  syncClockMeta(ws: Workspace, meta: { fps?: number; frames?: number; frame?: number }, tabId?: number): Workspace {
    const target = getTab(ws, tabId);
    const m = meta || {};
    const fps = Number(m.fps) > 0 ? Number(m.fps) : target.fps;
    const maxFrame = Number(m.frames) >= 1 ? Math.floor(Number(m.frames)) - 1 : target.maxFrame;
    const raw = m.frame !== undefined && Number.isFinite(m.frame) ? Number(m.frame) : (target.frame / target.fps) * fps;
    const frame = clamp(Math.round(raw), 0, maxFrame);
    if (fps === target.fps && maxFrame === target.maxFrame && frame === target.frame) return ws;
    return updateTab(ws, target.id, (t) => ({ ...t, fps, maxFrame, frame }));
  },

  setPicMode(ws: Workspace, mode: string, tabId?: number): Workspace {
    const target = getTab(ws, tabId);
    if (!PIC_MODES.includes(mode)) return ws;
    return updateTab(ws, target.id, (t) => ({ ...t, picMode: mode as PicMode, zoom: 1, panX: 0, panY: 0 }));
  },

  setZoom(ws: Workspace, zoom: number, panX?: number, panY?: number, tabId?: number): Workspace {
    const target = getTab(ws, tabId);
    if (!Number.isFinite(zoom)) return ws;
    return updateTab(ws, target.id, (t) => ({
      ...t,
      zoom: clamp(zoom, ACTUAL_ZOOM_FLOOR, ZOOM_CEILING),
      panX: panX !== undefined && Number.isFinite(panX) ? panX : t.panX,
      panY: panY !== undefined && Number.isFinite(panY) ? panY : t.panY,
    }));
  },

  togglePlay(ws: Workspace, tabId?: number): Workspace {
    return updateTab(ws, getTab(ws, tabId).id, (t) => ({ ...t, playing: !t.playing }));
  },

  seekFrame(ws: Workspace, frame: number, tabId?: number): Workspace {
    return updateTab(ws, getTab(ws, tabId).id, (t) => ({ ...t, frame: clamp(Math.round(frame), 0, t.maxFrame) }));
  },
};
