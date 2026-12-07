<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Info from '@lucide/svelte/icons/info';
  import type { MediaInfoControls } from '../../lib/inspect';
  import { fromSignal } from '../../lib/signal.svelte';
  import Button from '../../primitives/Button.svelte';

  interface Props {
    info: MediaInfoControls;
    expanded?: boolean;
  }

  let { info, expanded = $bindable(false) }: Props = $props();

  const uid = $props.id();
  const view = $derived(fromSignal(info.state));
  const facts = $derived(view.current.facts);
  const tabs = $derived(view.current.tabs);
</script>

<section aria-label="Media info" data-media-info class="flex flex-col gap-0.5">
  <button
    type="button"
    aria-expanded={expanded}
    aria-controls="{uid}-body"
    onclick={() => { expanded = !expanded; }}
    class={[
      'vpe-focus-ring flex h-[28px] w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-btn border border-transparent px-2',
      'font-sans text-[12px] text-fg hover:bg-row-hover',
      expanded ? 'bg-hover' : 'bg-transparent',
    ]}
  >
    <span class="flex shrink-0 items-center gap-1.5"><Info size={14} aria-hidden="true" /> Media info</span>
    <span class="flex min-w-0 items-center gap-1 text-[11px] text-dim">
      {#if !expanded}<span class="min-w-0 truncate">{facts.title}</span>{/if}
      <kbd class="font-mono text-[11px]">I</kbd>
      {#if expanded}<ChevronDown size={13} aria-hidden="true" />{:else}<ChevronRight size={13} aria-hidden="true" />{/if}
    </span>
  </button>
  {#if expanded}
    <div id="{uid}-body" data-media-info-body class="ml-2 flex min-w-0 flex-col gap-1.5 border-l border-sep py-1 pl-2">
      {#if tabs}
        <div role="tablist" aria-label="Video" class="flex flex-wrap gap-1">
          {#each tabs as key, i (key)}
            <button
              type="button"
              role="tab"
              aria-selected={i === view.current.sel}
              onclick={() => info.select(i)}
              class={[
                'vpe-focus-ring inline-flex h-[22px] min-w-[26px] cursor-pointer items-center justify-center rounded-btn border px-1.5',
                'font-mono text-[11px]',
                i === view.current.sel ? 'border-bd-active bg-hover font-semibold text-fg' : 'border-bd-subtle bg-transparent text-dim hover:bg-row-hover hover:text-fg',
              ]}
            >{key}</button>
          {/each}
        </div>
      {/if}
      <div class="flex min-w-0 flex-col">
        <span data-media-title class="truncate font-medium text-fg" title={facts.title}>{facts.title}</span>
        {#if facts.sub}<span data-media-sub class="truncate text-[11px] text-dim" title={facts.sub}>{facts.sub}</span>{/if}
      </div>
      <dl class="m-0 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[11px]">
        {#each facts.rows as [key, value], i (i)}
          <dt class="text-dim">{key}</dt>
          <dd data-media-row={key} class="m-0 min-w-0 break-words text-fg">{value}</dd>
        {/each}
      </dl>
      <div class="flex flex-wrap gap-1">
        <Button onclick={() => info.copy()}>Copy</Button>
        {#if view.current.transcoded}
          <Button onclick={() => info.useOriginal()}>Use original</Button>
        {/if}
      </div>
    </div>
  {/if}
</section>
