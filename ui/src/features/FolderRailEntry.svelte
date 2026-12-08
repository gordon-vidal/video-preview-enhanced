<script lang="ts">
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import CornerLeftUp from '@lucide/svelte/icons/corner-left-up';
  import File from '@lucide/svelte/icons/file';
  import Film from '@lucide/svelte/icons/film';
  import Folder from '@lucide/svelte/icons/folder';
  import Play from '@lucide/svelte/icons/play';
  import Plus from '@lucide/svelte/icons/plus';
  import { ICON_SIZE } from '../lib/icons';
  import type { FolderRailRow } from '../lib/session';

  interface Props {
    row: FolderRailRow;
    domId: string;
    isCursor: boolean;
    grid: boolean;
    inCompare: boolean;
    canAdd: boolean;
    onOpen: () => void;
    onHoverEnter: (event: PointerEvent) => void;
    onHoverLeave: () => void;
    onAdd: () => void;
  }

  let { row, domId, isCursor, grid, inCompare, canAdd, onOpen, onHoverEnter, onHoverLeave, onAdd }: Props = $props();
</script>

<!-- The listbox owns the keys (aria-activedescendant); a row only takes the click. -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
  id={domId}
  role="option"
  tabindex="-1"
  aria-selected={row.active}
  data-row={row.id}
  data-cursor={isCursor ? '' : undefined}
  onclick={() => onOpen()}
  onpointerenter={(event) => onHoverEnter(event)}
  onpointerleave={() => onHoverLeave()}
  class={[
    'group relative flex min-w-0 cursor-pointer items-center gap-2 rounded-btn px-2 hover:bg-row-hover data-[cursor]:bg-hover',
    grid ? 'flex-col justify-center text-center' : 'h-6',
    row.kind === 'file' && 'text-dim',
    row.active && 'font-semibold',
  ]}
>
  <span aria-hidden="true" class="flex shrink-0 [&_svg]:size-[13px]">
    {#if row.kind === 'up'}<CornerLeftUp size={ICON_SIZE} />
    {:else if row.kind === 'dir'}<Folder size={ICON_SIZE} />
    {:else if row.kind === 'video'}{#if row.active}<Play size={ICON_SIZE} />{:else}<Film size={ICON_SIZE} />{/if}
    {:else}<File size={ICON_SIZE} />{/if}
  </span>
  <span class="min-w-0 flex-1 truncate" title={row.kind === 'up' ? 'Parent folder' : row.name}>{row.name}</span>
  {#if inCompare}
    <span data-in-compare title="In Compare" class="flex shrink-0 text-dim [&_svg]:size-[12px]">
      <Columns2 size={ICON_SIZE} aria-hidden="true" /><span class="sr-only">In Compare</span>
    </span>
  {/if}
  {#if row.col !== null && !grid}<span class="shrink-0 font-mono text-[11px] text-dim tabular-nums">{row.col}</span>{/if}
  {#if canAdd}
    <button
      type="button"
      tabindex="-1"
      data-add-compare
      aria-label={row.compareLabel || `Add ${row.name} to Compare`}
      title={row.compareTitle || 'Add to Compare'}
      onclick={(event) => { event.stopPropagation(); onAdd(); }}
      class={[
        'vpe-focus-ring inline-flex size-[20px] shrink-0 cursor-pointer items-center justify-center rounded-btn border-0 bg-transparent p-0 text-dim',
        'opacity-0 group-hover:opacity-100 group-data-[cursor]:opacity-100 hover:bg-hover hover:text-fg focus-visible:opacity-100',
        grid && 'absolute top-0.5 right-0.5',
      ]}
    >
      <Plus size={12} aria-hidden="true" />
    </button>
  {/if}
</div>
