<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import type { SidebarToolAction } from '../lib/folder';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  interface Props {
    session: ISessionController;
    expanded: boolean;
    /** The A–B export rows (frames, clip, ffmpeg command) the host offers for the range; listed under the marks. */
    abActions: readonly SidebarToolAction[];
    onFeedback?: (label: string, shortcut?: string) => void;
  }

  let { session, expanded: abExpanded = $bindable(), abActions, onFeedback }: Props = $props();

  const transport = $derived(fromSignal(session.transport));
  const ab = $derived(transport.current.ab);
</script>

<button
  type="button"
  aria-expanded={abExpanded}
  onclick={() => { abExpanded = !abExpanded; }}
  class={[
    'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
    abExpanded || ab.a || ab.b ? 'bg-hover' : 'bg-transparent',
  ]}
>
  <span class="flex items-center gap-1.5"><SlidersHorizontal size={14} aria-hidden="true" /> A–B Loop</span>
  <span class="flex items-center gap-1 font-mono text-[11px] text-dim">
    <span>{ab.a && ab.b ? 'Looping' : ab.a ? 'A·' : ab.b ? '·B' : 'A / B'}</span>
    {#if abExpanded}<ChevronDown size={13} aria-hidden="true" />{:else}<ChevronRight size={13} aria-hidden="true" />{/if}
  </span>
</button>
{#if abExpanded}
  <div class="ml-2 flex flex-col gap-0.5 border-l border-sep pl-2">
    <button
      type="button"
      onclick={() => { session.execute({ type: 'setAbMark', end: 'a' }); onFeedback?.('Set A mark', 'A'); }}
      class={[
        'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
        ab.a ? 'bg-hover' : 'bg-transparent',
      ]}
    >
      <span>Set A mark</span>
      <kbd class="font-mono text-[11px] text-dim">A</kbd>
    </button>
    <button
      type="button"
      onclick={() => { session.execute({ type: 'setAbMark', end: 'b' }); onFeedback?.('Set B mark', 'B'); }}
      class={[
        'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
        ab.b ? 'bg-hover' : 'bg-transparent',
      ]}
    >
      <span>Set B mark</span>
      <kbd class="font-mono text-[11px] text-dim">B</kbd>
    </button>
    {#if ab.a || ab.b}
      <button
        type="button"
        onclick={() => { session.execute({ type: 'clearAb' }); onFeedback?.('Cleared A–B range'); }}
        class="vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent bg-transparent px-2 font-sans text-[12px] text-dim hover:bg-row-hover hover:text-fg"
      >
        <span>Clear A–B range</span>
      </button>
    {/if}
    {#each abActions as action (action.id)}
      <button
        type="button"
        data-ab-action={action.id}
        onclick={() => action.run()}
        class="vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent bg-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover"
      >
        <span>{action.label}</span>
      </button>
    {/each}
  </div>
{/if}
