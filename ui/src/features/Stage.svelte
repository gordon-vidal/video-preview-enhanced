<script lang="ts">
  import ChevronsLeftRight from '@lucide/svelte/icons/chevrons-left-right';
  import Plus from '@lucide/svelte/icons/plus';
  import { untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import type { ClipSurfacePort } from '../lib/clock';
  import { PointerDrag } from '../lib/drag';
  import { ownsPlayerWheel } from '../lib/inputRouter';
  import { ARROW_KEYS, EDGE_KEYS, keepKeysLocal } from '../lib/keys';
  import type {
    ClipId, DockSide, IPagePlatform, ISessionController, PictureMode, TileSizeReport, TileView,
  } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import TileOverlay from './TileOverlay.svelte';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    /** Hears the tile sizes, so the host can size live transcodes; leave it out outside a page. */
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
  }

  let { session, surfaces, platform }: Props = $props();

  type Kind = 'empty' | 'single' | 'grid' | 'spotlight' | 'split';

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
  const NOT_A_DRAG = 'button, input, select, textarea, a, [role="separator"], [role="menu"], [data-tile-actions], [data-tile-pill]';

  const layout = $derived(fromSignal(session.layout));
  const transport = $derived(fromSignal(session.transport));
  const chrome = $derived(fromSignal(session.chrome));
  const clock = $derived(fromSignal(surfaces.clock));

  const view = $derived(layout.current);
  const comparing = $derived(view.mode === 'compare' && view.tiles.length >= 2);
  const kind = $derived<Kind>(
    view.mode === 'empty' || !view.tiles.length ? 'empty'
      : !comparing ? 'single'
      : view.layout === 'split' && view.tiles.length === 2 ? 'split'
      : view.layout === 'spotlight' ? 'spotlight'
      : 'grid',
  );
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
      return ['col-start-1 row-start-1', index === 1 && 'z-[1] [clip-path:inset(0_0_0_calc(var(--vpe-wipe)*100%))]'];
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

  // Paused wheel steps 1 frame; playing wheel adjusts volume with quiet feedback.
  function onStageWheel(event: WheelEvent): void {
    if (tileDrag?.lifted) { event.preventDefault(); return; }
    if (kind !== 'empty' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      zoomAt(event);
      return;
    }
    if (ownsPlayerWheel(event)) return;
    if (kind === 'empty' || !event.deltaY) return;
    event.preventDefault();
    const dir = event.deltaY > 0 ? 1 : -1;
    if (transport.current.playing) {
      const next = Math.round(Math.min(1, Math.max(0, transport.current.volume - dir * 0.05)) * 100) / 100;
      session.execute({ type: 'setVolume', volume: next });
      session.execute({ type: 'showToast', text: `Volume ${Math.round(next * 100)}% [↑ ↓]`, ms: 1100 });
      return;
    }
    session.execute({ type: 'step', frames: dir });
  }

  let ctxMenu = $state<{ x: number; y: number; clipId: ClipId | null } | null>(null);
  const ctxTile = $derived(ctxMenu?.clipId ? (view.tiles.find((t) => t.clipId === ctxMenu?.clipId) ?? null) : null);

  function onStageContextMenu(event: MouseEvent): void {
    if (kind === 'empty' || !stageEl) return;
    event.preventDefault();
    const clipId = comparing ? tileAt(event.clientX, event.clientY, event.target) : null;
    const box = stageEl.getBoundingClientRect();
    const height = clipId ? 300 : 196;
    const x = Math.min(Math.max(8, event.clientX - box.left), Math.max(8, box.width - 188));
    const y = Math.min(Math.max(8, event.clientY - box.top), Math.max(8, box.height - height));
    ctxMenu = { x, y, clipId };
  }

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

  interface TileDrag {
    readonly pointerId: number;
    readonly clipId: ClipId;
    readonly from: number;
    readonly hero: boolean;
    readonly x: number;
    readonly y: number;
    lifted: boolean;
    target: ClipId | null;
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
  let swallowClick = false;
  const lifted = $derived(tileDrag?.lifted ? tileDrag.clipId : null);
  const dropTarget = $derived(tileDrag?.lifted ? tileDrag.target : null);
  const dropDock = $derived(tileDrag?.lifted ? tileDrag.dock : null);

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
      if (!drag.target || drag.target === drag.clipId) return;
      const target = view.tiles.find((t) => t.clipId === drag.target);
      if (!target) return;
      if (kind === 'spotlight' && target.clipId === heroId) session.execute({ type: 'toggleEnlarge', clipId: drag.clipId });
      else session.execute({ type: 'moveTile', from: drag.from, to: view.tiles.indexOf(target) });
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
        return;
      }
      if (kind !== 'grid' && kind !== 'spotlight') return;
      const from = view.tiles.findIndex((t) => t.clipId === clipId);
      if (from < 0) return;
      tileDrag = {
        pointerId: event.pointerId, clipId, from, hero: kind === 'spotlight' && clipId === heroId,
        x: event.clientX, y: event.clientY, lifted: false, target: null, dock: null,
      };
    };
    const move = (event: PointerEvent): void => {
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
      if (d.hero) d.dock = edgeDock(event.clientX, event.clientY);
      else {
        const over = tileAt(event.clientX, event.clientY);
        d.target = over && over !== d.clipId ? over : null;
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
    node.addEventListener('pointerup', up, opts);
    node.addEventListener('pointercancel', cancel, opts);
    node.addEventListener('lostpointercapture', cancel, opts);
    node.addEventListener('dragstart', (event) => event.preventDefault(), opts);
    return () => {
      end(false);
      lifetime.abort();
    };
  };

  function addVideo(event: MouseEvent): void {
    event.stopPropagation();
    session.execute({ type: 'pickVideo' });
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
  data-dragging={lifted ? '' : undefined}
  {@attach reportTileSize}
  {@attach stageGestures}
  onclick={onStageClick}
  oncontextmenu={onStageContextMenu}
  onwheel={onStageWheel}
  class={['relative box-border size-full min-h-0 min-w-0 overflow-hidden bg-bg select-none', stageClass]}
>
  {#each shown as tile, i (tile.clipId)}
    {@const id = tile.clipId}
    <!-- Double-click is a pointer shortcut; the tile's Spotlight button does the same from the keyboard. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div data-tile={id} data-letter={tile.letter} ondblclick={() => onTileDblClick(id)}
      onpointerleave={() => onTileLeave(tile)}
      data-lifted={lifted === id ? '' : undefined}
      data-drop-target={dropTarget === id ? '' : undefined}
      class={[
        'group/tile relative min-h-0 min-w-0 overflow-hidden',
        comparing && kind !== 'split' && (zoomed ? 'cursor-grab' : 'cursor-pointer'),
        lifted === id && 'opacity-60',
        tileClass(tile, i),
      ]}>
      <div
        data-canvas-slot
        {@attach canvasSlot(id)}
        style:transform={pictureTransform}
        class={['absolute inset-0 origin-center [&>canvas]:block [&>canvas]:size-full', picture]}
      ></div>
      {#if dropTarget === id}
        <div data-drop-highlight aria-hidden="true"
          class="pointer-events-none absolute inset-0 z-[4] border-2 border-focus bg-fill-subtle"></div>
      {/if}
      {#if comparing}
        <TileOverlay {session} {tile} count={shown.length} syncMode={view.syncMode} {muted} frame={tileFrame(tile)}
          side={kind === 'split' ? (i === 0 ? 'L' : 'R') : null} />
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

  {#if dropDock}
    <div data-dock-preview={dropDock} aria-hidden="true"
      class={[
        'pointer-events-none absolute z-[5] border-2 border-focus bg-fill-subtle',
        dropDock === 'top' && 'inset-x-0 top-0 h-[calc(var(--vpe-hero)*100%)]',
        dropDock === 'bottom' && 'inset-x-0 bottom-0 h-[calc(var(--vpe-hero)*100%)]',
        dropDock === 'left' && 'inset-y-0 left-0 w-[calc(var(--vpe-hero)*100%)]',
        dropDock === 'right' && 'inset-y-0 right-0 w-[calc(var(--vpe-hero)*100%)]',
      ]}></div>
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
        'vpe-focus-ring absolute top-0 bottom-0 left-[calc(var(--vpe-wipe)*100%)] z-[2] flex w-[13px] -translate-x-1/2',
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
        'group vpe-focus-ring absolute z-[2] flex touch-none items-center justify-center outline-none',
        HERO_DIVIDER[view.dock],
      ]}
    >
      <span aria-hidden="true" class={[
        'bg-fg opacity-0 shadow-low group-hover:opacity-60 group-focus-visible:opacity-100',
        sideways ? 'h-full w-px' : 'h-px w-full',
      ]}></span>
    </div>
  {/if}
  {#if ctxMenu}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <div
      role="menu"
      tabindex="-1"
      aria-label={ctxTile ? `Tile ${ctxTile.letter} menu` : 'Player context menu'}
      data-tile-menu={ctxTile?.clipId}
      style:left="{ctxMenu.x}px"
      style:top="{ctxMenu.y}px"
      onclick={stop}
      onpointerdown={stop}
      oncontextmenu={stop}
      class="vpe-card absolute z-[20] flex w-[180px] flex-col py-1 font-sans text-[12px]"
    >
      {#snippet item(label: string, run: () => void, key = '', checked: boolean | null = null)}
        <button type="button" role={checked === null ? 'menuitem' : 'menuitemcheckbox'}
          aria-checked={checked === null ? undefined : checked}
          onclick={() => runCtx(run)}
          class="flex h-[26px] cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-3 text-left text-fg hover:bg-row-hover">
          <span class="truncate">{checked ? '✓ ' : ''}{label}</span>{#if key}<kbd class="font-mono text-[10px] text-dim">{key}</kbd>{/if}
        </button>
      {/snippet}
      {#snippet sep()}<div class="my-1 h-px bg-sep" role="separator"></div>{/snippet}
      {@render item(transport.current.playing ? 'Pause' : 'Play', () => session.execute({ type: 'togglePlay' }), 'Space')}
      {#if ctxTile}
        {@const t = ctxTile}
        {@render sep()}
        {@render item(`${t.letter} sets the clock`, () => session.execute({ type: 'setClock', clipId: t.clipId }), '', t.isClock)}
        {@render item(`Sound from ${t.letter}`, () => session.execute({ type: 'setSound', clipId: t.clipId }), '', t.isSound)}
        {#if kind !== 'split'}
          {@render item(t.isSpotlight ? 'Back to grid' : `Spotlight ${t.letter}`, () => session.execute({ type: 'toggleEnlarge', clipId: t.clipId }))}
        {/if}
        {@render item('Edit sync offsets…', () => session.execute({ type: 'openPanel', panel: 'sync' }))}
        {@render sep()}
        {@render item(`Remove ${t.letter}`, () => session.execute({ type: 'removeClip', clipId: t.clipId }))}
        {#if view.canAdd}
          {@render item('Add video…', () => session.execute({ type: 'pickVideo' }))}
        {/if}
        {@render item('Exit compare', () => session.execute({ type: 'leaveCompare', keepId: t.clipId }))}
      {:else}
        {@render item(transport.current.onEnd === 'loop' ? 'Loop: On' : 'Loop playback',
          () => session.execute({ type: 'setOnEnd', mode: transport.current.onEnd === 'loop' ? 'off' : 'loop' }), 'R')}
        {@render sep()}
        {@render item('Set A mark', () => session.execute({ type: 'setAbMark', end: 'a' }), 'A')}
        {@render item('Set B mark', () => session.execute({ type: 'setAbMark', end: 'b' }), 'B')}
      {/if}
      {@render sep()}
      {@render item('Player settings', () => session.execute({ type: 'togglePanel', panel: 'settings' }))}
      {@render item('Keyboard shortcuts', () => session.execute({ type: 'toggleShortcuts' }), '?')}
    </div>
  {/if}
</div>
