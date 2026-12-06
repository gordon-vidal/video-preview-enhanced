<script lang="ts">
  import type { Attachment } from 'svelte/attachments';
  import type { ClipSurfacePort } from '../lib/clock';
  import { PointerDrag } from '../lib/drag';
  import { keepKeysLocal } from '../lib/keys';
  import type { ClipId, ISessionController, PictureMode, TileView } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import TileOverlay from './TileOverlay.svelte';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
  }

  let { session, surfaces }: Props = $props();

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
  const STRIP_COLS: Readonly<Record<number, string>> = {
    1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-3', 4: 'grid-cols-4', 5: 'grid-cols-5', 6: 'grid-cols-6',
    7: 'grid-cols-7', 8: 'grid-cols-8',
  };
  const STRIP_ROWS: Readonly<Record<number, string>> = {
    1: 'grid-rows-1', 2: 'grid-rows-2', 3: 'grid-rows-3', 4: 'grid-rows-4', 5: 'grid-rows-5', 6: 'grid-rows-6',
    7: 'grid-rows-7', 8: 'grid-rows-8',
  };
  const DOCK = {
    bottom: {
      stage: 'grid-rows-[minmax(0,calc(var(--vpe-hero)*100%))_minmax(0,1fr)]',
      hero: 'col-span-full row-start-1', strip: 'row-start-2',
    },
    top: {
      stage: 'grid-rows-[minmax(0,1fr)_minmax(0,calc(var(--vpe-hero)*100%))]',
      hero: 'col-span-full row-start-2', strip: 'row-start-1',
    },
    left: {
      stage: 'grid-cols-[minmax(0,1fr)_minmax(0,calc(var(--vpe-hero)*100%))]',
      hero: 'row-span-full col-start-2', strip: 'col-start-1',
    },
    right: {
      stage: 'grid-cols-[minmax(0,calc(var(--vpe-hero)*100%))_minmax(0,1fr)]',
      hero: 'row-span-full col-start-1', strip: 'col-start-2',
    },
  } as const;
  const PICTURE: Readonly<Record<PictureMode, string>> = {
    fit: '[&>canvas]:object-contain',
    fill: '[&>canvas]:object-cover',
    stretch: '[&>canvas]:object-fill',
    actual: '[&>canvas]:object-none',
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
  const picture = $derived(PICTURE[view.picture.mode] ?? PICTURE.fit);

  const stageClass = $derived.by(() => {
    switch (kind) {
      case 'grid': return ['grid gap-[2px]', GRID[shown.length] ?? 'grid-cols-4 auto-rows-fr'];
      case 'spotlight': return [
        'grid gap-[2px]', dock.stage, sideways ? STRIP_ROWS[strip] ?? 'auto-rows-fr' : STRIP_COLS[strip] ?? 'auto-cols-fr',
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
  onclick={onStageClick}
  onwheel={onStageWheel}
  class={['relative box-border size-full min-h-0 min-w-0 overflow-hidden bg-bg select-none', stageClass]}
>
  {#each shown as tile, i (tile.clipId)}
    {@const id = tile.clipId}
    <div data-tile={id} data-letter={tile.letter} class={['relative min-h-0 min-w-0 overflow-hidden', tileClass(tile, i)]}>
      <div
        data-canvas-slot
        {@attach canvasSlot(id)}
        class={['absolute inset-0 [&>canvas]:block [&>canvas]:size-full', picture]}
      ></div>
      {#if comparing}
        <TileOverlay {session} {tile} syncMode={view.syncMode} side={kind === 'split' ? (i === 0 ? 'L' : 'R') : null} />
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
</div>
