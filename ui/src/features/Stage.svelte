<script lang="ts">
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import Plus from '@lucide/svelte/icons/plus';
  import { flip } from 'svelte/animate';
  import type { Attachment } from 'svelte/attachments';
  import type { ReadonlySignal } from '@preact/signals-core';
  import type { ClipSurfacePort } from '../lib/clock';
  import { DropHint } from '../lib/dropHint.svelte';
  import type { HostActions, StepSizeControls } from '../lib/host';
  import { resolveStepSize, stepCommand } from '../lib/transport';
  import type { OverlaySource } from '../lib/overlayTrack';
  import type { ShortcutJumps } from '../lib/shortcuts';
  import type { ClipId, IPagePlatform, ISessionController, TileView } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import { StageGeometry, type StageView } from '../lib/stageGeometry';
  import { StageGestures } from '../lib/stageGestures.svelte';
  import { ringsPerTile, stageKind, unpreviewed, type StageKind } from '../lib/stageKind';
  import {
    DOCK, GRID, GRID_SLOTS, HERO_MAX, HERO_MIN, PICTURE, offsetSeconds, pictureStyle, type StageMenuAnchor,
  } from '../lib/stageLayout';
  import { CanvasSlots, observeTileSize } from '../lib/stageSurfaces.svelte';
  import { StageWheel } from '../lib/stageWheel';
  import LoadingRing from '../primitives/LoadingRing.svelte';
  import OverlayLayer from './OverlayLayer.svelte';
  import TileOverlay from './TileOverlay.svelte';
  import StageContextMenu from './StageContextMenu.svelte';
  import StageDockPreview from './StageDockPreview.svelte';
  import StageHeroDivider from './StageHeroDivider.svelte';
  import StageSplitDivider from './StageSplitDivider.svelte';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    /** Hears the tile sizes, so the host can size live transcodes, and picks the wheel bindings (the editor's without it). */
    platform?: Pick<IPagePlatform, 'reportTileSize'> & Partial<Pick<IPagePlatform, 'wheelPolicy'>>;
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
    onTileInfo?: (index: number) => void;
    /** Shapes drawn over each clip's picture, locked to the picture shown. */
    overlays?: OverlaySource;
    /** The encoded height of each tile playing a Live transcode. */
    transcodeHeights?: ReadonlySignal<ReadonlyMap<ClipId, number>>;
  }

  let { session, surfaces, platform, idle = false, actions, onAddVideo, jump, stepSize, onTileInfo, overlays, transcodeHeights }: Props = $props();
  const lentStep = $derived(stepSize ? fromSignal(stepSize.state) : null);
  const lentStepMode = $derived(stepSize ? fromSignal(stepSize.mode) : null);
  const lentCtrl = $derived(stepSize ? fromSignal(stepSize.ctrlJump) : null);
  const lentOverlays = $derived(overlays ? fromSignal(overlays) : null);

  const lentHeights = $derived(transcodeHeights ? fromSignal(transcodeHeights) : null);

  const layout = $derived(fromSignal(session.layout));
  const transport = $derived(fromSignal(session.transport));
  const chrome = $derived(fromSignal(session.chrome));
  const clock = $derived(fromSignal(surfaces.clock));

  const view = $derived(layout.current);
  const comparing = $derived(view.mode === 'compare' && view.tiles.length >= 2);
  const kind = $derived<StageKind>(stageKind(view));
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
  const hero = $derived(Math.min(HERO_MAX, Math.max(HERO_MIN, Number.isFinite(view.heroRatio) ? view.heroRatio : 0.7)));
  const pictureMode = $derived(view.picture.mode);
  const picture = $derived(PICTURE[pictureMode] ?? PICTURE.fit);
  const zoom = $derived(view.picture.zoom);
  const rate = $derived(transport.current.rate);
  const fastReport = $derived(chrome.current.transcode !== 'always');
  const spare = $derived(
    kind === 'grid' && view.canAdd && shown.length < view.maxVideos && (GRID_SLOTS[shown.length] ?? 0) > shown.length,
  );
  const zoomed = $derived(view.picture.zoomed);
  const pannable = $derived(view.picture.pannable);
  const pictureCss = $derived(pictureStyle(view.picture));
  const muted = $derived(transport.current.muted);
  const soundBlocked = $derived(transport.current.audioBlocked && !transport.current.muted);

  /** The frame each tile shows: the clock's time moved by the tile's offset against the clock tile's. */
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

  let stageEl = $state<HTMLElement>();
  let ctxMenu = $state<StageMenuAnchor | null>(null);

  const host: StageView = {
    get stage() { return stageEl; },
    get view() { return view; },
    get kind() { return kind; },
    get shown() { return shown; },
    get comparing() { return comparing; },
    get split() { return split; },
    get heroId() { return heroId; },
    get zoomed() { return zoomed; },
    get zoom() { return zoom; },
    get rate() { return rate; },
    get pictureMode() { return pictureMode; },
    canvasOf: (clipId) => surfaces.canvasOf(clipId),
    execute: (command) => session.execute(command),
  };
  const geometry = new StageGeometry(host);
  const gestures = new StageGestures(host, geometry);
  const drop = new DropHint();
  const canvases = new CanvasSlots((clipId) => surfaces.canvasOf(clipId), () => {
    void layout.current;
    void transport.current;
    void clock.current;
  });

  $effect(() => () => gestures.cancelClick());

  const reportTileSize: Attachment<HTMLElement> = (node) => (platform
    ? observeTileSize(node, platform, geometry.readTileSize, () => fastReport, () => {
      void [kind, shown.length, heroId, canvases.version, zoom, pictureMode, hero, dockSide, rate, fastReport];
    })
    : undefined);

  function onTileDblClick(clipId: ClipId): void {
    gestures.cancelClick();
    if (kind === 'grid' || kind === 'spotlight') session.execute({ type: 'toggleEnlarge', clipId });
  }

  function onTileLeave(tile: TileView): void {
    if (tile.removeConfirm) session.execute({ type: 'setRemoveConfirm', clipId: null });
  }

  function onStageDblClick(): void {
    if (kind !== 'single' || chrome.current.panel) return;
    gestures.cancelClick();
    session.execute({ type: 'toggleFullscreen' });
  }

  function onStageClick(event: MouseEvent): void {
    gestures.cancelClick();
    if (gestures.takeSwallowedClick()) return;
    if (ctxMenu) { ctxMenu = null; return; }
    if (chrome.current.panel) session.execute({ type: 'closePanel' });
    else if (kind === 'single' || kind === 'split') session.execute({ type: 'togglePlay' });
    else if (kind !== 'empty' && event.detail <= 1) gestures.armClick(() => session.execute({ type: 'togglePlay' }));
  }

  const wheel = new StageWheel();

  function onWheel(event: WheelEvent): void {
    wheel.handle(event, platform?.wheelPolicy ?? 'editor', {
      kind,
      dragging: Boolean(gestures.tileDrag?.lifted),
      transport: transport.current,
      jump,
      barStep: (dir) => (lentStep && lentStepMode && lentCtrl
        ? stepCommand(resolveStepSize(lentStep.current, lentStepMode.current, lentCtrl.current), dir)
        : null),
      geometry,
      execute: (command) => session.execute(command),
    });
  }

  function onStageContextMenu(event: MouseEvent): void {
    if (kind === 'empty' || !stageEl) return;
    event.preventDefault();
    // The page's hidden legacy menu listens on the document and must not open under this one.
    event.stopPropagation();
    const clipId = comparing ? geometry.tileAt(event.clientX, event.clientY, event.target) : null;
    const box = stageEl.getBoundingClientRect();
    ctxMenu = { x: Math.max(8, event.clientX - box.left), y: Math.max(8, event.clientY - box.top), clipId };
  }

  const stop = (event: Event): void => event.stopPropagation();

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
  data-pannable={pannable ? '' : undefined}
  data-dropping={drop.dropping ? '' : undefined}
  data-dragging={gestures.lifted ? '' : undefined}
  {@attach reportTileSize}
  {@attach gestures.attach}
  {@attach drop.attach}
  onclick={onStageClick}
  ondblclick={onStageDblClick}
  oncontextmenu={onStageContextMenu}
  onwheel={onWheel}
  class={['relative box-border size-full min-h-0 min-w-0 overflow-hidden bg-bg select-none', stageClass]}
