<script lang="ts">
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import type { SidebarTab } from '../lib/folder';
  import { ICON_SIZE } from '../lib/icons';
  import type { FolderRailRow } from '../lib/session';
  import IconButton from '../primitives/IconButton.svelte';
  import FolderRailEntry from './FolderRailEntry.svelte';

  interface Props {
    showTools: boolean;
    activeTab: SidebarTab;
    rows: readonly FolderRailRow[];
    cursor: number;
    empty: string | null;
    filter: string;
    playableOnly: boolean;
    grid: boolean;
    columns: number;
    videoPosition: number;
    videoCount: number;
    canNeighbour: boolean;
    onNeighbour?: (direction: 1 | -1) => void;
    onFilter: (text: string) => void;
    onFilterKey: (event: KeyboardEvent) => void;
    onListKey: (event: KeyboardEvent) => void;
    onPlayable: (on: boolean) => void;
    onOpen: (id: string) => void;
    onAdd: (row: FolderRailRow) => void;
    onHoverEnter: (id: string, event: PointerEvent) => void;
    onHoverLeave: () => void;
    inCompare: (row: FolderRailRow) => boolean;
    canAddToCompare: (row: FolderRailRow) => boolean;
    /** The listbox, for the parent's visible-rows report. */
    listEl?: HTMLElement;
  }

  let {
    showTools, activeTab, rows, cursor, empty, filter, playableOnly, grid, columns, videoPosition, videoCount, canNeighbour,
    onNeighbour, onFilter, onFilterKey, onListKey, onPlayable, onOpen, onAdd, onHoverEnter, onHoverLeave, inCompare,
    canAddToCompare, listEl = $bindable(),
  }: Props = $props();

  const uid = $props.id();
  const listId = `${uid}-list`;
  const rowDomId = (index: number): string => `${uid}-row-${index}`;

  $effect(() => {
    if (cursor < 0 || !listEl) return;
    listEl.querySelector<HTMLElement>(`[id="${rowDomId(cursor)}"]`)?.scrollIntoView({ block: 'nearest' });
  });
</script>

<div
  role={showTools ? 'tabpanel' : undefined}
  aria-label={showTools ? 'Folder' : undefined}
  hidden={showTools && activeTab !== 'folder'}
  class={['min-h-0 flex-1 flex-col gap-1', showTools && activeTab !== 'folder' ? 'hidden' : 'flex']}
>
  <div class="flex shrink-0 flex-col gap-1">
    <div class="flex min-w-0 items-center gap-0.5">
      <input
        type="search"
        role="combobox"
        aria-label="Filter files"
        aria-controls={listId}
        aria-expanded="true"
        aria-autocomplete="list"
        aria-activedescendant={cursor >= 0 ? rowDomId(cursor) : undefined}
        placeholder="Filter"
        spellcheck="false"
        autocomplete="off"
        value={filter}
        oninput={(event) => onFilter(event.currentTarget.value)}
        onkeydown={onFilterKey}
        class={[
          'vpe-focus-ring box-border h-[26px] min-w-0 flex-1 rounded-btn border border-(--vpe-input-border) bg-(--vpe-input-bg)',
          'px-2 font-sans text-[12px] text-(--vpe-input-fg) outline-none',
        ]}
      />
    </div>
    <label class="flex cursor-pointer items-center gap-1.5 px-1 py-0.5 text-[12px] text-dim select-none hover:text-fg">
      <input
        type="checkbox"
        checked={playableOnly}
        onchange={(e) => onPlayable(e.currentTarget.checked)}
        class="vpe-focus-ring m-0 size-3.5 cursor-pointer accent-(--vpe-focus)"
      />
      <span>Playable videos only</span>
    </label>
  </div>
  <div
    bind:this={listEl}
    id={listId}
    role="listbox"
    tabindex="0"
    aria-label="Files"
    aria-activedescendant={cursor >= 0 ? rowDomId(cursor) : undefined}
    style:--vpe-rail-cols={columns}
    onkeydown={onListKey}
    class={[
      'vpe-focus-ring min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-btn outline-none',
      grid ? 'grid auto-rows-[56px] grid-cols-[repeat(var(--vpe-rail-cols),minmax(0,1fr))] content-start gap-1' : 'flex flex-col gap-px',
    ]}
  >
    {#if empty !== null && !rows.length}
      <div class="px-2 py-1 text-dim">{empty}</div>
    {/if}
    {#each rows as row, i (row.id)}
      <FolderRailEntry
        {row}
        domId={rowDomId(i)}
        isCursor={i === cursor}
        {grid}
        inCompare={inCompare(row)}
        canAdd={canAddToCompare(row)}
        onOpen={() => onOpen(row.id)}
        onHoverEnter={(event) => onHoverEnter(row.id, event)}
        {onHoverLeave}
        onAdd={() => onAdd(row)}
      />
    {/each}
  </div>
  {#if onNeighbour}
    <div data-folder-nav class="flex shrink-0 items-center gap-1 border-t border-divider pt-1">
      <IconButton size="md" label="Previous video in folder" disabled={!canNeighbour} onclick={() => onNeighbour(-1)}>
        <ChevronLeft size={ICON_SIZE} />
      </IconButton>
      <span
        data-folder-position
        role="status"
        aria-label={videoPosition > 0 ? `Video ${videoPosition} of ${videoCount} in this folder` : `${videoCount} videos in this folder`}
        class="min-w-0 flex-1 truncate text-center font-mono text-[12px] text-dim tabular-nums"
      >{videoPosition > 0 ? videoPosition : '–'} / {videoCount}</span>
      <IconButton size="md" label="Next video in folder" disabled={!canNeighbour} onclick={() => onNeighbour(1)}>
        <ChevronRight size={ICON_SIZE} />
      </IconButton>
    </div>
  {/if}
</div>
