<script lang="ts">
  import type { Attachment } from 'svelte/attachments';
  import type { InspectionPort } from '../../lib/inspect';

  interface Props {
    inspection: InspectionPort;
  }

  let { inspection }: Props = $props();

  let canvas = $state<HTMLCanvasElement>();
  let legend = $state<HTMLElement>();
  let tip = $state<HTMLElement>();

  // media/xray.js draws into these and hovers the strip; the handle ends its listeners and its index worker.
  const lend: Attachment<HTMLElement> = (strip) => {
    if (!canvas || !legend || !tip) return;
    const handle = inspection.createXray({ canvas, legend, tip, hoverTarget: strip });
    const view = canvas;
    const win = strip.ownerDocument.defaultView;
    const fit = (): void => {
      const dpr = win?.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(strip.clientWidth * dpr));
      const h = Math.max(1, Math.round(strip.clientHeight * dpr));
      if (view.width !== w) view.width = w;
      if (view.height !== h) view.height = h;
    };
    fit();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    ro?.observe(strip);
    return () => {
      ro?.disconnect();
      handle.dispose();
    };
  };
</script>

<div
  data-xray-strip
  role="img"
  aria-label="Codec X-ray: frame sizes and bitrate along the video (click a bar to seek, wheel to zoom, double-click to reset)"
  class="relative box-border h-[28px] w-full shrink-0 cursor-crosshair overflow-visible rounded-btn bg-fill-subtle"
  {@attach lend}
>
  <canvas bind:this={canvas} data-xray-canvas class="pointer-events-none absolute inset-0 block size-full rounded-btn"></canvas>
  <div
    bind:this={legend}
    data-xray-legend
    class="pointer-events-none absolute top-0 left-1 max-w-[calc(100%-8px)] truncate font-sans text-[9.5px] leading-[12px] text-dim [&_b]:font-semibold [&_b.b]:text-(--vpe-chart-green) [&_b.i]:text-(--vpe-chart-red) [&_b.p]:text-(--vpe-chart-blue)"
  ></div>
  <div
    bind:this={tip}
    data-xray-tip
    hidden
    class="vpe-card pointer-events-none absolute bottom-[calc(100%+4px)] z-seek-preview -translate-x-1/2 px-1.5 py-0.5 font-mono text-[11px] whitespace-nowrap text-fg shadow-low"
  ></div>
</div>
