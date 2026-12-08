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
  import PanelLeft from '@lucide/svelte/icons/panel-left';
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
  import PanelLeftOpen from '@lucide/svelte/icons/panel-left-open';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import PanelRightClose from '@lucide/svelte/icons/panel-right-close';
  import PanelRightOpen from '@lucide/svelte/icons/panel-right-open';
  import Play from '@lucide/svelte/icons/play';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import X from '@lucide/svelte/icons/x';
  import { untrack } from 'svelte';
  import { PointerDrag } from '../lib/drag';
  import {
    RAIL_MIN_STAGE_WIDTH, RAIL_PAGE_ROWS, RAIL_ROW_PX, RAIL_WIDTH_MAX, RAIL_WIDTH_MIN, RAIL_WIDTH_STEP,
    type FolderRailSource, type RailDock, type RailSide,
  } from '../lib/folder';
  import { ICON_SIZE } from '../lib/icons';
  import type { InspectionPort, MediaInfoControls, SourceActions } from '../lib/inspect';
  import { keepKeysLocal } from '../lib/keys';
  import type { FolderRailRow, ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import IconButton from '../primitives/IconButton.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import InspectSection from './inspect/InspectSection.svelte';
  import MediaInfoCard from './inspect/MediaInfoCard.svelte';
  import SourceSection from './inspect/SourceSection.svelte';

  export type SidebarTool = 'compare' | 'ab' | 'info';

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
    /** Programmatically focuses a tab / tool section (used by Active Tool Chips on the bar, and I for Media Info). */
    openSection?: { tab: 'tools' | 'folder'; tool?: SidebarTool; seq: number } | null;
    /** The native Inspect switches; without them the Tools tab lists `extraTools` as rows. */
    inspection?: InspectionPort;
    mediaInfo?: MediaInfoControls;
    sourceActions?: SourceActions;
    /** The A–B export rows (frames, clip, ffmpeg command) the host offers for the range; the card lists them under the marks. */
    abActions?: readonly SidebarToolAction[];
    /** The player edge the sidebar sits on; the shell reads it for the edge ribbon. */
    side?: RailSide;
    /** dock pushes the stage aside, float draws over it; too narrow a stage floats anyway. */
    dock?: RailDock;
    /** Previous (-1) or next (1) video in the folder; without it the Folder tab has no such buttons. */
    onNeighbour?: (direction: 1 | -1) => void;
    /** False greys the previous / next buttons out (a URL stream, no folder). */
    canNeighbour?: boolean;
    /** No folder to list (a URL stream, an image sequence): only the Tools tab shows, opened and closed by the shell. */
    toolsOnly?: boolean;
    toolsOpen?: boolean;
    onToggle?: () => void;
  }

  let {
    session, folder, showTools = false, extraTools = [], onFeedback, openSection = null, side = $bindable('right'),
    dock: dockMode = $bindable('dock'), onNeighbour, canNeighbour = true, inspection, mediaInfo, sourceActions, abActions = [],
    toolsOnly = false, toolsOpen = false, onToggle,
  }: Props = $props();

  const uid = $props.id();
  const listId = `${uid}-list`;
  const rowDomId = (index: number): string => `${uid}-row-${index}`;

  const chrome = $derived(fromSignal(session.chrome));
  const transport = $derived(fromSignal(session.transport));
  const layoutView = $derived(fromSignal(session.layout));
  const comparing = $derived(layoutView.current.mode === 'compare' && layoutView.current.tiles.length > 1);
  const source = $derived(folder ? fromSignal(folder.view) : null);

  let tabPick = $state<'tools' | 'folder'>('folder');
  const activeTab = $derived<'tools' | 'folder'>(toolsOnly ? 'tools' : tabPick);
  let compareExpanded = $state(false);
  let abExpanded = $state(false);
  let infoExpanded = $state(false);
  $effect(() => {
    if (!openSection) return;
    void openSection.seq;
    tabPick = openSection.tab;
    if (openSection.tool) {
      compareExpanded = openSection.tool === 'compare';
      abExpanded = openSection.tool === 'ab';
      if (openSection.tool === 'info') infoExpanded = true;
    }
  });
  const ab = $derived(transport.current.ab);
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

  const rail = $derived(chrome.current.rail);
  const shown = $derived(toolsOnly ? toolsOpen : session.capabilities.folderRail && rail.available && rail.open);
  const toggleRail = (): void => (toolsOnly ? onToggle?.() : session.execute({ type: 'toggleRail' }));
  let localPlayable = $state(false);
  // The folder filters its own rows when it can: then the rows reportVisible counts are the rows listed here.
  const folderPlayable = $derived(folder?.togglePlayable && typeof source?.current.playable === 'boolean' ? source.current.playable : null);
  const playableOnly = $derived(folderPlayable ?? localPlayable);
  const allRows = $derived<readonly FolderRailRow[]>(source?.current.rows ?? []);
  const rows = $derived<readonly FolderRailRow[]>(
    folderPlayable === null && localPlayable ? allRows.filter((r) => r.kind !== 'file') : allRows,
  );

  function setPlayable(on: boolean): void {
    if (folderPlayable === null) localPlayable = on;
    else if (on !== folderPlayable) folder?.togglePlayable?.();
  }
  const inCompare = (row: FolderRailRow): boolean =>
    row.inCompare || (folder?.inCompare instanceof Set && folder.inCompare.has(row.id));
  const canAddToCompare = (row: FolderRailRow): boolean =>
    !row.active && !inCompare(row) && (row.canCompare === true || row.kind === 'video');
  const empty = $derived(source ? source.current.empty : 'No folder');
  /** The playing video's place among the folder's videos, as Previous / Next walk them: "3 / 10". */
  const videoRows = $derived(allRows.filter((r) => r.kind === 'video'));
  const videoPosition = $derived(videoRows.findIndex((r) => r.active) + 1);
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
      else toggleRail();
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
    const box = railEl?.getBoundingClientRect();
    if (box) setWidth(side === 'right' ? box.right - event.clientX : event.clientX - box.left);
  });
  const keepResizeKeys = keepKeysLocal(['ArrowLeft', 'ArrowRight', 'Home', 'End']);

  function setWidth(px: number): void {
    session.execute({ type: 'setRailWidth', width: Math.round(Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, px))) });
  }

  function onResizeKey(event: KeyboardEvent): void {
    keepResizeKeys(event);
    // The arrow moves the inner edge: on the right that edge grows the sidebar leftwards.
    const grow = side === 'right' ? 'ArrowLeft' : 'ArrowRight';
    const shrink = side === 'right' ? 'ArrowRight' : 'ArrowLeft';
    const next = event.key === shrink ? width - RAIL_WIDTH_STEP
      : event.key === grow ? width + RAIL_WIDTH_STEP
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

  let hoveredId = $state<string | null>(null);
  let hoverTop = $state(0);
  let hoverCardHeight = $state(0);
  const hoverCard = $derived.by(() => {
    const card = source?.current.hover ?? null;
    return card && card.id === hoveredId ? card : null;
  });
  const hoverCardTop = $derived(
    Math.max(4, Math.min(hoverTop, (railEl?.clientHeight ?? 0) - hoverCardHeight - 4)),
  );

  function hoverEnter(id: string, event: PointerEvent): void {
    if (event.pointerType === 'touch') return;
    const rowBox = (event.currentTarget as HTMLElement).getBoundingClientRect();
    hoverTop = railEl ? rowBox.top - railEl.getBoundingClientRect().top : 0;
    hoveredId = id;
    folder?.hoverEnter?.(id);
  }

  function hoverLeave(): void {
    if (hoveredId === null) return;
    hoveredId = null;
    folder?.hoverLeave?.();
  }

  // A row that went away (the rail closed, a filter, a new folder) never sees its pointerleave.
  $effect(() => {
    const id = hoveredId;
    if (id !== null && (!shown || activeTab !== 'folder' || !rows.some((r) => r.id === id))) hoverLeave();
  });
  $effect(() => () => hoverLeave());

  // The host reads the facts (duration, size) of the rows on screen only; like the legacy rail, 60 ms after a scroll.
  const VISIBLE_MS = 60;
  let sendVisible = $state<(() => void) | null>(null);
  $effect(() => {
    const list = listEl;
    const port = folder;
    if (!list || !port?.reportVisible || !shown) return;
    const perRow = grid ? 60 : RAIL_ROW_PX;
    const perLine = grid ? columns : 1;
    const send = (): void => {
      // Counted in the folder's own rows, as FolderRail.reportVisible reads them: a grid line holds `columns` of them.
      const listed = untrack(() => rows);
      const all = untrack(() => allRows);
      const first = Math.floor(list.scrollTop / perRow) * perLine;
      const count = Math.ceil(list.clientHeight / perRow + 1) * perLine;
      const last = Math.min(listed.length, first + count) - 1;
      // A local filter hides rows the folder still counts: report the folder's range that holds the listed ones.
      const from = listed === all || last < first ? first : Math.max(0, all.indexOf(listed[first]!));
      const to = listed === all || last < first ? first + count - 1 : Math.max(from, all.indexOf(listed[last]!));
      port.reportVisible?.(from * RAIL_ROW_PX, (to - from + 1) * RAIL_ROW_PX);
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    const soon = (): void => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; send(); }, VISIBLE_MS);
    };
    sendVisible = send;
    list.addEventListener('scroll', soon, { passive: true });
    const observer = new ResizeObserver(soon);
    observer.observe(list);
    return () => {
      if (sendVisible === send) sendVisible = null;
      if (timer !== null) clearTimeout(timer);
      list.removeEventListener('scroll', soon);
      observer.disconnect();
    };
  });
  // Resent when the listed rows change, not on every new rows array: a hover rebuilds them (FolderRail.project).
  const rowCount = $derived(rows.length);
  $effect(() => {
    void rowCount;
    void crumb;
    void filter;
    void playableOnly;
    void activeTab;
    const send = sendVisible;
    if (send) untrack(send);
  });
