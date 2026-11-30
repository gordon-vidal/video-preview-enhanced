import { computed, signal, type ReadonlySignal } from '@preact/signals-core';
import type { ClipId, ClipInfo, ClipInput, Direction, DockSide, LayoutMode, OffsetUnit, TileOffset } from './contracts';
import { deepFreeze } from './freeze';

const TILE_KEYS = 'ABCDEFGHIJKLMNOP';
export const MAX_VIDEOS_LIMIT = TILE_KEYS.length;
export const DEFAULT_MAX_VIDEOS = 8;
/** One ms nudge (media/compare.js nudge). */
const MS_STEP = 10;
const IN_STEP: TileOffset = Object.freeze({ unit: 'frames', value: 0 });
const DOCKS: readonly DockSide[] = ['top', 'bottom', 'left', 'right'];
/** Spotlight main tile share (media/compare-grid.js SPOTLIGHT_DEFAULT and its drag bounds). */
export const HERO_DEFAULT = 0.72;
export const HERO_MIN = 0.1;
export const HERO_MAX = 0.9;

export interface CompareState {
  readonly tiles: readonly ClipInfo[];
  readonly layout: LayoutMode;
  readonly spotlightId: ClipId | null;
  readonly clockId: ClipId | null;
  readonly soundId: ClipId | null;
  readonly offsets: Readonly<Record<ClipId, TileOffset>>;
  readonly split: number;
  readonly maxVideos: number;
  readonly dock: DockSide;
  readonly heroRatio: number;
  /** Tiles whose details card is open, in the order they were opened. */
  readonly statsOpen: readonly ClipId[];
  readonly removeConfirmId: ClipId | null;
  readonly syncMode: boolean;
}

export type AddResult = 'added' | 'duplicate' | 'full';

export const tileLetter = (index: number): string => TILE_KEYS.charAt(index) || '?';

const clampMax = (n: number): number => Math.max(2, Math.min(MAX_VIDEOS_LIMIT, Math.floor(n) || DEFAULT_MAX_VIDEOS));

const roundOffset = (o: TileOffset): TileOffset => {
  const unit = o.unit === 'ms' ? 'ms' : 'frames';
  const v = unit === 'ms' ? Math.round(o.value * 1000) / 1000 : Math.round(o.value);
  return Object.freeze({ unit, value: Number.isFinite(v) && v !== 0 ? v : 0 });
};

const finite = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * A clip as the session keeps it: a frozen copy with every number finite and non-negative (0 = unknown). A frame
 * count the decoder did not give comes from the duration.
 */
export function normalizeClip(c: ClipInput): ClipInfo {
  const fps = finite(c.fps);
  const duration = finite(c.duration);
  const counted = Math.floor(finite(c.frames));
  const rawFrames = counted > 0 ? counted : fps > 0 ? Math.floor(duration * fps) : 0;
  const frames = Number.isFinite(rawFrames) && rawFrames > 0 ? rawFrames : 0;
  const rawDuration = duration || (fps > 0 ? frames / fps : 0);
  const safeDuration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
  return Object.freeze({
    id: String(c.id),
    name: typeof c.name === 'string' && c.name ? c.name : String(c.id),
    fps,
    frames,
    duration: safeDuration,
    width: finite(c.width),
    height: finite(c.height),
    hasAudio: c.hasAudio === true,
    codec: typeof c.codec === 'string' ? c.codec : '',
  });
}

/** `known` over `base`: only the fields the decoder knows (finite positive numbers, non-empty text) replace. */
function mergeInfo(base: ClipInfo, known: ClipInput): ClipInfo {
  const num = (v: number | undefined, old: number): number => (finite(v) > 0 ? finite(v) : old);
  const text = (v: string | undefined, old: string): string => (typeof v === 'string' && v ? v : old);
  const fps = num(known.fps, base.fps);
  const duration = num(known.duration, base.duration);
  const explicitFrames = Math.floor(finite(known.frames));
  // Recompute frames from duration * fps only when no count is supplied and timing actually changed with both known.
  const timingChanged = (fps !== base.fps || duration !== base.duration) && fps > 0 && duration > 0;
  const frames = explicitFrames > 0
    ? explicitFrames
    : (base.frames > 0 && !timingChanged) ? base.frames : 0;
  return normalizeClip({
    id: base.id,
    name: text(known.name, base.name),
    fps,
    frames,
    duration,
    width: num(known.width, base.width),
    height: num(known.height, base.height),
    hasAudio: typeof known.hasAudio === 'boolean' ? known.hasAudio : base.hasAudio,
    codec: text(known.codec, base.codec),
  });
}

