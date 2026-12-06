<script lang="ts">
  import type { Attachment } from 'svelte/attachments';
  import type { ClipSurfacePort } from '../lib/clock';
  import { PointerDrag } from '../lib/drag';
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
  const HERO_MIN = 0.1;
  const HERO_MAX = 0.9;
  const SPLIT_STEP = 0.01;
  const SPLIT_PAGE = 0.1;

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
  const dock = $derived(DOCK[view.dock]);
  const strip = $derived(Math.max(1, shown.length - 1));
  const sideways = $derived(view.dock === 'left' || view.dock === 'right');
  const split = $derived(Math.min(1, Math.max(0, Number.isFinite(view.split) ? view.split : 0.5)));
  const splitPct = $derived(Math.round(split * 100));
  const hero = $derived(Math.min(HERO_MAX, Math.max(HERO_MIN, Number.isFinite(view.heroRatio) ? view.heroRatio : 0.7)));
  const heroPct = $derived(Math.round(hero * 100));
  const picture = $derived(PICTURE[view.picture.mode] ?? PICTURE.fit);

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

  /**
   * Lends the decoder's canvas to the slot. A decoder that restarts under the same clip brings a new canvas, so every
   * session or clock update asks again; the same element is left where it is.
   */
  function canvasSlot(clipId: ClipId): Attachment<HTMLElement> {
    return (node) => {
      let shownCanvas: HTMLCanvasElement | null = null;
      const off = $effect.root(() => {
        $effect(() => {
          void layout.current;
          void transport.current;
          void clock.current;
          const canvas = surfaces.canvasOf(clipId);
          if (canvas === shownCanvas) return;
          if (shownCanvas?.parentNode === node) shownCanvas.remove();
          shownCanvas = canvas;
          if (canvas && canvas.parentNode !== node) node.append(canvas);
        });
      });
      return () => {
        off();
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

  function onTileDblClick(clipId: ClipId): void {
    if (comparing) session.execute({ type: 'toggleEnlarge', clipId });
  }

  function readTileSize(): TileSizeReport | null {
    const stage = stageEl;
    if (!stage || !shown.length) return null;
    const dpr = window.devicePixelRatio || 1;
    const tiles = shown.flatMap((tile) => {
      const el = stage.querySelector<HTMLElement>(`[data-tile="${CSS.escape(tile.clipId)}"]`);
      if (!el) return [];
      const box = el.getBoundingClientRect();
      return [{ clipId: tile.clipId, w: Math.round(box.width * dpr), h: Math.round(box.height * dpr) }];
    });
    const first = tiles[0];
    if (!first) return null;
    return {
      w: first.w, h: first.h, n: shown.length, layout: kind, zoom: view.picture.zoom, rate: transport.current.rate,
      actual: view.picture.mode === 'actual', ...(comparing ? { tiles } : {}),
    };
  }

  const reportTileSize: Attachment<HTMLElement> = (node) => {
    const target = platform;
    if (!target) return;
    const report = (): void => target.reportTileSize(readTileSize, chrome.current.transcode !== 'always');
    const observer = new ResizeObserver(report);
    observer.observe(node);
    const off = $effect.root(() => {
      $effect(() => {
        void kind;
        void shown.length;
        void view.picture.zoom;
        void view.picture.mode;
        void view.heroRatio;
        void view.dock;
        void transport.current.rate;
        report();
      });
    });
    return () => {
      off();
      observer.disconnect();
    };
  };

  function onStageClick(): void {
    if (chrome.current.panel) session.execute({ type: 'closePanel' });
    else if (kind !== 'empty') session.execute({ type: 'togglePlay' });
  }

  // A trackpad pinch arrives as a wheel with ctrlKey set: it zooms, never steps.
  function onStageWheel(event: WheelEvent): void {
    if (event.ctrlKey || event.metaKey) return;
    if (kind === 'empty' || transport.current.playing || !event.deltaY) return;
    session.execute({ type: 'step', frames: event.deltaY > 0 ? 1 : -1 });
  }

  const stop = (event: Event): void => event.stopPropagation();
</script>

<!-- Click and wheel are pointer shortcuts; the keyboard has Space and , / . for the same. -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  bind:this={stageEl}
  data-stage={kind}
  style:--vpe-wipe={split}
  style:--vpe-hero={hero}
  style:--vpe-strip={strip}
  {@attach reportTileSize}
  onclick={onStageClick}
  onwheel={onStageWheel}
  class={['relative box-border size-full min-h-0 min-w-0 overflow-hidden bg-bg select-none', stageClass]}
>
  {#each shown as tile, i (tile.clipId)}
    {@const id = tile.clipId}
    <!-- Double-click is a pointer shortcut; the tile's Spotlight button does the same from the keyboard. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div data-tile={id} data-letter={tile.letter} ondblclick={() => onTileDblClick(id)}
      class={['relative min-h-0 min-w-0 overflow-hidden', tileClass(tile, i)]}>
      <div
        data-canvas-slot
        {@attach canvasSlot(id)}
        class={['absolute inset-0 [&>canvas]:block [&>canvas]:size-full', picture]}
      ></div>
      {#if comparing}
        <TileOverlay {session} {tile} count={shown.length} syncMode={view.syncMode} side={kind === 'split' ? (i === 0 ? 'L' : 'R') : null} />
      {/if}
    </div>
  {/each}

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
</div>
