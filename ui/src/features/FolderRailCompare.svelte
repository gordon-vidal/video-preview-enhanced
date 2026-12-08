<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import PanelTop from '@lucide/svelte/icons/panel-top';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';

  interface Props {
    session: ISessionController;
    expanded: boolean;
    onFeedback?: (label: string, shortcut?: string) => void;
  }

  let { session, expanded: compareExpanded = $bindable(), onFeedback }: Props = $props();

  const chrome = $derived(fromSignal(session.chrome));
  const layoutView = $derived(fromSignal(session.layout));
  const comparing = $derived(layoutView.current.mode === 'compare' && layoutView.current.tiles.length > 1);
  const compareSummary = $derived(
    `${layoutView.current.tiles.length} · ${layoutView.current.layout === 'split' ? 'Split' : layoutView.current.layout === 'spotlight' ? 'Spotlight' : 'Grid'}`,
  );
  const comparePair = $derived(layoutView.current.tiles.length === 2);
  const offsetUnitOptions = [
    { value: 'frames' as const, label: 'Frames' },
    { value: 'ms' as const, label: 'ms' },
  ];
  /** The clock tile's unit stands for all: the toggle sets every tile at once, as the offsets are read against one another. */
  const offsetUnit = $derived(
    (layoutView.current.tiles.find((t) => t.isClock) ?? layoutView.current.tiles[0])?.offset.unit ?? 'frames',
  );

  function setOffsetUnit(unit: 'frames' | 'ms'): void {
    for (const tile of layoutView.current.tiles) {
      if (tile.offset.unit !== unit) session.execute({ type: 'setOffsetUnit', clipId: tile.clipId, unit });
    }
  }
</script>

