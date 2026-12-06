<script lang="ts">
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import CornerLeftUp from '@lucide/svelte/icons/corner-left-up';
  import Activity from '@lucide/svelte/icons/activity';
  import Crosshair from '@lucide/svelte/icons/crosshair';
  import File from '@lucide/svelte/icons/file';
  import Film from '@lucide/svelte/icons/film';
  import Folder from '@lucide/svelte/icons/folder';
  import Gauge from '@lucide/svelte/icons/gauge';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import List from '@lucide/svelte/icons/list';
  import Play from '@lucide/svelte/icons/play';
  import Repeat from '@lucide/svelte/icons/repeat';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import X from '@lucide/svelte/icons/x';
  import { PointerDrag } from '../lib/drag';
  import { RAIL_WIDTH_MAX, RAIL_WIDTH_MIN, RAIL_WIDTH_STEP, type FolderRailSource } from '../lib/folder';
  import { ICON_SIZE } from '../lib/icons';
  import { keepKeysLocal } from '../lib/keys';
  import type { FolderRailRow, ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import IconButton from '../primitives/IconButton.svelte';

  export interface SidebarToolAction {
    readonly id: string;
    readonly label: string;
    readonly shortcut?: string;
    readonly active?: boolean;
    readonly run: () => void;
  }

  interface Props {
    session: ISessionController;
    /** The folder's rows; without one the rail shows an empty list. */
    folder?: FolderRailSource;
    /** Optional Tools section alongside Folder inside the foldable left sidebar. */
    showTools?: boolean;
    extraTools?: readonly SidebarToolAction[];
    onFeedback?: (label: string, shortcut?: string) => void;
  }

  let { session, folder, showTools = false, extraTools = [], onFeedback }: Props = $props();

  const uid = $props.id();
  const listId = `${uid}-list`;
  const rowDomId = (index: number): string => `${uid}-row-${index}`;

  const chrome = $derived(fromSignal(session.chrome));
  const transport = $derived(fromSignal(session.transport));
  const source = $derived(folder ? fromSignal(folder.view) : null);

  let activeTab = $state<'tools' | 'folder'>('folder');
  const ab = $derived(transport.current.ab);

  const rail = $derived(chrome.current.rail);
  const shown = $derived(session.capabilities.folderRail && rail.available && rail.open);
  const rows = $derived<readonly FolderRailRow[]>(source?.current.rows ?? []);
  const empty = $derived(source ? source.current.empty : 'No folder');
  const crumb = $derived(source?.current.crumb || 'Folder');
  const grid = $derived(rail.layout === 'grid');
  const columns = $derived(Math.min(4, Math.max(1, Math.round(Number.isFinite(rail.columns) ? rail.columns : 2))));
  const width = $derived(Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, rail.width)));

  let localFilter = $state('');
  const filter = $derived(source ? source.current.filter : localFilter);
  let cursorId = $state<string | null>(null);
  const cursor = $derived(rows.findIndex((r) => r.id === cursorId));

  let railEl = $state<HTMLElement>();

  function setFilter(text: string): void {
    if (folder) folder.setFilter(text);
    else localFilter = text;
  }

  function moveCursor(to: number): void {
    if (!rows.length) return;
    cursorId = rows[Math.min(rows.length - 1, Math.max(0, to))]!.id;
  }

  function open(id: string): void {
    cursorId = id;
    folder?.activate(id);
  }

  /** True when the key was the list's. */
  function listKey(event: KeyboardEvent): boolean {
    switch (event.key) {
      case 'ArrowDown': moveCursor(cursor < 0 ? 0 : cursor + 1); return true;
      case 'ArrowUp': moveCursor(cursor < 0 ? rows.length - 1 : cursor - 1); return true;
      case 'Enter': if (cursor >= 0) open(rows[cursor]!.id); return true;
      default: return false;
    }
  }

  /** The focused list also jumps to its ends and opens on Space, as a listbox does. */
  function listOnlyKey(event: KeyboardEvent): boolean {
    switch (event.key) {
      case 'Home': moveCursor(0); return true;
      case 'End': moveCursor(rows.length - 1); return true;
      case ' ': if (cursor >= 0) open(rows[cursor]!.id); return true;
      default: return false;
    }
  }

  // Every key typed in the filter is text, never a player hotkey.
  function onFilterKey(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      if (filter) setFilter('');
      else session.execute({ type: 'toggleRail' });
      return;
    }
    if (listKey(event)) event.preventDefault();
  }

  const keepListKeys = keepKeysLocal(['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ']);
  function onListKey(event: KeyboardEvent): void {
    keepListKeys(event);
    if (listKey(event) || listOnlyKey(event)) event.preventDefault();
  }

  const resize = new PointerDrag((event) => {
    const left = railEl?.getBoundingClientRect().left;
    if (left !== undefined) setWidth(event.clientX - left);
  });
  const keepResizeKeys = keepKeysLocal(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

  function setWidth(px: number): void {
    session.execute({ type: 'setRailWidth', width: Math.round(Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, px))) });
  }

  function onResizeKey(event: KeyboardEvent): void {
    keepResizeKeys(event);
    const next = event.key === 'ArrowLeft' ? width - RAIL_WIDTH_STEP
      : event.key === 'ArrowRight' ? width + RAIL_WIDTH_STEP
      : event.key === 'Home' ? RAIL_WIDTH_MIN
      : event.key === 'End' ? RAIL_WIDTH_MAX
      : null;
    if (next === null) return;
    event.preventDefault();
    setWidth(next);
  }

  const stop = (event: Event): void => event.stopPropagation();

  let listEl = $state<HTMLElement>();
  $effect(() => {
    if (cursor < 0 || !listEl) return;
    listEl.querySelector<HTMLElement>(`[id="${rowDomId(cursor)}"]`)?.scrollIntoView({ block: 'nearest' });
  });