/**
 * Restores every cross-field invariant (media/player-state.js reconcile): clock, sound and Spotlight point at tiles
 * that exist, one offset per tile, and a layout valid for the tile count. Every change goes through here.
 */
function reconcile(s: CompareState): CompareState {
  const ids = s.tiles.map((c) => c.id);
  const first = ids[0] ?? null;
  const has = (id: ClipId | null): id is ClipId => id !== null && ids.includes(id);
  let layout = s.layout;
  if (ids.length < 2 || (layout === 'split' && ids.length !== 2)) layout = 'grid';
  const offsets: Record<ClipId, TileOffset> = {};
  // A single player has nothing to be offset against.
  for (const id of ids) offsets[id] = ids.length < 2 ? IN_STEP : roundOffset(s.offsets[id] ?? IN_STEP);
  return {
    ...s,
    layout,
    spotlightId: layout === 'spotlight' ? (has(s.spotlightId) ? s.spotlightId : first) : null,
    clockId: has(s.clockId) ? s.clockId : first,
    soundId: has(s.soundId) ? s.soundId : first,
    offsets,
    split: Math.max(0, Math.min(1, Number.isFinite(s.split) ? s.split : 0.5)),
    dock: DOCKS.includes(s.dock) ? s.dock : 'top',
    heroRatio: Math.max(HERO_MIN, Math.min(HERO_MAX, Number.isFinite(s.heroRatio) ? s.heroRatio : HERO_DEFAULT)),
    statsOpen: s.statsOpen.filter((id, i, all) => has(id) && all.indexOf(id) === i),
    removeConfirmId: has(s.removeConfirmId) ? s.removeConfirmId : null,
    syncMode: ids.length >= 2 && s.syncMode,
  };
}

/** The tiles on screen: one video (the single player) up to `maxVideos` in Compare, and who owns clock and sound. */
export class CompareCoordinator {
  private readonly state = signal<CompareState>(reconcile({
    tiles: [], layout: 'grid', spotlightId: null, clockId: null, soundId: null, offsets: {}, split: 0.5,
    maxVideos: DEFAULT_MAX_VIDEOS, dock: 'top', heroRatio: HERO_DEFAULT, statsOpen: [], removeConfirmId: null,
    syncMode: false,
  }));
  readonly clock: ReadonlySignal<ClipInfo | null> = computed(() => {
    const s = this.state.value;
    return s.tiles.find((c) => c.id === s.clockId) ?? null;
  });

  constructor(private readonly platformMax: number) {
    this.commit({ ...this.state.peek(), maxVideos: Math.min(clampMax(platformMax), DEFAULT_MAX_VIDEOS) });
  }

  get view(): ReadonlySignal<CompareState> { return this.state; }

  ids(): ClipId[] {
    return this.state.peek().tiles.map((c) => c.id);
  }

  has(id: ClipId): boolean {
    return this.ids().includes(id);
  }

  clip(id: ClipId): ClipInfo | null {
    return this.state.peek().tiles.find((c) => c.id === id) ?? null;
  }

  count(): number {
    return this.state.peek().tiles.length;
  }

  /**
   * The host's session: its clips in the declared order (clips the order leaves out follow in their own order),
   * then its cap, never above what the platform allows. The first in order is the clock.
   */
  load(clips: readonly ClipInput[], order: readonly ClipId[], maxVideos: number): void {
    const max = Math.min(clampMax(maxVideos), clampMax(this.platformMax));
    const unique = clips.map(normalizeClip).filter((c, i, all) => all.findIndex((d) => d.id === c.id) === i);
    const rank = (c: ClipInfo): number => {
      const i = order.indexOf(c.id);
      return i < 0 ? order.length + unique.indexOf(c) : i;
    };
    const tiles = [...unique].sort((x, y) => rank(x) - rank(y)).slice(0, max);
    this.commit({
      ...this.state.peek(), tiles, maxVideos: max, layout: 'grid', offsets: {}, clockId: null, soundId: null,
      spotlightId: null, statsOpen: [], removeConfirmId: null, syncMode: false,
    });
  }

  /** The single player: exactly this clip. */
  single(input: ClipInput): void {
    const clip = normalizeClip(input);
    this.commit({
      ...this.state.peek(), tiles: [clip], layout: 'grid', offsets: {}, clockId: clip.id, soundId: clip.id,
      statsOpen: [], removeConfirmId: null, syncMode: false,
    });
  }

  add(input: ClipInput): AddResult {
    const clip = normalizeClip(input);
    const s = this.state.peek();
    if (s.tiles.some((c) => c.id === clip.id)) return 'duplicate';
    if (s.tiles.length >= s.maxVideos) return 'full';
    this.commit({ ...s, tiles: [...s.tiles, clip] });
    return 'added';
  }

