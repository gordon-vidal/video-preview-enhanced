<script lang="ts">
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Link from '@lucide/svelte/icons/link';
  import type { SourceActions } from '../../lib/inspect';
  import { fromSignal } from '../../lib/signal.svelte';

  interface Props {
    source: SourceActions;
  }

  let { source }: Props = $props();

  const canExternal = $derived(fromSignal(source.canExternal));
  const ROW = [
    'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center gap-1.5 rounded-btn border border-transparent bg-transparent px-2',
    'font-sans text-[12px] text-fg hover:bg-row-hover',
  ];
</script>

<section aria-label="Source" data-tools-source class="flex flex-col gap-0.5">
  <div class="px-1.5 py-0.5 text-[11px] font-semibold tracking-wider text-dim uppercase">Source</div>
  <button type="button" onclick={() => source.openUrl()} class={ROW}>
    <Link size={14} aria-hidden="true" /><span>Open video URL…</span>
  </button>
  {#if canExternal.current}
    <button type="button" onclick={() => source.openExternal()} class={ROW}>
      <ExternalLink size={14} aria-hidden="true" /><span>Open in system player</span>
    </button>
  {/if}
</section>