</script>

{#if shown}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <aside
    bind:this={railEl}
    aria-label="Folder"
    data-folder-rail={rail.layout}
    style:width="{width}px"
    onwheel={stop}
    class="relative box-border flex h-full shrink-0 flex-col gap-1 border-r border-divider bg-surface-float p-1 font-sans text-[12px] text-fg"
  >
    <header class="flex h-[30px] min-w-0 shrink-0 items-center justify-between gap-1 border-b border-sep pb-1">
      {#if showTools}
        <div role="tablist" aria-label="Sidebar sections" class="flex min-w-0 items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tools'}
            onclick={() => { activeTab = 'tools'; }}
            class={[
              'vpe-focus-ring inline-flex h-[24px] shrink-0 cursor-pointer items-center gap-1 rounded-btn border-0 px-2 font-sans text-[11px] whitespace-nowrap',
              activeTab === 'tools' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
            ]}
          >
            <SlidersHorizontal size={12} aria-hidden="true" />
            <span>Tools</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'folder'}
            onclick={() => { activeTab = 'folder'; }}
            class={[
              'vpe-focus-ring inline-flex h-[24px] shrink-0 cursor-pointer items-center gap-1 rounded-btn border-0 px-2 font-sans text-[11px] whitespace-nowrap',
              activeTab === 'folder' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
            ]}
          >
            <Folder size={12} aria-hidden="true" />
            <span>Folder</span>
          </button>
        </div>
      {:else}
        <span class="min-w-0 flex-1 truncate px-1" title={crumb}>{crumb}</span>
      {/if}
      <div class="flex shrink-0 items-center gap-0.5">
        {#if !showTools}
          <IconButton label={grid ? 'Show as list' : 'Show as grid'} class="h-[24px] min-w-[24px] px-0"
            onclick={() => session.execute({ type: 'setRailLayout', layout: grid ? 'list' : 'grid' })}>
            {#if grid}<List size={14} />{:else}<LayoutGrid size={14} />{/if}
          </IconButton>
        {/if}
        <IconButton label="Close folder" class="h-[24px] min-w-[24px] px-0" onclick={() => session.execute({ type: 'toggleRail' })}>
          <X size={14} />
        </IconButton>
      </div>
    </header>
    {#if showTools && activeTab === 'tools'}
      <div role="tabpanel" aria-label="Tools" class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-1">
        <section class="flex flex-col gap-1">
          <div class="px-1 text-[10px] font-semibold tracking-wider text-dim uppercase">A–B Range</div>
          <div class="flex items-center gap-1">
            <button
              type="button"
              onclick={() => { session.execute({ type: 'setAbMark', end: 'a' }); onFeedback?.('Set A mark', 'A'); }}
              class={[
                'vpe-focus-ring flex h-[26px] flex-1 cursor-pointer items-center justify-between rounded-btn border px-2 font-sans text-[11px] text-fg hover:bg-hover',
                ab.a ? 'border-focus bg-hover' : 'border-bd-subtle bg-fill-subtle',
              ]}
            >
              <span>Set A</span>
              <kbd class="font-mono text-[10px] text-dim">A</kbd>
            </button>
            <button
              type="button"
              onclick={() => { session.execute({ type: 'setAbMark', end: 'b' }); onFeedback?.('Set B mark', 'B'); }}
              class={[
                'vpe-focus-ring flex h-[26px] flex-1 cursor-pointer items-center justify-between rounded-btn border px-2 font-sans text-[11px] text-fg hover:bg-hover',
                ab.b ? 'border-focus bg-hover' : 'border-bd-subtle bg-fill-subtle',
              ]}
            >
              <span>Set B</span>
              <kbd class="font-mono text-[10px] text-dim">B</kbd>
            </button>
          </div>
          {#if ab.a || ab.b}
            <button
              type="button"
              onclick={() => { session.execute({ type: 'clearAb' }); onFeedback?.('Cleared A–B range'); }}
              class="vpe-focus-ring flex h-[24px] w-full cursor-pointer items-center justify-center rounded-btn border border-bd-subtle bg-transparent font-sans text-[11px] text-dim hover:bg-hover hover:text-fg"
            >
              Clear A–B range
            </button>
          {/if}
        </section>

        <section class="flex flex-col gap-1">
          <div class="px-1 text-[10px] font-semibold tracking-wider text-dim uppercase">Inspect &amp; Compare</div>
          <button
            type="button"
            onclick={() => { session.execute({ type: 'toggleCapture' }); onFeedback?.(chrome.current.capture ? 'Stopped adding' : 'Compare mode', 'Shift+D'); }}
            class={[
              'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[11px] text-fg hover:bg-row-hover',
              chrome.current.capture ? 'border-focus bg-hover' : 'bg-transparent',
            ]}
          >
            <span class="flex items-center gap-1.5"><Columns2 size={13} aria-hidden="true" /> Compare videos</span>
            <kbd class="font-mono text-[10px] text-dim">Shift+D</kbd>
          </button>
          <button
            type="button"
            onclick={() => {
              const next = transport.current.onEnd === 'loop' ? 'off' : 'loop';
              session.execute({ type: 'setOnEnd', mode: next });
              onFeedback?.(next === 'loop' ? 'Loop on' : 'Loop off', 'L');
            }}
            class={[
              'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[11px] text-fg hover:bg-row-hover',
              transport.current.onEnd === 'loop' ? 'bg-hover' : 'bg-transparent',
            ]}
          >
            <span class="flex items-center gap-1.5"><Repeat size={13} aria-hidden="true" /> Loop playback</span>
            <kbd class="font-mono text-[10px] text-dim">L</kbd>
          </button>
          {#each extraTools as tool (tool.id)}
            <button
              type="button"
              onclick={tool.run}
              class={[
                'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[11px] text-fg hover:bg-row-hover',
                tool.active ? 'border-bd-active bg-hover' : 'bg-transparent',
              ]}
            >
              <span class="flex items-center gap-1.5">
                {#if tool.id.includes('scope')}<Activity size={13} aria-hidden="true" />
                {:else if tool.id.includes('pixel')}<Crosshair size={13} aria-hidden="true" />
                {:else}<Gauge size={13} aria-hidden="true" />{/if}
                {tool.label}
              </span>
              {#if tool.shortcut}<kbd class="font-mono text-[10px] text-dim">{tool.shortcut}</kbd>{/if}
            </button>
          {/each}
        </section>
      </div>
    {:else}
    <div class="flex shrink-0 items-center gap-1">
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
        oninput={(event) => setFilter(event.currentTarget.value)}
        onkeydown={onFilterKey}
        class={[
          'vpe-focus-ring box-border h-[26px] min-w-0 flex-1 rounded-btn border border-(--vpe-input-border) bg-(--vpe-input-bg)',
          'px-2 font-sans text-[12px] text-(--vpe-input-fg) outline-none',
        ]}
      />
      {#if showTools}
        <IconButton label={grid ? 'Show as list' : 'Show as grid'} class="h-[26px] min-w-[26px] px-0"
          onclick={() => session.execute({ type: 'setRailLayout', layout: grid ? 'list' : 'grid' })}>
          {#if grid}<List size={14} />{:else}<LayoutGrid size={14} />{/if}
        </IconButton>
      {/if}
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
        <!-- The listbox owns the keys (aria-activedescendant); a row only takes the click. -->
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          id={rowDomId(i)}
          role="option"
          tabindex="-1"
          aria-selected={row.active}
          data-row={row.id}
          data-cursor={i === cursor ? '' : undefined}
          onclick={() => open(row.id)}
          class={[
            'flex min-w-0 cursor-pointer items-center gap-2 rounded-btn px-2 hover:bg-row-hover data-[cursor]:bg-hover',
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
          {#if row.col !== null && !grid}<span class="shrink-0 font-mono text-[11px] text-dim tabular-nums">{row.col}</span>{/if}
        </div>
      {/each}
    </div>
    {/if}
    {#if showTools}
      <button
        type="button"
        aria-label="Collapse sidebar"
        title="Collapse sidebar"
        onclick={() => session.execute({ type: 'toggleRail' })}
        class="vpe-card vpe-focus-ring absolute top-1/2 -right-[20px] z-[8] flex h-[84px] w-[20px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-l-none rounded-r-card border-l-0 p-0 text-dim opacity-65 shadow-low transition-opacity duration-150 hover:border-bd-active hover:text-fg hover:opacity-100"
      >
        <ChevronLeft size={14} aria-hidden="true" />
      </button>
    {/if}
    <!-- A focusable separator is a widget (WAI-ARIA window splitter); Svelte's a11y table does not know that. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      role="separator"
      tabindex="0"
      aria-label="Folder width"
      aria-orientation="vertical"
      aria-valuemin={RAIL_WIDTH_MIN}
      aria-valuemax={RAIL_WIDTH_MAX}
      aria-valuenow={width}
      data-rail-resize
      {@attach resize.attach}
      onkeydown={onResizeKey}
      class="vpe-focus-ring absolute top-0 -right-[3px] bottom-0 z-[1] w-[6px] cursor-ew-resize touch-none outline-none"
    ></div>
  </aside>
{/if}