  /** False when the clip is not there or is the last one (the single player never goes empty this way). */
  remove(id: ClipId): boolean {
    const s = this.state.peek();
    if (s.tiles.length <= 1 || !this.has(id)) return false;
    // Removing the enlarged tile collapses Spotlight: the user did not pick a new main tile.
    const layout = s.spotlightId === id ? 'grid' : s.layout;
    this.commit({ ...s, tiles: s.tiles.filter((c) => c.id !== id), layout, removeConfirmId: null });
    return true;
  }

  /** The host took a clip away (file deleted, rail click): this may empty the view. */
  drop(id: ClipId): boolean {
    const s = this.state.peek();
    if (!this.has(id)) return false;
    this.commit({ ...s, tiles: s.tiles.filter((c) => c.id !== id), layout: s.spotlightId === id ? 'grid' : s.layout });
    return true;
  }

  /** A new video in a tile's slot: it starts in step, and clock / sound / Spotlight follow the slot. */
  replace(oldId: ClipId, input: ClipInput, reload = false): boolean {
    const s = this.state.peek();
    const idx = s.tiles.findIndex((c) => c.id === oldId);
    const previous = s.tiles[idx];
    if (!previous) return false;
    const clip = reload ? mergeInfo({ ...previous, id: input.id }, input) : normalizeClip(input);
    if (clip.id !== oldId && this.has(clip.id)) return false;
    const swap = (id: ClipId | null): ClipId | null => (id === oldId ? clip.id : id);
    const tiles = s.tiles.slice();
    tiles[idx] = clip;
    const offsets = { ...s.offsets };
    delete offsets[oldId];
    if (reload && s.offsets[oldId]) offsets[clip.id] = s.offsets[oldId];
    this.commit({
      ...s, tiles, offsets, spotlightId: swap(s.spotlightId), clockId: swap(s.clockId), soundId: swap(s.soundId),
      statsOpen: s.statsOpen.filter((id) => id !== oldId),
      removeConfirmId: s.removeConfirmId === oldId ? null : s.removeConfirmId,
    });
    return true;
  }

  /** Clip info the decoder learnt (real fps / frame count): same slot, same offsets. */
  updateInfo(input: ClipInput): boolean {
    const s = this.state.peek();
    const idx = s.tiles.findIndex((c) => c.id === String(input.id));
    const old = s.tiles[idx];
    if (!old) return false;
    const tiles = s.tiles.slice();
    tiles[idx] = mergeInfo(old, input);
    this.commit({ ...s, tiles });
    return true;
  }

  /** Offsets, Spotlight and the Split sides follow the clip, not the slot. */
  move(from: number, to: number): boolean {
    const s = this.state.peek();
    const n = s.tiles.length;
    const ok = (i: number): boolean => Number.isInteger(i) && i >= 0 && i < n;
    if (!ok(from) || !ok(to) || from === to) return false;
    const tiles = s.tiles.slice();
    const [moved] = tiles.splice(from, 1);
    if (!moved) return false;
    tiles.splice(to, 0, moved);
    this.commit({ ...s, tiles });
    return true;
  }

  swapSides(): boolean {
    return this.count() === 2 && this.move(0, 1);
  }

  setLayout(layout: LayoutMode): boolean {
    const s = this.state.peek();
    if (s.tiles.length < 2 || (layout === 'split' && s.tiles.length !== 2) || s.layout === layout) return false;
    this.commit({
      ...s, layout, spotlightId: layout === 'spotlight' ? (s.spotlightId ?? s.clockId) : null, removeConfirmId: null,
    });
    return true;
  }

  toggleSplit(): boolean {
    const s = this.state.peek();
    if (s.tiles.length !== 2) return false;
    this.commit({ ...s, layout: s.layout === 'split' ? 'grid' : 'split', spotlightId: null, removeConfirmId: null });
    return true;
  }

  setDock(dock: DockSide): boolean {
    const s = this.state.peek();
    if (!DOCKS.includes(dock) || s.dock === dock) return false;
    this.commit({ ...s, dock });
    return true;
  }

  setHeroRatio(ratio: number): boolean {
    const s = this.state.peek();
    if (!Number.isFinite(ratio)) return false;
    const heroRatio = Math.max(HERO_MIN, Math.min(HERO_MAX, ratio));
    if (heroRatio === s.heroRatio) return false;
    this.commit({ ...s, heroRatio });
    return true;
  }

  toggleSyncMode(): boolean {
    const s = this.state.peek();
    if (s.tiles.length < 2) return false;
    this.commit({ ...s, syncMode: !s.syncMode });
    return true;
  }

