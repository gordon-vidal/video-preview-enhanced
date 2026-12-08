<script lang="ts">
  import ChevronsLeftRight from '@lucide/svelte/icons/chevrons-left-right';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import Plus from '@lucide/svelte/icons/plus';
  import { flip } from 'svelte/animate';
  import { untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import type { ClipSurfacePort } from '../lib/clock';
  import { PointerDrag } from '../lib/drag';
  import type { HostActions, StepSizeControls } from '../lib/host';
  import { resolveStepSize, stepCommand } from '../lib/stepSize';
  import { ownsPlayerWheel } from '../lib/inputRouter';
  import { ARROW_KEYS, EDGE_KEYS, keepKeysLocal } from '../lib/keys';
  import type { NavSize, ShortcutJumps } from '../lib/shortcuts';
  import type {
    ClipId, DockSide, IPagePlatform, ISessionController, PictureMode, TileSizeReport, TileView,
  } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import { ringsPerTile, stageKind, unpreviewed, type StageKind } from '../lib/stageKind';
  import LoadingRing from '../primitives/LoadingRing.svelte';
  import TileOverlay from './TileOverlay.svelte';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    /** Hears the tile sizes, so the host can size live transcodes; leave it out outside a page. */
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
    /** True when the pointer has been idle over the player; fades tile chrome away. */
    idle?: boolean;
    /** The page's frame copy and save; without them the menus leave those rows out. */
    actions?: HostActions;
    /** Opens the folder picker in the page; without it the spare cell falls back to the OS file dialog. */
    onAddVideo?: () => void;
    /** The wheel's and Shift+wheel's seek sizes (settings `jump.wheel`, `jump.wheelShift`). */
    jump?: Pick<ShortcutJumps, 'wheel' | 'wheelShift'>;
    /** The bar's step size: the plain wheel seeks by it; without it the wheel falls back to `jump.wheel`. */
    stepSize?: StepSizeControls;
  }

  let { session, surfaces, platform, idle = false, actions, onAddVideo, jump, stepSize }: Props = $props();
  const lentStep = $derived(stepSize ? fromSignal(stepSize.state) : null);
  const lentStepMode = $derived(stepSize ? fromSignal(stepSize.mode) : null);
  const lentCtrl = $derived(stepSize ? fromSignal(stepSize.ctrlJump) : null);

  type Kind = StageKind;

  /** Cells per Grid layout, so a spare cell can offer "Add video". */
  const GRID_SLOTS: Readonly<Record<number, number>> = { 2: 2, 3: 4, 4: 4, 5: 6, 6: 6, 7: 9, 8: 9, 9: 9 };

  const GRID: Readonly<Record<number, string>> = {
    2: 'grid-cols-2 grid-rows-1',
    3: 'grid-cols-2 grid-rows-2',
    4: 'grid-cols-2 grid-rows-2',
    5: 'grid-cols-3 grid-rows-2',
    6: 'grid-cols-3 grid-rows-2',
    7: 'grid-cols-3 grid-rows-3',
    8: 'grid-cols-3 grid-rows-3',
    9: 'grid-cols-3 grid-rows-3',
  };
  const DOCK = {
    top: {
      stage: 'grid-rows-[minmax(0,calc(var(--vpe-hero)*100%))_minmax(0,1fr)]',
      hero: 'col-span-full row-start-1', strip: 'row-start-2',
    },
    bottom: {
      stage: 'grid-rows-[minmax(0,1fr)_minmax(0,calc(var(--vpe-hero)*100%))]',
      hero: 'col-span-full row-start-2', strip: 'row-start-1',
    },
    left: {
      stage: 'grid-cols-[minmax(0,calc(var(--vpe-hero)*100%))_minmax(0,1fr)]',
      hero: 'row-span-full col-start-1', strip: 'col-start-2',
    },
    right: {
      stage: 'grid-cols-[minmax(0,1fr)_minmax(0,calc(var(--vpe-hero)*100%))]',
      hero: 'row-span-full col-start-2', strip: 'col-start-1',
    },
  } as const;
  const PICTURE: Readonly<Record<PictureMode, string>> = {
    fit: '[&>canvas]:object-contain',
    fill: '[&>canvas]:object-cover',
    stretch: '[&>canvas]:object-fill',
    actual: '[&>canvas]:object-none',
  };
  const HERO_DIVIDER: Readonly<Record<DockSide, string>> = {
    top: 'inset-x-0 top-[calc(var(--vpe-hero)*100%)] h-[9px] -translate-y-1/2 cursor-ns-resize',
    bottom: 'inset-x-0 top-[calc((1_-_var(--vpe-hero))*100%)] h-[9px] -translate-y-1/2 cursor-ns-resize',
    left: 'inset-y-0 left-[calc(var(--vpe-hero)*100%)] w-[9px] -translate-x-1/2 cursor-ew-resize',
    right: 'inset-y-0 left-[calc((1_-_var(--vpe-hero))*100%)] w-[9px] -translate-x-1/2 cursor-ew-resize',
  };
  const HERO_GROW: Readonly<Record<DockSide, { grow: string; shrink: string }>> = {
    top: { grow: 'ArrowDown', shrink: 'ArrowUp' },
    bottom: { grow: 'ArrowUp', shrink: 'ArrowDown' },
    left: { grow: 'ArrowRight', shrink: 'ArrowLeft' },
    right: { grow: 'ArrowLeft', shrink: 'ArrowRight' },
  };
  /** Matches Chromium's native 500 ms dblclick window so a slow double-click never toggles play first. */
  const DBLCLICK_MS = 220;
  const HERO_MIN = 0.1;
  const HERO_MAX = 0.9;
  const SPLIT_STEP = 0.01;
  const SPLIT_PAGE = 0.1;
  const LIFT_PX = 6;
  const PAN_PX = 4;
  /** Fraction of the stage from an edge where a dragged Spotlight hero docks. */
  const EDGE_DOCK = 0.18;
  const ZOOM_MAX = 64;
  const NOT_A_DRAG = 'button, input, select, textarea, a, [role="separator"], [role="menu"], [data-tile-actions]';

  const layout = $derived(fromSignal(session.layout));
  const transport = $derived(fromSignal(session.transport));
  const chrome = $derived(fromSignal(session.chrome));
  const clock = $derived(fromSignal(surfaces.clock));

  const view = $derived(layout.current);
  const comparing = $derived(view.mode === 'compare' && view.tiles.length >= 2);
  const kind = $derived<Kind>(stageKind(view));
  const waiting = $derived(ringsPerTile(kind) ? unpreviewed(transport.current) : []);
  const shown = $derived(kind === 'empty' ? [] : comparing ? view.tiles : view.tiles.slice(0, 1));
  const heroId = $derived(
    kind === 'spotlight' ? (view.tiles.find((t) => t.isSpotlight)?.clipId ?? view.spotlightId ?? view.tiles[0]?.clipId) : null,
  );
  const dockSide = $derived(view.dock);
  const dock = $derived(DOCK[dockSide]);
  const strip = $derived(Math.max(1, shown.length - 1));
  const sideways = $derived(view.dock === 'left' || view.dock === 'right');
  const split = $derived(Math.min(1, Math.max(0, Number.isFinite(view.split) ? view.split : 0.5)));
  const splitPct = $derived(Math.round(split * 100));
  const hero = $derived(Math.min(HERO_MAX, Math.max(HERO_MIN, Number.isFinite(view.heroRatio) ? view.heroRatio : 0.7)));
  const heroPct = $derived(Math.round(hero * 100));
  const pictureMode = $derived(view.picture.mode);
  const picture = $derived(PICTURE[pictureMode] ?? PICTURE.fit);
  const count = $derived(shown.length);
  const zoom = $derived(view.picture.zoom);
  const rate = $derived(transport.current.rate);
  const fastReport = $derived(chrome.current.transcode !== 'always');
  const spare = $derived(
    kind === 'grid' && view.canAdd && shown.length < view.maxVideos && (GRID_SLOTS[shown.length] ?? 0) > shown.length,
  );
  const zoomed = $derived(view.picture.zoomed);
  const pictureTransform = $derived(
    zoomed
      ? `scale(${zoom}) translate(${(0.5 - view.picture.cx) * 100}%, ${(0.5 - view.picture.cy) * 100}%)`
      : undefined,
  );
  const muted = $derived(transport.current.muted);

  /** The frame each tile shows: the clock's time moved by the tile's offset against the clock tile's. */
  function offsetSeconds(tile: TileView | undefined, fps: number): number {
    if (!tile) return 0;
    const v = Number.isFinite(tile.offset.value) ? tile.offset.value : 0;
    if (tile.offset.unit === 'ms') return v / 1000;
    return fps > 0 ? v / fps : 0;
  }

  function tileFrame(tile: TileView): number | null {
    const snap = clock.current;
    const live = snap.playing && snap.fps > 0;
    const fps = live ? snap.fps : transport.current.fps;
    if (!(fps > 0)) return null;
    const time = live ? snap.time : transport.current.time;
    const base = offsetSeconds(view.tiles.find((t) => t.isClock), fps);
    return Math.max(0, Math.round((time + offsetSeconds(tile, fps) - base) * fps));
  }

  const stageClass = $derived.by(() => {
    switch (kind) {
      case 'grid': return ['grid gap-[2px]', GRID[shown.length] ?? 'grid-cols-4 auto-rows-fr'];
      case 'spotlight': return [
        'grid gap-[2px]', dock.stage,
        sideways ? 'grid-rows-[repeat(var(--vpe-strip),minmax(0,1fr))]' : 'grid-cols-[repeat(var(--vpe-strip),minmax(0,1fr))]',
      ];
      default: return 'grid grid-cols-1 grid-rows-1';
    }
  });

  function tileClass(tile: TileView, index: number): (string | false)[] {
    if (kind === 'split') {
      return ['col-start-1 row-start-1', index === 1 && 'z-stage-layer [clip-path:inset(0_0_0_calc(var(--vpe-wipe)*100%))]'];
    }
    if (kind === 'spotlight') return [tile.clipId === heroId ? dock.hero : dock.strip];
    return [];
  }

  let canvasVersion = $state(0);

  /**
   * Lends the decoder's canvas to the slot. A decoder that restarts under the same clip brings a new canvas, so every
   * session or clock update asks again; the same element is left where it is.
   */
  function canvasSlot(clipId: ClipId): Attachment<HTMLElement> {
    return (node) => {
      let shownCanvas: HTMLCanvasElement | null = null;
      let sizeObserver: MutationObserver | null = null;
      const watchCanvas = (canvas: HTMLCanvasElement | null): void => {
        sizeObserver?.disconnect();
        sizeObserver = null;
        if (!canvas) return;
        sizeObserver = new MutationObserver(() => { canvasVersion += 1; });
        sizeObserver.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
      };
      const off = $effect.root(() => {
        $effect(() => {
          void layout.current;
          void transport.current;
          void clock.current;
          const canvas = surfaces.canvasOf(clipId);
          if (canvas === shownCanvas) return;
          if (shownCanvas?.parentNode === node) shownCanvas.remove();
          shownCanvas = canvas;
          watchCanvas(canvas);
          if (canvas && canvas.parentNode !== node) node.append(canvas);
          canvasVersion += 1;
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

  let stageEl = $state<HTMLElement>();

  const wipe = new PointerDrag((event) => {
    const box = stageEl?.getBoundingClientRect();
    if (!box?.width) return;
    setSplit((event.clientX - box.left) / box.width);
  });
  const keepDividerKeys = keepKeysLocal(['ArrowLeft', 'ArrowRight', 'Home', 'End', ' ', 'Enter']);

  function setSplit(ratio: number): void {
    session.execute({ type: 'setSplit', ratio: Math.min(1, Math.max(0, ratio)) });
  }

  function onDividerKey(event: KeyboardEvent): void {
    keepDividerKeys(event);
    const step = event.shiftKey ? SPLIT_PAGE : SPLIT_STEP;
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = split - step;
    else if (event.key === 'ArrowRight') next = split + step;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = 1;
    if (next === null) return;
    event.preventDefault();
    setSplit(Math.round(next * 100) / 100);
  }

  const heroDrag = new PointerDrag((event) => {
    const box = stageEl?.getBoundingClientRect();
    if (!box?.width || !box.height) return;
    const ratio = {
      top: (event.clientY - box.top) / box.height,
      bottom: (box.bottom - event.clientY) / box.height,
      left: (event.clientX - box.left) / box.width,
      right: (box.right - event.clientX) / box.width,
    }[view.dock];
    setHero(ratio);
  });
  const keepHeroKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ' ', 'Enter']);

  function setHero(ratio: number): void {
    session.execute({ type: 'setHeroRatio', ratio: Math.min(HERO_MAX, Math.max(HERO_MIN, ratio)) });
  }

  function onHeroKey(event: KeyboardEvent): void {
    keepHeroKeys(event);
    const step = event.shiftKey ? SPLIT_PAGE : SPLIT_STEP;
    const { grow, shrink } = HERO_GROW[view.dock];
    let next: number | null = null;
    if (event.key === grow) next = hero + step;
    else if (event.key === shrink) next = hero - step;
    else if (event.key === 'Home') next = HERO_MIN;
    else if (event.key === 'End') next = HERO_MAX;
    if (next === null) return;
    event.preventDefault();
    setHero(Math.round(next * 100) / 100);
  }

  let clickTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelClick(): void {
    if (clickTimer !== null) clearTimeout(clickTimer);
    clickTimer = null;
  }

  $effect(() => cancelClick);

  function onTileDblClick(clipId: ClipId): void {
    cancelClick();
    if (kind === 'grid' || kind === 'spotlight') session.execute({ type: 'toggleEnlarge', clipId });
  }

  function onTileLeave(tile: TileView): void {
    if (tile.removeConfirm) session.execute({ type: 'setRemoveConfirm', clipId: null });
  }

  /** The picture inside the tile, as the decoder must draw it: a letterboxed clip without its bars. */
  function pictureSize(clipId: ClipId, w: number, h: number): { w: number; h: number } {
    const canvas = surfaces.canvasOf(clipId);
    const cw = canvas?.width ?? 0;
    const ch = canvas?.height ?? 0;
    if (!cw || !ch || pictureMode === 'fill' || pictureMode === 'stretch') return { w, h };
    if (pictureMode === 'actual') return { w: Math.min(cw, w), h: Math.min(ch, h) };
    const scale = Math.min(w / cw, h / ch);
    return { w: cw * scale, h: ch * scale };
  }

  function readTileSize(): TileSizeReport | null {
    const stage = stageEl;
    if (!stage || !shown.length) return null;
    const dpr = window.devicePixelRatio || 1;
    const tiles = shown.flatMap((tile) => {
      const el = stage.querySelector<HTMLElement>(`[data-tile="${CSS.escape(tile.clipId)}"]`);
      if (!el) return [];
      const box = el.getBoundingClientRect();
      const size = comparing ? { w: box.width, h: box.height } : pictureSize(tile.clipId, box.width, box.height);
      return [{ clipId: tile.clipId, w: Math.round(size.w * dpr), h: Math.round(size.h * dpr) }];
    });
    const first = tiles[0];
    if (!first) return null;
    return {
      w: first.w, h: first.h, n: count, layout: kind, zoom, rate, actual: pictureMode === 'actual',
      ...(comparing ? { tiles } : {}),
    };
  }

  const reportTileSize: Attachment<HTMLElement> = (node) => {
    const target = platform;
    if (!target) return;
    const report = (): void => target.reportTileSize(readTileSize, untrack(() => fastReport));
    const observer = new ResizeObserver(report);
    observer.observe(node);
    const off = $effect.root(() => {
      $effect(() => {
        void [kind, count, heroId, canvasVersion, zoom, pictureMode, hero, dockSide, rate, fastReport];
        report();
      });
    });
    return () => {
      off();
      observer.disconnect();
    };
  };

  function onStageDblClick(): void {
    if (kind !== 'single' || chrome.current.panel) return;
    cancelClick();
    session.execute({ type: 'toggleFullscreen' });
  }

  $effect(() => {
    if (!ctxMenu) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      ctxMenu = null;
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  function onStageClick(event: MouseEvent): void {
    cancelClick();
    if (swallowClick) { swallowClick = false; return; }
    if (ctxMenu) { ctxMenu = null; return; }
    if (chrome.current.panel) session.execute({ type: 'closePanel' });
    else if (kind === 'single' || kind === 'split') session.execute({ type: 'togglePlay' });
    else if (kind !== 'empty' && event.detail <= 1) {
      clickTimer = setTimeout(() => {
        clickTimer = null;
        session.execute({ type: 'togglePlay' });
      }, DBLCLICK_MS);
    }
  }

  function seekBy(size: NavSize, dir: 1 | -1): void {
    if (size === 'frame') session.execute({ type: 'step', frames: dir });
    else session.execute({ type: 'skip', seconds: dir * size });
  }

  // Paused wheel seeks by the bar's step size (jump.wheel only without one); playing wheel adjusts volume with quiet feedback; Shift+wheel always seeks by jump.wheelShift.
  function onStageWheel(event: WheelEvent): void {
    if (tileDrag?.lifted) { event.preventDefault(); return; }
    if (kind !== 'empty' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      zoomAt(event);
      return;
    }
    if (ownsPlayerWheel(event)) return;
    // Chromium on Windows and macOS turns Shift+wheel into a sideways scroll: deltaX, with deltaY 0.
    const delta = event.deltaY || (event.shiftKey ? event.deltaX : 0);
    if (kind === 'empty' || !delta) return;
    event.preventDefault();
    const dir = delta > 0 ? 1 : -1;
    if (event.shiftKey) {
      seekBy(jump?.wheelShift ?? 1, dir);
      return;
    }
    if (transport.current.playing) {
      const next = Math.round(Math.min(1, Math.max(0, transport.current.volume - dir * 0.05)) * 100) / 100;
      session.execute({ type: 'setVolume', volume: next });
      session.execute({ type: 'showToast', text: `Volume ${Math.round(next * 100)}% [↑ ↓]`, ms: 1100 });
      return;
    }
    if (lentStep && lentStepMode && lentCtrl) {
      session.execute(stepCommand(resolveStepSize(lentStep.current, lentStepMode.current, lentCtrl.current), dir));
      return;
    }
    seekBy(jump?.wheel ?? 'frame', dir);
  }

  const soundBlocked = $derived(transport.current.audioBlocked && !transport.current.muted);

  const DROP_TYPES = ['text/uri-list', 'application/vnd.code.uri-list', 'resourceurls'];
  let dragDepth = 0;
  let dropping = $state(false);

  function carriesVideo(event: DragEvent): boolean {
    const types = event.dataTransfer?.types;
    return Boolean(types) && DROP_TYPES.some((t) => Array.from(types!).includes(t));
  }

  function endDrop(): void {
    dragDepth = 0;
    dropping = false;
  }

  const dropHint: Attachment<HTMLElement> = (node) => {
    const lifetime = new AbortController();
    const opts = { signal: lifetime.signal };
    node.addEventListener('dragenter', (event) => {
      if (!carriesVideo(event)) return;
      dragDepth += 1;
      dropping = true;
    }, opts);
    node.addEventListener('dragover', (event) => {
      if (carriesVideo(event)) dropping = true;
    }, opts);
    node.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) dropping = false;
    }, opts);
    // A drop elsewhere, or a drag cancelled, never reaches the stage.
    window.addEventListener('drop', endDrop, { capture: true, signal: lifetime.signal });
    window.addEventListener('dragend', endDrop, { capture: true, signal: lifetime.signal });
    return () => {
      lifetime.abort();
      endDrop();
    };
  };

  let ctxMenu = $state<{ x: number; y: number; clipId: ClipId | null } | null>(null);
  const ctxTile = $derived(ctxMenu?.clipId ? (view.tiles.find((t) => t.clipId === ctxMenu?.clipId) ?? null) : null);

  function onStageContextMenu(event: MouseEvent): void {
    if (kind === 'empty' || !stageEl) return;
    event.preventDefault();
    // The page's hidden legacy menu listens on the document and must not open under this one.
    event.stopPropagation();
    const clipId = comparing ? tileAt(event.clientX, event.clientY, event.target) : null;
    const box = stageEl.getBoundingClientRect();
    ctxMenu = { x: Math.max(8, event.clientX - box.left), y: Math.max(8, event.clientY - box.top), clipId };
  }

  const clampMenu: Attachment<HTMLElement> = (el) => {
    const stage = stageEl;
    if (!stage || !ctxMenu) return;
    const maxX = Math.max(8, stage.clientWidth - el.offsetWidth - 8);
    const maxY = Math.max(8, stage.clientHeight - el.offsetHeight - 8);
    const nx = Math.min(Math.max(8, ctxMenu.x), maxX);
    const ny = Math.min(Math.max(8, ctxMenu.y), maxY);
    if (nx !== ctxMenu.x || ny !== ctxMenu.y) ctxMenu = { ...ctxMenu, x: nx, y: ny };
  };

  function runCtx(fn: () => void): void {
    fn();
    ctxMenu = null;
  }

  const stop = (event: Event): void => event.stopPropagation();

  const tileEl = (clipId: ClipId): HTMLElement | null =>
    stageEl?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(clipId)}"]`) ?? null;

  /** The tile under the point: Split Wipe stacks both tiles, so the divider decides. */
  function tileAt(clientX: number, clientY: number, target: EventTarget | null = null): ClipId | null {
    if (!stageEl) return null;
    if (kind === 'split') {
      const box = stageEl.getBoundingClientRect();
      const pick = clientX - box.left < box.width * split ? shown[0] : shown[1];
      return pick?.clipId ?? null;
    }
    const own = target instanceof Element ? target.closest<HTMLElement>('[data-tile]') : null;
    if (own && stageEl.contains(own)) return own.dataset['tile'] ?? null;
    for (const tile of shown) {
      const box = tileEl(tile.clipId)?.getBoundingClientRect();
      if (box && clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom) return tile.clipId;
    }
    return null;
  }

  /** Tells the session the tile's size, so lockstep zoom and pan use the picture under the pointer. */
  function measure(clipId: ClipId): DOMRect | null {
    const box = tileEl(clipId)?.getBoundingClientRect();
    if (!box?.width || !box.height) return null;
    const canvas = surfaces.canvasOf(clipId);
    const own = clipId !== view.clockId && canvas && canvas.width > 0 && canvas.height > 0;
    session.execute({
      type: 'setViewport', size: { w: box.width, h: box.height }, dpr: window.devicePixelRatio || 1,
      ...(own ? { source: { w: canvas.width, h: canvas.height } } : {}),
    });
    return box;
  }

  function zoomAt(event: WheelEvent): void {
    const clipId = tileAt(event.clientX, event.clientY, event.target) ?? shown[0]?.clipId;
    if (!clipId) return;
    const box = measure(clipId);
    const raw = Math.exp(-Math.max(-300, Math.min(300, Number(event.deltaY) || 0)) * 0.002);
    const factor = Math.min(raw, ZOOM_MAX / (zoom || 1));
    session.execute({
      type: 'zoomBy', factor, ...(box ? { at: { x: event.clientX - box.left, y: event.clientY - box.top } } : {}),
    });
  }

  interface SlotRect {
    readonly clipId: ClipId;
    readonly index: number;
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  }
  interface TileDrag {
    readonly pointerId: number;
    readonly clipId: ClipId;
    readonly from: number;
    readonly hero: boolean;
    readonly x: number;
    readonly y: number;
    readonly originLeft: number;
    readonly originTop: number;
    readonly originW: number;
    readonly originH: number;
    readonly slots: readonly SlotRect[];
    dx: number;
    dy: number;
    lifted: boolean;
    target: ClipId | null;
    targetIndex: number;
    dock: DockSide | null;
  }
  interface Pan {
    readonly pointerId: number;
    readonly clipId: ClipId;
    readonly x: number;
    readonly y: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  }

  let tileDrag = $state<TileDrag | null>(null);
  let pan: Pan | null = null;
  let panning = $state(false);
  let swallowClick = false;
  const lifted = $derived(tileDrag?.lifted ? tileDrag.clipId : null);
  const dropTarget = $derived(tileDrag?.lifted ? tileDrag.target : null);
  const dropDock = $derived(tileDrag?.lifted ? tileDrag.dock : null);
  const heroDragging = $derived(Boolean(tileDrag?.lifted && tileDrag.hero));
  const previewDock = $derived<DockSide>(dropDock ?? dockSide);
  const dockBoxes = $derived.by(() => {
    const h = hero * 100;
    const s = 100 - h;
    switch (previewDock) {
      case 'top': return { hero: { l: 0, t: 0, w: 100, h }, strip: { l: 0, t: h, w: 100, h: s } };
      case 'bottom': return { hero: { l: 0, t: s, w: 100, h }, strip: { l: 0, t: 0, w: 100, h: s } };
      case 'left': return { hero: { l: 0, t: 0, w: h, h: 100 }, strip: { l: h, t: 0, w: s, h: 100 } };
      case 'right': return { hero: { l: s, t: 0, w: h, h: 100 }, strip: { l: 0, t: 0, w: s, h: 100 } };
    }
  });

  /** Live reordered tiles while dragging in Grid (or Spotlight strip) so other tiles animate smoothly around the skeleton. */
  const displayTiles = $derived.by(() => {
    const d = tileDrag;
    if (!d?.lifted || d.hero) return shown;
    if (kind === 'spotlight' && d.target === heroId) return shown;
    if (d.targetIndex === d.from || d.targetIndex < 0 || d.targetIndex >= shown.length) return shown;
    const next = shown.slice();
    const [moved] = next.splice(d.from, 1);
    if (!moved) return shown;
    next.splice(d.targetIndex, 0, moved);
    return next;
  });

  function snapshotSlots(): SlotRect[] {
    const out: SlotRect[] = [];
    for (let i = 0; i < shown.length; i++) {
      const t = shown[i]!;
      const box = tileEl(t.clipId)?.getBoundingClientRect();
      if (box) out.push({ clipId: t.clipId, index: i, left: box.left, top: box.top, right: box.right, bottom: box.bottom });
    }
    return out;
  }

  function slotAt(slots: readonly SlotRect[], clientX: number, clientY: number): SlotRect | null {
    for (const s of slots) {
      if (clientX >= s.left && clientX <= s.right && clientY >= s.top && clientY <= s.bottom) return s;
    }
    return null;
  }

  function edgeDock(clientX: number, clientY: number): DockSide | null {
    const box = stageEl?.getBoundingClientRect();
    if (!box?.width || !box.height) return null;
    const fx = (clientX - box.left) / box.width;
    const fy = (clientY - box.top) / box.height;
    const near = [
      ['top', fy], ['bottom', 1 - fy], ['left', fx], ['right', 1 - fx],
    ] as const;
    const best = near.reduce((a, b) => (b[1] < a[1] ? b : a));
    return best[1] <= EDGE_DOCK ? best[0] : null;
  }

  /**
   * Drag a Grid or strip tile onto another to move it there, a strip tile onto the hero to swap it into the Spotlight,
   * or the hero to an edge to dock it; while zoomed the same press pans every tile in lockstep. Everything it starts
   * (pointer capture, the Escape listener) ends with the stage.
   */
  const stageGestures: Attachment<HTMLElement> = (node) => {
    const lifetime = new AbortController();
    const opts = { signal: lifetime.signal };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (tileDrag?.lifted || pan?.moved) {
        event.preventDefault();
        event.stopPropagation();
        end(false);
      }
    };
    const release = (pointerId: number): void => {
      if (node.hasPointerCapture?.(pointerId)) node.releasePointerCapture(pointerId);
    };
    const end = (commit: boolean): void => {
      const drag = tileDrag;
      const panned = pan;
      tileDrag = null;
      pan = null;
      panning = false;
      window.removeEventListener('keydown', onKey, true);
      if (panned) {
        release(panned.pointerId);
        if (panned.moved) swallowClick = true;
      }
      if (!drag) return;
      release(drag.pointerId);
      if (!drag.lifted) return;
      swallowClick = true;
      if (!commit) return;
      if (drag.hero) {
        if (drag.dock && drag.dock !== view.dock) session.execute({ type: 'setDock', dock: drag.dock });
        return;
      }
      if (kind === 'spotlight' && drag.target === heroId) {
        session.execute({ type: 'toggleEnlarge', clipId: drag.clipId });
        return;
      }
      if (drag.targetIndex !== drag.from && drag.targetIndex >= 0 && drag.targetIndex < view.tiles.length) {
        const nextOrder = view.tiles.slice();
        const [moved] = nextOrder.splice(drag.from, 1);
        if (moved) nextOrder.splice(drag.targetIndex, 0, moved);
        session.execute({ type: 'moveTile', from: drag.from, to: drag.targetIndex });
        if ((drag.targetIndex === 0 || drag.from === 0) && nextOrder[0] && nextOrder[0].clipId !== view.clockId) {
          session.execute({ type: 'setClock', clipId: nextOrder[0].clipId });
        }
      }
    };
    const down = (event: PointerEvent): void => {
      if (event.button !== 0 || tileDrag || pan) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest(NOT_A_DRAG)) return;
      const cell = target.closest<HTMLElement>('[data-tile]');
      const clipId = cell?.dataset['tile'];
      if (!clipId || !node.contains(cell)) return;
      swallowClick = false;
      if (zoomed) {
        pan = { pointerId: event.pointerId, clipId, x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false };
        panning = true;
        return;
      }
      if (kind !== 'grid' && kind !== 'spotlight') return;
      const from = view.tiles.findIndex((t) => t.clipId === clipId);
      if (from < 0) return;
      const box = cell.getBoundingClientRect();
      tileDrag = {
        pointerId: event.pointerId, clipId, from, hero: kind === 'spotlight' && clipId === heroId,
        x: event.clientX, y: event.clientY,
        originLeft: box.left, originTop: box.top, originW: box.width, originH: box.height,
        slots: snapshotSlots(), dx: 0, dy: 0,
        lifted: false, target: null, targetIndex: from, dock: null,
      };
    };
    const move = (event: PointerEvent): void => {
      if (event.type === 'pointermove' && event.buttons === 0 && (pan || tileDrag)) {
        end(false);
        return;
      }
      const p = pan;
      if (p && event.pointerId === p.pointerId) {
        if (!p.moved) {
          if (Math.hypot(event.clientX - p.x, event.clientY - p.y) < PAN_PX) return;
          p.moved = true;
          try { node.setPointerCapture(event.pointerId); } catch { /* synthetic pointer */ }
          window.addEventListener('keydown', onKey, { capture: true, signal: lifetime.signal });
        }
        const dx = event.clientX - p.lastX;
        const dy = event.clientY - p.lastY;
        p.lastX = event.clientX;
        p.lastY = event.clientY;
        measure(p.clipId);
        session.execute({ type: 'panBy', dx, dy });
        return;
      }
      const d = tileDrag;
      if (!d || event.pointerId !== d.pointerId) return;
      if (!d.lifted) {
        if (Math.hypot(event.clientX - d.x, event.clientY - d.y) < LIFT_PX) return;
        d.lifted = true;
        cancelClick();
        try { node.setPointerCapture(event.pointerId); } catch { /* synthetic pointer */ }
        window.addEventListener('keydown', onKey, { capture: true, signal: lifetime.signal });
      }
      d.dx = event.clientX - d.x;
      d.dy = event.clientY - d.y;
      if (d.hero) {
        d.dock = edgeDock(event.clientX, event.clientY);
      } else {
        const hit = slotAt(d.slots, event.clientX, event.clientY);
        if (hit && hit.clipId !== d.clipId) {
          d.target = hit.clipId;
          d.targetIndex = hit.index;
        } else if (hit && hit.clipId === d.clipId) {
          d.target = null;
          d.targetIndex = d.from;
        }
      }
    };
    const up = (event: PointerEvent): void => {
      if (tileDrag?.pointerId === event.pointerId) {
        move(event);
        end(true);
      } else if (pan?.pointerId === event.pointerId) end(true);
    };
    const cancel = (event: PointerEvent): void => {
      if (tileDrag?.pointerId === event.pointerId || pan?.pointerId === event.pointerId) end(false);
    };
    node.addEventListener('pointerdown', down, opts);
    node.addEventListener('pointermove', move, opts);
    window.addEventListener('pointerup', up, opts);
    window.addEventListener('pointercancel', cancel, opts);
    node.addEventListener('lostpointercapture', cancel, opts);
    node.addEventListener('dragstart', (event) => event.preventDefault(), opts);
    return () => {
      end(false);
      lifetime.abort();
    };
  };

  function addVideo(event: MouseEvent): void {
    event.stopPropagation();
    if (onAddVideo) onAddVideo();
    else session.execute({ type: 'pickVideo' });
  }
