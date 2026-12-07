<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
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
  import PanelTop from '@lucide/svelte/icons/panel-top';
  import Plus from '@lucide/svelte/icons/plus';
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
  import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
  import Play from '@lucide/svelte/icons/play';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import X from '@lucide/svelte/icons/x';
  import { PointerDrag } from '../lib/drag';
  import {
    RAIL_MIN_STAGE_WIDTH, RAIL_PAGE_ROWS, RAIL_WIDTH_MAX, RAIL_WIDTH_MIN, RAIL_WIDTH_STEP, type FolderRailSource,
  } from '../lib/folder';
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
    /** Programmatically focuses a tab / tool section (used by Active Tool Chips on the bar). */
    openSection?: { tab: 'tools' | 'folder'; tool?: 'compare' | 'ab'; seq: number } | null;
  }

  let { session, folder, showTools = false, extraTools = [], onFeedback, openSection = null }: Props = $props();

  const uid = $props.id();
  const listId = `${uid}-list`;
  const rowDomId = (index: number): string => `${uid}-row-${index}`;

  const chrome = $derived(fromSignal(session.chrome));
  const transport = $derived(fromSignal(session.transport));
  const layoutView = $derived(fromSignal(session.layout));
  const comparing = $derived(layoutView.current.mode === 'compare' && layoutView.current.tiles.length > 1);
  const source = $derived(folder ? fromSignal(folder.view) : null);

  let activeTab = $state<'tools' | 'folder'>('folder');
  let compareExpanded = $state(false);
  let abExpanded = $state(false);
  $effect(() => {
    if (!openSection) return;
    void openSection.seq;
    activeTab = openSection.tab;
    if (openSection.tool) {
      compareExpanded = openSection.tool === 'compare';
      abExpanded = openSection.tool === 'ab';
    }
  });
  const ab = $derived(transport.current.ab);
  const compareSummary = $derived(
    `${layoutView.current.tiles.length} · ${layoutView.current.layout === 'split' ? 'Split' : layoutView.current.layout === 'spotlight' ? 'Spotlight' : 'Grid'}`,
  );
  const comparePair = $derived(layoutView.current.tiles.length === 2);

  const rail = $derived(chrome.current.rail);
  const shown = $derived(session.capabilities.folderRail && rail.available && rail.open);
  let playableOnly = $state(false);
  const allRows = $derived<readonly FolderRailRow[]>(source?.current.rows ?? []);
  const rows = $derived<readonly FolderRailRow[]>(playableOnly ? allRows.filter((r) => r.kind !== 'file') : allRows);
  const inCompare = (row: FolderRailRow): boolean =>
    row.inCompare || (folder?.inCompare instanceof Set && folder.inCompare.has(row.id));
  const canAddToCompare = (row: FolderRailRow): boolean =>
    !row.active && !inCompare(row) && (row.canCompare === true || row.kind === 'video');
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

  function addToCompare(row: FolderRailRow): void {
    cursorId = row.id;
    if (folder?.compareRow) {
      folder.compareRow(row.id);
      onFeedback?.(`Added ${row.name} to Compare`);
    } else if (folder?.compare) {
      folder.compare(row.id);
      onFeedback?.(`Added ${row.name} to Compare`);
    } else {
      session.execute({ type: 'pickVideo' });
    }
  }

  function browseUp(): void {
    const up = rows.find((r) => r.kind === 'up');
    if (up) open(up.id);
  }

  /** True when the key was the list's. */
  function listKey(event: KeyboardEvent): boolean {
    switch (event.key) {
      case 'ArrowDown': moveCursor(cursor < 0 ? 0 : cursor + 1); return true;
      case 'ArrowUp': moveCursor(cursor < 0 ? rows.length - 1 : cursor - 1); return true;
      case 'Enter': if (cursor >= 0) open(rows[cursor]!.id); return true;
      case 'PageDown': moveCursor(cursor < 0 ? 0 : cursor + RAIL_PAGE_ROWS); return true;
      case 'PageUp': moveCursor(cursor < 0 ? 0 : cursor - RAIL_PAGE_ROWS); return true;
      default: return false;
    }
  }

  /** The focused list also jumps to its ends and opens on Space, as a listbox does. */
  function listOnlyKey(event: KeyboardEvent): boolean {
    switch (event.key) {
      case 'Home': moveCursor(0); return true;
      case 'End': moveCursor(rows.length - 1); return true;
      case ' ': if (cursor >= 0) open(rows[cursor]!.id); return true;
      case 'Backspace': browseUp(); return true;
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

  const keepListKeys = keepKeysLocal(['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'PageUp', 'PageDown', 'Backspace']);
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

  let dockMode = $state<'dock' | 'float'>('float');
  let containerWidth = $state(Number.POSITIVE_INFINITY);
  const mustFloat = $derived(containerWidth - width < RAIL_MIN_STAGE_WIDTH);
  const overlay = $derived(dockMode === 'float' || mustFloat);
  $effect(() => {
    const parent = railEl?.parentElement;
    if (!parent) return;
    containerWidth = parent.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => { containerWidth = parent.getBoundingClientRect().width; });
    observer.observe(parent);
    return () => observer.disconnect();
  });
</script>

{#if shown}
  {#if overlay}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
      data-rail-backdrop
      onclick={(e) => { e.stopPropagation(); session.execute({ type: 'toggleRail' }); }}
      class="absolute inset-0 z-[14] bg-transparent"
    ></div>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <aside
    bind:this={railEl}
    aria-label="Folder"
    data-folder-rail={rail.layout}
    data-overlay={overlay ? '' : undefined}
    style:width="{width}px"
    onwheel={stop}
    class={[
      'box-border flex h-full shrink-0 flex-col gap-1 border-r border-divider bg-surface-float p-1 font-sans text-[12px] text-fg',
      overlay ? 'absolute inset-y-0 left-0 z-[15] shadow-high' : 'relative',
    ]}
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
              'vpe-focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-btn border-0 px-2 font-sans text-[12px] whitespace-nowrap',
              activeTab === 'tools' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
            ]}
          >
            <SlidersHorizontal size={13} aria-hidden="true" />
            <span>Tools</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'folder'}
            onclick={() => { activeTab = 'folder'; }}
            class={[
              'vpe-focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-btn border-0 px-2 font-sans text-[12px] whitespace-nowrap',
              activeTab === 'folder' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
            ]}
          >
            <Folder size={13} aria-hidden="true" />
            <span>Folder</span>
          </button>
        </div>
      {:else}
        <span class="min-w-0 flex-1 truncate px-1" title={crumb}>{crumb}</span>
      {/if}
      <div class="flex shrink-0 items-center gap-0.5">
        {#if showTools}
          <IconButton
            size="sm"
            label={dockMode === 'float' ? 'Dock sidebar' : 'Float sidebar over video'}
            title={mustFloat ? 'Floating automatically (narrow pane)' : dockMode === 'float' ? 'Dock sidebar beside video' : 'Float sidebar over video'}
            pressed={dockMode === 'float'}
            onclick={() => { dockMode = dockMode === 'dock' ? 'float' : 'dock'; }}
          >
            {#if dockMode === 'float'}<PanelLeftClose size={13} />{:else}<PanelLeftOpen size={13} />{/if}
          </IconButton>
        {:else}
          <IconButton size="sm" label={grid ? 'Show as list' : 'Show as grid'}
            onclick={() => session.execute({ type: 'setRailLayout', layout: grid ? 'list' : 'grid' })}>
            {#if grid}<List size={14} />{:else}<LayoutGrid size={14} />{/if}
          </IconButton>
        {/if}
        <IconButton size="sm" label="Close folder" onclick={() => session.execute({ type: 'toggleRail' })}>
          <X size={14} />
        </IconButton>
      </div>
    </header>
    {#if showTools}
      <div role="tabpanel" aria-label="Tools" hidden={activeTab !== 'tools'}
        class={['min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-1', activeTab === 'tools' ? 'flex' : 'hidden']}>
        <section aria-label="Compare" data-tools-compare class="flex flex-col gap-0.5">
          <div class="px-1.5 py-0.5 text-[11px] font-semibold tracking-wider text-dim uppercase">Playback</div>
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
              <div class="mt-0.5 ml-2 flex flex-col gap-1 border-l border-sep pl-2">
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
                {#if layoutView.current.canAdd && layoutView.current.tiles.length < layoutView.current.maxVideos}
                  <button
                    type="button"
                    aria-pressed={chrome.current.capture}
                    onclick={() => {
                      const turningOn = !chrome.current.capture;
                      session.execute({ type: 'toggleCapture' });
                      onFeedback?.(turningOn ? 'Add mode on — click videos in Explorer or Folder to add' : 'Stopped adding videos', turningOn ? 'Esc' : undefined);
                    }}
                    class={[
                      'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
                      chrome.current.capture ? 'bg-hover' : 'bg-transparent',
                    ]}
                  >
                    <span class="flex items-center gap-1.5">
                      {#if chrome.current.capture}
                        <span data-adding-dot aria-hidden="true" class="inline-block size-1.5 rounded-full bg-focus"></span>
                      {/if}
                      <span>{chrome.current.capture ? 'Adding videos…' : 'Add videos'}</span>
                    </span>
                    <kbd class="font-mono text-[11px] text-dim">{chrome.current.capture ? 'Esc' : 'Shift+D'}</kbd>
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
                <button
                  type="button"
                  onclick={() => session.execute({ type: 'leaveCompare' })}
                  class="vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent bg-transparent px-2 font-sans text-[12px] text-dim hover:bg-row-hover hover:text-fg"
                >
                  <span>Exit compare</span>
                </button>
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
            </div>
          {/if}
        </section>

        {#if extraTools.length}
          <section class="flex flex-col gap-0.5">
            <div class="px-1.5 py-0.5 text-[11px] font-semibold tracking-wider text-dim uppercase">Inspect</div>
            {#each extraTools as tool (tool.id)}
              <button
                type="button"
                onclick={tool.run}
                class={[
                  'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 font-sans text-[12px] text-fg hover:bg-row-hover',
                  tool.active ? 'border-bd-active bg-hover' : 'bg-transparent',
                ]}
              >
                <span class="flex items-center gap-1.5">
                  {#if tool.id.includes('scope')}<Activity size={14} aria-hidden="true" />
                  {:else if tool.id.includes('pixel')}<Crosshair size={14} aria-hidden="true" />
                  {:else}<Gauge size={14} aria-hidden="true" />{/if}
                  {tool.label}
                </span>
                {#if tool.shortcut}<kbd class="font-mono text-[11px] text-dim">{tool.shortcut}</kbd>{/if}
              </button>
            {/each}
          </section>
        {/if}
      </div>
    {/if}
    <div
      role={showTools ? 'tabpanel' : undefined}
      aria-label={showTools ? 'Folder' : undefined}
      hidden={showTools && activeTab !== 'folder'}
      class={['min-h-0 flex-1 flex-col gap-1', showTools && activeTab !== 'folder' ? 'hidden' : 'flex']}
    >
    <div class="flex shrink-0 flex-col gap-1">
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
          'vpe-focus-ring box-border h-[26px] w-full rounded-btn border border-(--vpe-input-border) bg-(--vpe-input-bg)',
          'px-2 font-sans text-[12px] text-(--vpe-input-fg) outline-none',
        ]}
      />
      <label class="flex cursor-pointer items-center gap-1.5 px-1 py-0.5 text-[12px] text-dim select-none hover:text-fg">
        <input
          type="checkbox"
          checked={playableOnly}
          onchange={(e) => { playableOnly = e.currentTarget.checked; }}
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
          {#if inCompare(row)}
            <span data-in-compare title="In Compare" class="flex shrink-0 text-dim [&_svg]:size-[12px]">
              <Columns2 size={ICON_SIZE} aria-hidden="true" /><span class="sr-only">In Compare</span>
            </span>
          {/if}
          {#if row.col !== null && !grid}<span class="shrink-0 font-mono text-[11px] text-dim tabular-nums">{row.col}</span>{/if}
          {#if canAddToCompare(row)}
            <button
              type="button"
              tabindex="-1"
              data-add-compare
              aria-label={row.compareLabel || `Add ${row.name} to Compare`}
              title={row.compareTitle || 'Add to Compare'}
              onclick={(event) => { event.stopPropagation(); addToCompare(row); }}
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
      {/each}
    </div>
    </div>
    {#if showTools}
      <button
        type="button"
        aria-label="Collapse sidebar"
        title="Collapse sidebar"
        onclick={() => session.execute({ type: 'toggleRail' })}
        class="vpe-card vpe-focus-ring absolute top-1/2 -right-[24px] z-[8] flex h-[128px] w-[24px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-l-none rounded-r-card border-l-0 p-0 text-dim opacity-65 shadow-low transition-opacity duration-150 hover:border-bd-active hover:text-fg hover:opacity-100"
      >
        <ChevronLeft size={16} aria-hidden="true" />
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