  toggleTileStats(id: ClipId): boolean {
    const s = this.state.peek();
    if (!this.has(id)) return false;
    const open = s.statsOpen.includes(id);
    this.commit({ ...s, statsOpen: open ? s.statsOpen.filter((x) => x !== id) : [...s.statsOpen, id] });
    return true;
  }

  setRemoveConfirm(id: ClipId | null): boolean {
    const s = this.state.peek();
    const next = id !== null && this.has(id) ? id : null;
    if (next === s.removeConfirmId) return false;
    this.commit({ ...s, removeConfirmId: next });
    return true;
  }

  /** The camera-app gesture: enlarge into Spotlight, promote a strip tile, or collapse the enlarged one. */
  toggleEnlarge(id: ClipId): boolean {
    const s = this.state.peek();
    if (s.tiles.length < 2 || !this.has(id)) return false;
    if (s.layout === 'spotlight' && s.spotlightId === id) {
      this.commit({ ...s, layout: 'grid', spotlightId: null, removeConfirmId: null });
    } else {
      // Promoting a strip tile keeps an armed confirm; entering Spotlight from another layout drops it.
      const removeConfirmId = s.layout === 'spotlight' ? s.removeConfirmId : null;
      this.commit({ ...s, layout: 'spotlight', spotlightId: id, removeConfirmId });
    }
    return true;
  }

  /** The seek bar, frame counter and stepping follow another tile's frames. */
  setClock(id: ClipId): boolean {
    const s = this.state.peek();
    if (!this.has(id) || s.clockId === id) return false;
    this.commit({ ...s, clockId: id });
    return true;
  }

  /** A tile's offset in seconds (frames at that tile's own rate, or `fallbackFps` while its rate is unknown). */
  offsetSeconds(id: ClipId, fallbackFps = 0): number {
    const s = this.state.peek();
    const o = s.offsets[id] ?? IN_STEP;
    const c = this.clip(id);
    if (o.unit === 'ms') return o.value / 1000;
    const rate = c && c.fps > 0 ? c.fps : fallbackFps > 0 ? fallbackFps : 0;
    return rate > 0 ? o.value / rate : 0;
  }

  setSound(id: ClipId): boolean {
    const s = this.state.peek();
    if (!this.has(id) || s.soundId === id) return false;
    this.commit({ ...s, soundId: id });
    return true;
  }

  setOffset(id: ClipId, offset: TileOffset): boolean {
    const s = this.state.peek();
    if (!this.has(id) || s.tiles.length < 2) return false;
    this.commit({ ...s, offsets: { ...s.offsets, [id]: offset } });
    return true;
  }

  nudgeOffset(id: ClipId, direction: Direction): boolean {
    const o = this.state.peek().offsets[id] ?? IN_STEP;
    return this.setOffset(id, { unit: o.unit, value: o.value + direction * (o.unit === 'ms' ? MS_STEP : 1) });
  }

  /**
   * Frames or ms for a tile's offset, keeping the moment (media/player-state.js setOffsetUnit). ms keeps 1/1000, so
   * frames -> ms -> frames is lossless at 23.976 / 29.97. `fallbackFps` stands in for a tile whose rate is unknown.
   */
  setOffsetUnit(id: ClipId, unit: OffsetUnit, fallbackFps: number): boolean {
    const o = this.state.peek().offsets[id] ?? IN_STEP;
    if ((unit !== 'ms' && unit !== 'frames') || o.unit === unit) return false;
    const c = this.clip(id);
    const rate = c && c.fps > 0 ? c.fps : fallbackFps > 0 ? fallbackFps : 24;
    return this.setOffset(id, { unit, value: unit === 'ms' ? (o.value / rate) * 1000 : (o.value / 1000) * rate });
  }

  resetOffset(id: ClipId): boolean {
    const o = this.state.peek().offsets[id];
    return !!o && o.value !== 0 && this.setOffset(id, { unit: o.unit, value: 0 });
  }

  setSplit(ratio: number): boolean {
    const s = this.state.peek();
    if (s.layout !== 'split' || !Number.isFinite(ratio)) return false;
    this.commit({ ...s, split: ratio });
    return true;
  }

  /** Keeps one video as the single player (the clock tile by default); null when not in Compare. */
  leave(keepId?: ClipId): ClipId | null {
    const s = this.state.peek();
    if (s.tiles.length < 2) return null;
    const keep = s.tiles.find((c) => c.id === keepId) ?? s.tiles.find((c) => c.id === s.clockId) ?? s.tiles[0];
    if (!keep) return null;
    this.single(keep);
    return keep.id;
  }

  private commit(next: CompareState): void {
    this.state.value = deepFreeze(reconcile(next));
  }
}