{#if comparing}
  <button
    type="button"
    aria-expanded={compareExpanded}
    onclick={() => { compareExpanded = !compareExpanded; }}
    class={[
      'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
      compareExpanded ? 'bg-hover' : 'bg-transparent',
    ]}
  >
    <span class="flex items-center gap-1.5">
      <Columns2 size={14} aria-hidden="true" />
      <span>Compare</span>
      {#if chrome.current.capture}
        <span data-adding-dot aria-hidden="true" class="inline-block size-1.5 rounded-full bg-focus"></span>
      {/if}
    </span>
    <span class="flex items-center gap-1 text-[11px] text-dim">
      <span class="rounded-btn bg-fill-subtle px-1.5 py-0.5 font-mono text-[11px] text-fg">{compareSummary}</span>
      {#if compareExpanded}<ChevronDown size={13} aria-hidden="true" />{:else}<ChevronRight size={13} aria-hidden="true" />{/if}
    </span>
  </button>
  {#if compareExpanded}
    <div data-compare-card class="mt-0.5 flex flex-col gap-1 rounded-btn border border-bd-subtle bg-fill-subtle/60 p-1.5">
      <span class="px-1 font-sans text-[10px] font-medium tracking-wide text-dim uppercase">Actions</span>
      {#if layoutView.current.canAdd && layoutView.current.tiles.length < layoutView.current.maxVideos}
        <button
          type="button"
          data-add-videos
          aria-pressed={chrome.current.capture}
          onclick={() => {
            const turningOn = !chrome.current.capture;
            session.execute({ type: 'toggleCapture' });
            onFeedback?.(turningOn ? 'Add mode on — click videos in Explorer or Folder to add' : 'Stopped adding videos', turningOn ? 'Esc' : undefined);
          }}
          class={[
            'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border px-2 font-sans text-[12px] font-medium text-fg hover:border-focus hover:bg-hover',
            chrome.current.capture ? 'border-focus bg-hover' : 'border-bd-subtle bg-fill-subtle',
          ]}
        >
          <span class="flex items-center gap-1.5">
            {#if chrome.current.capture}
              <span data-adding-dot aria-hidden="true" class="inline-block size-1.5 rounded-full bg-focus"></span>
            {/if}
            <span>{chrome.current.capture ? 'Adding videos…' : 'Add videos'}</span>
          </span>
          <kbd class="font-mono text-[11px] font-normal text-dim">{chrome.current.capture ? 'Esc' : 'Shift+D'}</kbd>
        </button>
      {/if}
      {#if comparePair}
        <button
          type="button"
          onclick={() => session.execute({ type: 'swapSides' })}
          class="vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent bg-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover"
        >
          <span>Swap sides</span>
          <kbd class="font-mono text-[11px] text-dim">X</kbd>
        </button>
      {/if}
      <button
        type="button"
        onclick={() => session.execute({ type: 'leaveCompare' })}
        class="vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-center rounded-btn border border-bd-subtle bg-fill-subtle px-2 font-sans text-[12px] font-medium text-fg hover:border-focus hover:bg-hover"
      >
        <span>Exit compare</span>
      </button>
      <div class="h-px bg-sep" role="separator"></div>
      <span class="px-1 font-sans text-[10px] font-medium tracking-wide text-dim uppercase">Layout</span>
      <div role="radiogroup" aria-label="Compare layout" class="grid grid-cols-3 gap-1 py-0.5">
        {#each [
          { value: 'split' as const, label: 'Split', disabled: !comparePair },
          { value: 'grid' as const, label: 'Grid', disabled: false },
          { value: 'spotlight' as const, label: 'Spotlight', disabled: false },
        ] as opt (opt.value)}
          {@const active = layoutView.current.layout === opt.value}
          <button
            type="button"
            role="radio"
            aria-checked={active}
            disabled={opt.disabled}
            onclick={() => session.execute({ type: 'setLayout', layout: opt.value })}
            class={[
              'vpe-focus-ring flex cursor-pointer flex-col items-center justify-center gap-0.5 rounded-btn border py-1.5 font-sans text-[11px] transition-colors disabled:cursor-default disabled:opacity-35',
              active
                ? 'border-focus bg-hover font-medium text-fg'
                : 'border-transparent bg-transparent text-dim hover:bg-row-hover hover:text-fg',
            ]}
          >
            {#if opt.value === 'split'}<Columns2 size={15} aria-hidden="true" />
            {:else if opt.value === 'grid'}<LayoutGrid size={15} aria-hidden="true" />
            {:else}<PanelTop size={15} aria-hidden="true" />{/if}
            <span>{opt.label}</span>
          </button>
        {/each}
      </div>
      <div class="h-px bg-sep" role="separator"></div>
      <span class="px-1 font-sans text-[10px] font-medium tracking-wide text-dim uppercase">Sync / offset</span>
      <button
        type="button"
        role="switch"
        aria-checked={layoutView.current.syncMode}
        onclick={() => session.execute({ type: 'toggleSyncMode' })}
        class={[
          'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
          layoutView.current.syncMode ? 'bg-hover' : 'bg-transparent',
        ]}
      >
        <span>Edit sync offsets</span>
        <span aria-hidden="true" class="font-mono text-[11px] text-dim">{layoutView.current.syncMode ? 'On' : 'Off'}</span>
      </button>
      <div class="flex h-[26px] items-center justify-between gap-2 px-2 font-sans text-[12px] text-fg">
        <span>Offset unit</span>
        <SegmentedControl label="Offset unit" value={offsetUnit} options={offsetUnitOptions} onChange={setOffsetUnit} />
      </div>
    </div>
  {/if}
{:else}
  <button
    type="button"
    aria-pressed={chrome.current.capture}
    onclick={() => {
      const turningOn = !chrome.current.capture;
      session.execute({ type: 'toggleCapture' });
      onFeedback?.(turningOn ? 'Add mode on — click videos in Explorer or Folder to add' : 'Stopped adding videos', turningOn ? 'Esc' : 'Shift+D');
    }}
    class={[
      'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
      chrome.current.capture ? 'bg-hover' : 'bg-transparent',
    ]}
  >
    <span class="flex items-center gap-1.5">
      <Columns2 size={14} aria-hidden="true" />
      <span>{chrome.current.capture ? 'Adding to Compare…' : 'Start Compare'}</span>
      {#if chrome.current.capture}
        <span data-adding-dot aria-hidden="true" class="inline-block size-1.5 rounded-full bg-focus"></span>
      {/if}
    </span>
    <kbd class="font-mono text-[11px] text-dim">{chrome.current.capture ? 'Esc' : 'Shift+D'}</kbd>
  </button>
{/if}
