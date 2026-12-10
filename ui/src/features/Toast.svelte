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
  const parts = $derived.by(() => {
    if (!shown) return null;
    const match = /^(.*?)\s+\[([^\]]+)\]$/.exec(shown);
    return match ? { label: match[1]!, key: match[2]! } : { label: shown, key: null };
  });
</script>

<!-- The live region stays mounted so screen readers hear each new text. -->
<div role="status" aria-live="polite" data-testid="toast-live" {@attach intoMessageStack(host)} class="pointer-events-none order-2 max-w-full">
  {#if parts}
    <div data-toast class="vpe-card box-border inline-flex items-center gap-1.5 px-2.5 py-[5px] font-sans text-[12px] leading-[1.45] shadow-low [overflow-wrap:anywhere]">
      <span>{parts.label}</span>
      {#if parts.key}
        <kbd class="rounded-[3px] border border-bd-subtle bg-fill-subtle px-1 py-px font-mono text-[10px] text-dim">{parts.key}</kbd>
      {/if}
    </div>
  {/if}
</div>
