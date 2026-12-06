<script lang="ts">
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  interface Props {
    session?: ISessionController;
    /** Shows this text instead of the session's toast; null shows none. */
    text?: string | null;
  }

  let { session, text }: Props = $props();

  const chrome = $derived(session ? fromSignal(session.chrome) : null);
  const shown = $derived(text === undefined ? (chrome?.current.toast?.text ?? null) : text);
</script>

<!-- The live region stays mounted so screen readers hear each new text. -->
<div
  role="status"
  aria-live="polite"
  class="pointer-events-none absolute top-3 left-1/2 z-[3] w-max max-w-[min(32em,calc(100%-24px))] -translate-x-1/2"
>
  {#if shown}
    <div data-toast class="vpe-card box-border px-3 py-[6px] font-sans text-[12px] leading-[1.45] shadow-low [overflow-wrap:anywhere]">
      {shown}
    </div>
  {/if}
</div>
