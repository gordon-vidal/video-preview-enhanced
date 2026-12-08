<script lang="ts">
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  interface Props {
    session: ISessionController;
    /** How long the icon stays on the stage; the CSS animation below is sized to it. */
    ms?: number;
  }

  let { session, ms = 650 }: Props = $props();

  const transport = $derived(fromSignal(session.transport));
  const clockId = $derived(fromSignal(session.layout).current.clockId);

  let shown = $state<{ playing: boolean; seq: number } | null>(null);
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let baseline: { clockId: string | null; playing: boolean } | null = null;

  function clear(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  // The first value, and the first one after another clip is adopted (autoplay on open), only set the baseline.
  $effect(() => {
    const playing = transport.current.playing;
    const id = clockId;
    if (!baseline || baseline.clockId !== id) {
      baseline = { clockId: id, playing };
      clear();
      shown = null;
      return;
    }
    if (baseline.playing === playing) return;
    baseline = { clockId: id, playing };
    seq += 1;
    shown = { playing, seq };
    clear();
    timer = setTimeout(() => { timer = null; shown = null; }, ms);
  });

  $effect(() => clear);
</script>

{#if shown}
  {#key shown.seq}
    <div aria-hidden="true" data-playback-osd={shown.playing ? 'play' : 'pause'} class="pointer-events-none absolute inset-0 z-lifecycle flex items-center justify-center">
      <span class="vpe-osd flex size-16 items-center justify-center rounded-full bg-surface-float text-panel-fg shadow-low" style:animation-duration="{ms}ms">
        {#if shown.playing}<Play size={28} fill="currentColor" />{:else}<Pause size={28} fill="currentColor" />{/if}
      </span>
    </div>
  {/key}
{/if}

<style>
  .vpe-osd {
    animation: vpe-osd-pop ease-out forwards;
    backdrop-filter: var(--vpe-card-blur);
  }
  @keyframes vpe-osd-pop {
    0% { opacity: 0; transform: scale(0.8); }
    15% { opacity: 1; transform: scale(1); }
    60% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(1.15); }
  }
  @media (prefers-reduced-motion: reduce) {
    .vpe-osd { animation-name: vpe-osd-fade; }
    @keyframes vpe-osd-fade {
      0% { opacity: 0; }
      15%, 60% { opacity: 1; }
      100% { opacity: 0; }
    }
  }
</style>
