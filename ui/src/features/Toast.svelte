<script lang="ts">
  import { intoMessageStack, useOverlayHost } from '../lib/overlay';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  interface Props {
    session?: ISessionController;
    /** Shows this text instead of the session's toast; null shows none. */
    text?: string | null;
  }

  let { session, text }: Props = $props();

  const host = useOverlayHost();

  const chrome = $derived(session ? fromSignal(session.chrome) : null);
  const shown = $derived(text === undefined ? (chrome?.current.toast?.text ?? null) : text);
</script>

<!-- The live region stays mounted so screen readers hear each new text. -->
<div role="status" aria-live="polite" {@attach intoMessageStack(host)} class="pointer-events-none order-2 max-w-full">
  {#if shown}
    <div data-toast class="vpe-card box-border px-3 py-[6px] font-sans text-[12px] leading-[1.45] shadow-low [overflow-wrap:anywhere]">
      {shown}
    </div>
  {/if}
</div>