>
  {#each gestures.displayTiles as tile, i (tile.clipId)}
    {@const id = tile.clipId}
    {@const tileDrag = gestures.tileDrag}
    {@const lifted = gestures.lifted}
    {@const dropTarget = gestures.dropTarget}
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
        lifted || gestures.panning ? 'cursor-grabbing' : pannable ? 'cursor-grab' : comparing && kind !== 'split' && 'cursor-pointer',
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
          {@attach canvases.slot(id)}
          style={pictureCss.pan}
          style:transform={pictureCss.transform}
          class={['absolute inset-0 origin-center [&>canvas]:block', picture]}
        ></div>
        {#if lentOverlays?.current.has(id)}
          <OverlayLayer {surfaces} clipId={id} tracks={lentOverlays.current.get(id) ?? []} picture={view.picture}
            canvasVersion={canvases.version} badge={kind === 'split' && i === 0 ? 'left' : 'right'} />
        {/if}
        {#if comparing}
          <TileOverlay {session} {tile} count={shown.length} syncMode={view.syncMode} {muted} frame={tileFrame(tile)}
            transcodeHeight={lentHeights?.current.get(id) ?? null}
            index={view.tiles.indexOf(tile)} {idle} onInfo={onTileInfo}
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

  {#if gestures.heroDragging}
    <StageDockPreview {hero} dock={gestures.dropDock ?? dockSide} docking={gestures.dropDock !== null} />
  {/if}

  {#if kind === 'split'}
    <StageSplitDivider {session} stage={stageEl} {split} />
  {/if}

  {#if kind === 'spotlight'}
    <StageHeroDivider {session} stage={stageEl} {hero} dock={view.dock} />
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
  {#if drop.dropping}
    <div
      data-drop-hint
      aria-hidden="true"
      class="pointer-events-none absolute inset-1 z-drop-target flex items-center justify-center rounded-btn border-2 border-dashed border-focus bg-fill-subtle"
    >
      <span class="rounded-btn bg-surface-float px-2 py-0.5 font-sans text-[11px] font-medium text-fg">Drop to compare</span>
    </div>
  {/if}
  <StageContextMenu {session} stage={stageEl} {kind} {actions} bind:menu={ctxMenu} />
</div>
