<script lang="ts">
  import { untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { fromSignal } from '../../lib/signal.svelte';
  import {
    LOUPE_PX, LOUPE_SCALE, besidePointer, drawLoupe, gridLayout, pixelUnder, readout, yuvLine,
    type GridLayout, type InspectionPort, type InspectorMode,
  } from '../../lib/inspect';

  interface Props {
    inspection: InspectionPort;
    mode: InspectorMode;
    /** Changes whenever the picture moves (zoom, pan, layout): the grid is laid out again. */
    layoutKey?: unknown;
  }

  let { inspection, mode, layoutKey }: Props = $props();

  interface Shown {
    readonly lines: readonly string[];
    readonly block: ArrayLike<number> | null;
    readonly x: number;
    readonly y: number;
  }

  let host = $state<HTMLElement | null>(null);
  let mouse = $state<{ x: number; y: number } | null>(null);
  let shown = $state.raw<Shown | null>(null);
  let yuv = $state<string | null>(null);
  let grid = $state.raw<GridLayout | null>(null);
  let cardWidth = $state(0);
  let cardHeight = $state(0);

  const box = $derived.by(() => {
    void mouse;
    return host?.getBoundingClientRect() ?? null;
  });
  const marker = $derived(mouse && box ? { left: mouse.x - box.left, top: mouse.y - box.top } : null);
  const place = $derived(mouse && box ? besidePointer(mouse, box, cardWidth, cardHeight) : null);
  const loupe = $derived(mode === 'loupe' && !!shown?.block);

  let seq = 0;

  function layoutGrid(): void {
    const el = host;
    grid = el ? gridLayout(inspection.picture(), el.getBoundingClientRect(), inspection.gridAllowed()) : null;
  }

  function pick(): void {
    const el = host;
    const at = mouse && el ? pixelUnder(inspection.picture(), mouse.x, mouse.y) : null;
    layoutGrid();
    const mine = ++seq;
    yuv = null;
    if (!at) { shown = null; return; }
    const r = readout(at.x, at.y, inspection.probe(at.x, at.y));
    if (!r) { shown = null; return; }
    shown = { lines: r.lines, block: r.block, x: r.x, y: r.y };
    r.yuv?.then((v) => { if (v && mine === seq) yuv = yuvLine(v); }, () => undefined);
  }

  // The listeners sit on <main>, which the stage fills: the overlay itself never takes the pointer.
  const watchStage: Attachment<HTMLElement> = (el) => {
    const stage = el.closest('main') ?? el.parentElement;
    const win = el.ownerDocument.defaultView;
    if (!stage || !win) return;
    const life = new AbortController();
    const signal = life.signal;
    let frame = 0;
    const soon = (): void => {
      if (frame) return;
      frame = win.requestAnimationFrame(() => { frame = 0; pick(); });
    };
    stage.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      mouse = { x: e.clientX, y: e.clientY };
      soon();
    }, { signal });
    stage.addEventListener('pointerleave', () => { mouse = null; shown = null; yuv = null; seq++; }, { signal });
    // A click on a picture copies its value instead of playing or pausing.
    stage.addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target?.closest('[data-tile]')) return;
      const at = pixelUnder(inspection.picture(), e.clientX, e.clientY);
      if (!at || !inspection.pickAt(at.x, at.y)) return;
      e.preventDefault();
      e.stopPropagation();
    }, { capture: true, signal });
    win.addEventListener('resize', layoutGrid, { signal });
    // An attachment runs in an effect: setting `host` while reading it in layoutGrid would rerun it forever.
    untrack(() => {
      host = stage;
      layoutGrid();
    });
    return () => {
      life.abort();
      if (frame) win.cancelAnimationFrame(frame);
      frame = 0;
      seq++;
      host = null;
    };
  };

  $effect(() => {
    void layoutKey;
    layoutGrid();
  });

  const exactNow = $derived(inspection.exactFrames ? fromSignal(inspection.exactFrames) : null);
  $effect(() => {
    void exactNow?.current;
    untrack(() => { if (mouse) pick(); });
  });

  const scratch: { tile: HTMLCanvasElement | null } = { tile: null };
  const paintLoupe: Attachment<HTMLCanvasElement> = (canvas) => {
    const block = shown?.block;
    if (block) drawLoupe(canvas, block, scratch);
  };
</script>

<div data-pixel-overlay={mode} aria-hidden="true" class="pointer-events-none absolute inset-0 overflow-hidden" {@attach watchStage}>
  {#if grid}
    <div
      data-pixel-grid
      style:left="{grid.left}px"
      style:top="{grid.top}px"
      style:width="{grid.width}px"
      style:height="{grid.height}px"
      style:background-size="{grid.cellWidth}px {grid.cellHeight}px"
      style:background-position="{grid.offsetX}px {grid.offsetY}px"
      class="absolute [background-image:linear-gradient(to_right,var(--vpe-bd-subtle)_1px,transparent_1px),linear-gradient(to_bottom,var(--vpe-bd-subtle)_1px,transparent_1px)]"
    ></div>
  {/if}
  {#if shown && marker}
    <div data-pixel-crosshair style:left="{marker.left}px" style:top="{marker.top}px" class="absolute size-0">
      <span class="absolute -top-px -left-[9px] h-[2px] w-[18px] bg-fg opacity-70 mix-blend-difference"></span>
      <span class="absolute -top-[9px] -left-px h-[18px] w-[2px] bg-fg opacity-70 mix-blend-difference"></span>
    </div>
  {/if}
  {#if shown && place}
    <div
      data-pixel-readout
      bind:offsetWidth={cardWidth}
      bind:offsetHeight={cardHeight}
      style:left="{place.left}px"
      style:top="{place.top}px"
      class="vpe-card absolute box-border flex flex-col gap-1 p-1.5 shadow-low"
    >
      {#if loupe}
        <canvas data-pixel-loupe width={LOUPE_PX * LOUPE_SCALE} height={LOUPE_PX * LOUPE_SCALE}
          class="block size-[120px] rounded-[3px] [image-rendering:pixelated]" {@attach paintLoupe}></canvas>
      {/if}
      <pre class="m-0 font-mono text-[11px] leading-[1.35] whitespace-pre text-fg">{shown.lines.join('\n')}{yuv ? `\n${yuv}` : ''}</pre>
      <span class="font-sans text-[10px] text-dim">Click copies the value</span>
    </div>
  {/if}
</div>