</script>

{#if shown}
  {#if overlay}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
      data-rail-backdrop
      onclick={(e) => { e.stopPropagation(); toggleRail(); }}
      class="absolute inset-0 z-rail-scrim bg-transparent"
    ></div>
  {/if}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <aside
    bind:this={railEl}
    aria-label="Folder"
    data-folder-rail={rail.layout}
    data-overlay={overlay ? '' : undefined}
    data-rail-side={side}
    style:width="{width}px"
    onwheel={stop}
    class={[
      'box-border flex h-full shrink-0 flex-col gap-1 border-divider bg-surface-float p-1 font-sans text-[12px] text-fg',
      side === 'right' ? 'order-last border-l' : 'border-r',
      overlay ? ['absolute inset-y-0 z-rail shadow-high', side === 'right' ? 'right-0' : 'left-0'] : 'relative',
    ]}
  >
    <header class="flex h-[32px] min-w-0 shrink-0 items-center justify-between gap-1 border-b border-sep pb-1">
      {#if showTools}
        <div role="tablist" aria-label="Sidebar sections" class="flex min-w-0 items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tools'}
            onclick={() => { tabPick = 'tools'; }}
            class={[
              'vpe-focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-btn border-0 px-2 font-sans text-[12px] whitespace-nowrap',
              activeTab === 'tools' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
            ]}
          >
            <SlidersHorizontal size={13} aria-hidden="true" />
            <span>Tools</span>
          </button>
          {#if !toolsOnly}
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'folder'}
            onclick={() => { tabPick = 'folder'; }}
            class={[
              'vpe-focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1.5 rounded-btn border-0 px-2 font-sans text-[12px] whitespace-nowrap',
              activeTab === 'folder' ? 'bg-hover font-medium text-fg' : 'bg-transparent text-dim hover:bg-row-hover hover:text-fg',
            ]}
          >
            <Folder size={13} aria-hidden="true" />
            <span>Folder</span>
          </button>
          {/if}
        </div>
      {:else}
        <span class="min-w-0 flex-1 truncate px-1" title={crumb}>{crumb}</span>
      {/if}
      <div class="flex shrink-0 items-center gap-0.5">
        {#if showTools}
          <IconButton
            size="sm"
            label={side === 'right' ? 'Move sidebar to the left' : 'Move sidebar to the right'}
            onclick={() => { side = side === 'right' ? 'left' : 'right'; }}
          >
            {#if side === 'right'}<PanelLeft size={13} />{:else}<PanelRight size={13} />{/if}
          </IconButton>
          <IconButton
            size="sm"
            label={dockMode === 'float' ? 'Dock sidebar' : 'Float sidebar over video'}
            title={mustFloat ? 'Floating automatically (narrow pane)' : dockMode === 'float' ? 'Dock sidebar beside video' : 'Float sidebar over video'}
            pressed={dockMode === 'float'}
            onclick={() => { dockMode = dockMode === 'dock' ? 'float' : 'dock'; }}
          >
            {#if side === 'right'}
              {#if dockMode === 'float'}<PanelRightClose size={13} />{:else}<PanelRightOpen size={13} />{/if}
            {:else if dockMode === 'float'}<PanelLeftClose size={13} />{:else}<PanelLeftOpen size={13} />{/if}
          </IconButton>
        {:else}
          <IconButton size="sm" label={grid ? 'Show as list' : 'Show as grid'}
            onclick={() => session.execute({ type: 'setRailLayout', layout: grid ? 'list' : 'grid' })}>
            {#if grid}<List size={14} />{:else}<LayoutGrid size={14} />{/if}
          </IconButton>
        {/if}
        <IconButton
          size="md"
          label="Close folder"
          title="Close sidebar"
          class="h-[28px] min-w-[28px] bg-hover/35 px-1 text-fg hover:bg-hover [&_svg]:size-[18px]"
          onclick={() => toggleRail()}
        >
          <X size={18} strokeWidth={2.25} />
        </IconButton>
      </div>
    </header>
    {#if showTools}
      <div role="tabpanel" aria-label="Tools" hidden={activeTab !== 'tools'}
        class={['min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-1', activeTab === 'tools' ? 'flex' : 'hidden']}>
        {#if mediaInfo}
          <MediaInfoCard info={mediaInfo} bind:expanded={infoExpanded} />
        {/if}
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
        </section>

        {#if inspection}
          <InspectSection {inspection} />
        {:else if extraTools.length}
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
        {#if sourceActions}
          <SourceSection source={sourceActions} />
        {/if}
      </div>
    {/if}
    {#if !toolsOnly}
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
          oninput={(event) => setFilter(event.currentTarget.value)}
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
          onchange={(e) => setPlayable(e.currentTarget.checked)}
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
          onpointerenter={(event) => hoverEnter(row.id, event)}
          onpointerleave={hoverLeave}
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
    {#if onNeighbour}
      <div data-folder-nav class="flex shrink-0 items-center gap-1 border-t border-divider pt-1">
        <IconButton size="md" label="Previous video in folder" disabled={!canNeighbour} onclick={() => onNeighbour(-1)}>
          <ChevronLeft size={ICON_SIZE} />
        </IconButton>
        <span
          data-folder-position
          role="status"
          aria-label={videoPosition > 0 ? `Video ${videoPosition} of ${videoRows.length} in this folder` : `${videoRows.length} videos in this folder`}
          class="min-w-0 flex-1 truncate text-center font-mono text-[12px] text-dim tabular-nums"
        >{videoPosition > 0 ? videoPosition : '–'} / {videoRows.length}</span>
        <IconButton size="md" label="Next video in folder" disabled={!canNeighbour} onclick={() => onNeighbour(1)}>
          <ChevronRight size={ICON_SIZE} />
        </IconButton>
      </div>
    {/if}
    </div>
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
      class={[
        'vpe-focus-ring absolute top-0 bottom-0 z-divider w-[6px] cursor-ew-resize touch-none outline-none',
        side === 'right' ? '-left-[3px]' : '-right-[3px]',
      ]}
    ></div>
    {#if hoverCard}
      <div
        role="tooltip"
        data-rail-hover={hoverCard.id}
        bind:offsetHeight={hoverCardHeight}
        style:top="{hoverCardTop}px"
        class={[
          'vpe-card pointer-events-none absolute z-rail-tab box-border flex w-max max-w-[260px] min-w-[160px] flex-col gap-0.5',
          'px-2.5 py-1.5 font-sans text-[12px] leading-[1.4] shadow-low',
          side === 'right' ? 'right-full mr-2' : 'left-full ml-2',
        ]}
      >
        <span class="truncate font-medium text-fg">{hoverCard.name}</span>
        {#if hoverCard.line1}<span class="truncate font-mono text-[11px] text-dim tabular-nums">{hoverCard.line1}</span>{/if}
        {#if hoverCard.line2}<span class="truncate font-mono text-[11px] text-dim tabular-nums">{hoverCard.line2}</span>{/if}
      </div>
    {/if}
  </aside>
{/if}
