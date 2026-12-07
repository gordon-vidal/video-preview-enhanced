<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import type { ClipSurfacePort } from '../../lib/clock';
  import { SCOPE_TITLES, SCOPES_SIZE, type InspectionPort, type ScopeMode, type ScopesHandle } from '../../lib/inspect';
  import IconButton from '../../primitives/IconButton.svelte';

  interface Props {
    inspection: InspectionPort;
    surfaces: ClipSurfacePort;
    /** The clock tile: the scopes read its picture. */
    clockId: string | null;
    mode: ScopeMode;
  }

  let { inspection, surfaces, clockId, mode }: Props = $props();

  let view = $state<HTMLCanvasElement>();

  // One scopes instance per decoder canvas: a new clock tile, or a decoder that swapped its canvas, starts another.
  $effect(() => {
    const target = view;
    const id = clockId;
    if (!target || id === null) return;
    const win = target.ownerDocument.defaultView;
    if (!win) return;
    let handle: ScopesHandle | null = null;
    let source: HTMLCanvasElement | null = null;
    let frame = 0;
    const loop = (now: number): void => {
      frame = win.requestAnimationFrame(loop);
      const next = surfaces.canvasOf(id);
      if (next !== source) {
        handle?.dispose();
        source = next;
        handle = next ? inspection.createScopes(target, next) : null;
      }
      handle?.tick(now);
    };
    frame = win.requestAnimationFrame(loop);
    return () => {
      win.cancelAnimationFrame(frame);
      handle?.dispose();
      handle = null;
    };
  });
</script>

<div
  role="region"
  aria-label="Scopes"
  data-scopes-card={mode}
  class="vpe-card pointer-events-auto absolute top-2 left-2 box-border flex w-[min(340px,calc(100%-16px))] flex-col gap-1 p-1.5 shadow-low"
>
  <div class="flex h-[22px] items-center justify-between gap-2 pl-1">
    <span data-scopes-title class="truncate font-sans text-[11px] font-medium text-fg">{SCOPE_TITLES[mode]}</span>
    <IconButton size="xs" label="Close scopes" onclick={() => inspection.setScopes(null)}>
      <X size={12} />
    </IconButton>
  </div>
  <canvas bind:this={view} data-scopes-view width={SCOPES_SIZE.width} height={SCOPES_SIZE.height}
    class="block aspect-[16/9] h-auto w-full rounded-[4px] bg-bg"></canvas>
</div>