</script>

<!-- Click and wheel are pointer shortcuts; the keyboard has Space and , / . for the same. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  bind:this={stageEl}
  data-stage={kind}
  style:--vpe-wipe={split}
  style:--vpe-hero={hero}
  style:--vpe-strip={strip}
  data-zoomed={zoomed ? '' : undefined}
  data-dropping={dropping ? '' : undefined}
  data-dragging={lifted ? '' : undefined}
  {@attach reportTileSize}
  {@attach stageGestures}
  {@attach dropHint}
  onclick={onStageClick}
  ondblclick={onStageDblClick}
  oncontextmenu={onStageContextMenu}
  onwheel={onStageWheel}
  class={['relative box-border size-full min-h-0 min-w-0 overflow-hidden bg-bg select-none', stageClass]}
>
  {#each displayTiles as tile, i (tile.clipId)}
    {@const id = tile.clipId}
    {@const isHeld = lifted === id && tileDrag !== null}
    {@const isSwapTarget = dropTarget === id && kind === 'spotlight' && id === heroId}
    <!-- Double-click is a pointer shortcut; the tile's Spotlight button does the same from the keyboard. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      animate:flip={{ duration: lifted && !isHeld ? 180 : 0 }}
      data-tile={id}
      data-letter={tile.letter}
      ondblclick={() => onTileDblClick(id)}
      onpointerleave={() => onTileLeave(tile)}
      data-lifted={isHeld ? '' : undefined}
      data-drop-target={dropTarget === id ? '' : undefined}
      class={[
        'group/tile relative min-h-0 min-w-0',
        isHeld ? 'overflow-visible' : 'overflow-hidden',
        lifted || panning ? 'cursor-grabbing' : zoomed ? 'cursor-grab' : comparing && kind !== 'split' && 'cursor-pointer',
        tileClass(tile, i),
      ]}>
      {#if isHeld && !(kind === 'spotlight' && dropTarget === heroId)}
        <div
          data-drop-highlight={!tileDrag?.hero && dropTarget ? '' : undefined}
          data-drop-skeleton
          aria-hidden="true"
          class={[
            'pointer-events-none absolute inset-1 z-drop-target flex items-center justify-center rounded-btn border-2 border-dashed bg-fill-subtle',
            tileDrag?.hero ? 'border-bd-subtle' : 'border-focus',
          ]}
        >
          <span class="rounded-btn bg-surface-float px-2 py-0.5 font-mono text-[11px] font-semibold text-fg opacity-80">
            {tile.letter}
          </span>
        </div>
      {/if}
      <div
        data-tile-body
        style:left={isHeld && tileDrag ? `${tileDrag.originLeft + tileDrag.dx}px` : undefined}
        style:top={isHeld && tileDrag ? `${tileDrag.originTop + tileDrag.dy}px` : undefined}
        style:width={isHeld && tileDrag ? `${tileDrag.originW}px` : undefined}
        style:height={isHeld && tileDrag ? `${tileDrag.originH}px` : undefined}
        class={[
          isHeld
            ? 'pointer-events-none fixed z-drag-ghost scale-[0.94] overflow-hidden rounded-btn bg-bg shadow-high ring-2 ring-focus transition-[transform,box-shadow] duration-100'
            : 'absolute inset-0 overflow-hidden',
        ]}
      >
        <div
          data-canvas-slot
          {@attach canvasSlot(id)}
          style:transform={pictureTransform}
          class={['absolute inset-0 origin-center [&>canvas]:block [&>canvas]:size-full', picture]}
        ></div>
        {#if comparing}
          <TileOverlay {session} {tile} count={shown.length} syncMode={view.syncMode} {muted} frame={tileFrame(tile)}
            index={view.tiles.indexOf(tile)} {idle}
            side={kind === 'split' ? (i === 0 ? 'L' : 'R') : null} />
        {/if}
        {#if waiting.includes(id)}
          <div role="status" aria-label={`Loading ${tile.letter}`} data-tile-loading
            class="pointer-events-none absolute inset-0 flex items-center justify-center text-fg">
            <LoadingRing />
          </div>
        {/if}
      </div>
      {#if isSwapTarget}
        <div data-drop-highlight aria-hidden="true"
          class="pointer-events-none absolute inset-1 z-drop-target flex items-center justify-center rounded-btn border-2 border-dashed border-focus bg-fill-subtle">
          <span class="rounded-btn bg-surface-float px-2 py-0.5 font-sans text-[11px] font-medium text-fg">Swap into Spotlight</span>
        </div>
      {/if}
    </div>
  {/each}

  {#if spare}
    <button type="button" data-add-cell aria-label="Add video to compare" title="Add video to compare"
      onclick={addVideo} ondblclick={stop}
      class={[
        'vpe-focus-ring flex min-h-0 min-w-0 cursor-pointer flex-col items-center justify-center gap-1 border border-dashed',
        'border-bd-subtle bg-transparent font-sans text-[12px] text-dim hover:border-bd-active hover:bg-fill-subtle hover:text-fg',
      ]}>
      <Plus size={18} /><span>Add video</span>
    </button>
  {/if}

  {#if heroDragging}
    <div
      data-dock-strip-preview
      aria-hidden="true"
      style:left="calc({dockBoxes.strip.l}% + 4px)"
      style:top="calc({dockBoxes.strip.t}% + 4px)"
      style:width="calc({dockBoxes.strip.w}% - 8px)"
      style:height="calc({dockBoxes.strip.h}% - 8px)"
      class={[
        'pointer-events-none absolute z-reflow-ghost rounded-btn border border-dashed border-bd-subtle bg-bg/40 transition-[left,top,width,height,opacity] duration-200 ease-out',
        dropDock ? 'opacity-100' : 'opacity-0',
      ]}
    ></div>
    <div
      data-dock-preview={dropDock ?? undefined}
      aria-hidden="true"
      style:left="calc({dockBoxes.hero.l}% + 4px)"
      style:top="calc({dockBoxes.hero.t}% + 4px)"
      style:width="calc({dockBoxes.hero.w}% - 8px)"
      style:height="calc({dockBoxes.hero.h}% - 8px)"
      class={[
        'pointer-events-none absolute z-reflow-target flex items-center justify-center rounded-btn border-2 border-dashed border-focus bg-fill-subtle transition-[left,top,width,height,opacity] duration-200 ease-out',
        dropDock ? 'opacity-100' : 'opacity-0',
      ]}
    >
      <span class="rounded-btn bg-surface-float px-2 py-0.5 font-sans text-[11px] font-medium text-fg">
        Dock {previewDock}
      </span>
    </div>
  {/if}

  {#if kind === 'split'}
    <!-- A focusable separator is a widget (WAI-ARIA window splitter); Svelte's a11y table does not know that. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      role="separator"
      tabindex="0"
      aria-label="Split position"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={splitPct}
      aria-valuetext="A {splitPct}%, B {100 - splitPct}%"
      title="Drag, or ← → (Shift: 10 %), Home / End"
      data-split-divider
      {@attach wipe.attach}
      onclick={stop}
      ondblclick={stop}
      onwheel={stop}
      onkeydown={onDividerKey}
      class={[
        'vpe-focus-ring absolute top-0 bottom-0 left-[calc(var(--vpe-wipe)*100%)] z-divider flex w-[13px] -translate-x-1/2',
        'cursor-ew-resize touch-none justify-center outline-none',
      ]}
    >
      <span aria-hidden="true" class="h-full w-px bg-fg shadow-low"></span>
      <span aria-hidden="true" data-split-knob
        class="vpe-card absolute top-1/2 left-1/2 flex size-[24px] -translate-1/2 items-center justify-center rounded-full text-fg shadow-low [&_svg]:size-3.5">
        <ChevronsLeftRight size={14} />
      </span>
    </div>
  {/if}

  {#if kind === 'spotlight'}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      role="separator"
      tabindex="0"
      aria-label="Spotlight size"
      aria-orientation={sideways ? 'vertical' : 'horizontal'}
      aria-valuemin={HERO_MIN * 100}
      aria-valuemax={HERO_MAX * 100}
      aria-valuenow={heroPct}
      aria-valuetext="Spotlight {heroPct}%"
      title="Drag, or the arrow keys (Shift: 10 %), Home / End"
      data-hero-divider={view.dock}
      {@attach heroDrag.attach}
      onclick={stop}
      ondblclick={stop}
      onwheel={stop}
      onkeydown={onHeroKey}
      class={[
        'group vpe-focus-ring absolute z-divider flex touch-none items-center justify-center outline-none',
        HERO_DIVIDER[view.dock],
      ]}
    >
      <span aria-hidden="true" class={[
        'bg-fg opacity-0 shadow-low group-hover:opacity-60 group-focus-visible:opacity-100',
        sideways ? 'h-full w-px' : 'h-px w-full',
      ]}></span>
    </div>
  {/if}
  {#if soundBlocked && kind !== 'empty'}
    <button
      type="button"
      data-unmute-pill
      aria-label="Click to unmute"
      onclick={(event) => { event.stopPropagation(); session.execute({ type: 'unlockAudio' }); }}
      ondblclick={stop}
      onpointerdown={stop}
      class={[
        'vpe-card vpe-focus-ring absolute top-2 left-1/2 z-tile-chrome inline-flex h-[26px] -translate-x-1/2 cursor-pointer items-center gap-1.5',
        'px-2.5 font-sans text-[12px] text-fg shadow-low hover:bg-hover',
      ]}
    >
      <Volume2 size={13} aria-hidden="true" />Click to unmute
    </button>
  {/if}
  {#if dropping}
    <div
      data-drop-hint
      aria-hidden="true"
      class="pointer-events-none absolute inset-1 z-drop-target flex items-center justify-center rounded-btn border-2 border-dashed border-focus bg-fill-subtle"
    >
      <span class="rounded-btn bg-surface-float px-2 py-0.5 font-sans text-[11px] font-medium text-fg">Drop to compare</span>
    </div>
  {/if}
  {#if ctxMenu}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <div
      role="menu"
      tabindex="-1"
      aria-label={ctxTile ? `Tile ${ctxTile.letter} menu` : 'Player context menu'}
      data-tile-menu={ctxTile?.clipId}
      {@attach clampMenu}
      style:left="{ctxMenu.x}px"
      style:top="{ctxMenu.y}px"
      onclick={stop}
      onpointerdown={stop}
      oncontextmenu={stop}
      class="vpe-card absolute z-context-menu flex w-[200px] flex-col py-1 font-sans text-[12px]"
    >
      {#snippet item(label: string, run: () => void, key = '', checked: boolean | null = null)}
        <button type="button" role={checked === null ? 'menuitem' : 'menuitemcheckbox'}
          aria-checked={checked === null ? undefined : checked}
          onclick={() => runCtx(run)}
          class="flex h-[26px] cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-2.5 text-left text-fg hover:bg-row-hover">
          <span class="truncate">{checked ? '✓ ' : ''}{label}</span>{#if key}<kbd class="font-mono text-[11px] text-dim">{key}</kbd>{/if}
        </button>
      {/snippet}
      {#snippet sep()}<div class="my-1 h-px bg-sep" role="separator"></div>{/snippet}
      {@render item(transport.current.playing ? 'Pause' : 'Play', () => session.execute({ type: 'togglePlay' }), 'Space')}
      {#if ctxTile}
        {@const t = ctxTile}
        {@render sep()}
        {@render item(t.isClock ? `${t.letter} is primary` : `Make ${t.letter} primary`, () => {
          const idx = view.tiles.findIndex((tile) => tile.clipId === t.clipId);
          if (idx > 0) session.execute({ type: 'moveTile', from: idx, to: 0 });
          if (!t.isClock) session.execute({ type: 'setClock', clipId: t.clipId });
        }, '', t.isClock)}
        {@render item(`Sound from ${t.letter}`, () => session.execute({ type: 'setSound', clipId: t.clipId }), '', t.isSound)}
        {#if kind !== 'split'}
          {@render item(t.isSpotlight ? 'Back to grid' : `Spotlight ${t.letter}`, () => session.execute({ type: 'toggleEnlarge', clipId: t.clipId }))}
        {/if}
        {@render item('Edit sync offsets', () => session.execute({ type: 'toggleSyncMode' }), '', view.syncMode)}
        {#if actions}
          {@render sep()}
          {@render item('Copy tile frame', () => actions.copyTileFrame(t.clipId))}
          {@render item('Copy tile time', () => actions.copyTileTime(t.clipId))}
        {/if}
        {@render sep()}
        {@render item('Replace video…', () => session.execute({ type: 'pickReplacement', clipId: t.clipId }))}
        {@render item(`Remove ${t.letter}`, () => session.execute({ type: 'removeClip', clipId: t.clipId }))}
        {#if view.canAdd}
          {@render item('Add video…', () => session.execute({ type: 'pickVideo' }))}
        {/if}
        {@render item('Exit compare', () => session.execute({ type: 'leaveCompare', keepId: t.clipId }))}
      {:else}
        {@render item(transport.current.onEnd === 'loop' ? 'Loop: On' : 'Loop playback',
          () => session.execute({ type: 'setOnEnd', mode: transport.current.onEnd === 'loop' ? 'off' : 'loop' }), 'R')}
        {@render sep()}
        {#if actions}
          {@render item('Copy frame', () => actions.copyFrame(), 'Ctrl+C')}
          {@render item('Save frame as PNG…', () => actions.saveFrame(), 'S')}
          {@render item('Copy timestamp', () => actions.copyTimestamp(), 'T')}
          {@render sep()}
        {/if}
        {@render item('Set A mark', () => session.execute({ type: 'setAbMark', end: 'a' }), 'A')}
        {@render item('Set B mark', () => session.execute({ type: 'setAbMark', end: 'b' }), 'B')}
        {#if transport.current.ab.a || transport.current.ab.b}
          {@render item('Clear A–B range', () => session.execute({ type: 'clearAb' }))}
        {/if}
        {#if session.capabilities.maxVideos > 1}
          {@render sep()}
          {@render item(chrome.current.capture ? 'Stop adding to Compare' : 'Start Compare',
            () => session.execute({ type: 'toggleCapture' }), 'Shift+D')}
        {/if}
        {@render item(chrome.current.rail.open ? 'Hide sidebar' : 'Show Tools & Folder',
          () => session.execute({ type: 'toggleRail' }))}
      {/if}
      {@render sep()}
      {@render item('Player settings', () => session.execute({ type: 'togglePanel', panel: 'settings' }))}
      {@render item('Keyboard shortcuts', () => session.execute({ type: 'toggleShortcuts' }), '?')}
    </div>
  {/if}
</div>
