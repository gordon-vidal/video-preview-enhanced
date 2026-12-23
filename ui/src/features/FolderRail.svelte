<script lang="ts">
  import { PointerDrag } from '../lib/drag';
  import {
    RAIL_MIN_STAGE_WIDTH, RAIL_PAGE_ROWS, RAIL_WIDTH_MAX, RAIL_WIDTH_MIN, RAIL_WIDTH_STEP,
    type FolderRailSource, type RailDock, type RailSide, type SidebarTab,
    type SidebarTool as Tool, type SidebarToolAction as ToolAction,
  } from '../lib/folder';
  import type { InspectionPort, MediaInfoControls, SourceActions } from '../lib/inspect';
  import { VisibleRowsReporter } from '../lib/folderVisible.svelte';
  import { keepKeysLocal } from '../lib/keys';
  import type { FolderRailRow, ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import FolderRailFiles from './FolderRailFiles.svelte';
  import FolderRailHeader from './FolderRailHeader.svelte';
  import FolderRailTools from './FolderRailTools.svelte';

  export type SidebarTool = Tool;
  export type SidebarToolAction = ToolAction;

  interface Props {
    session: ISessionController;
    /** The folder's rows; without one the rail shows an empty list. */
    folder?: FolderRailSource;
    /** Optional Tools section alongside Folder inside the foldable left sidebar. */
    showTools?: boolean;
    extraTools?: readonly SidebarToolAction[];
    onFeedback?: (label: string, shortcut?: string, ms?: number) => void;
    /** Programmatically focuses a tab / tool section (used by Active Tool Chips on the bar, and I for Media Info). */
    openSection?: { tab: SidebarTab; tool?: SidebarTool; seq: number } | null;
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

  const chrome = $derived(fromSignal(session.chrome));
  const source = $derived(folder ? fromSignal(folder.view) : null);

  let tabPick = $state<SidebarTab>('folder');
  const activeTab = $derived<SidebarTab>(toolsOnly ? 'tools' : tabPick);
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
  let listEl = $state<HTMLElement>();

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

  // A slow disk, remote host or folder add outlasts a normal toast; the session's answer replaces it. 10 s is its cap.
  const ADD_PENDING_MS = 10_000;

  function addToCompare(row: FolderRailRow): void {
    cursorId = row.id;
    if (folder?.compareRow) {
      folder.compareRow(row.id);
      onFeedback?.(`Adding ${row.name} to Compare…`, undefined, ADD_PENDING_MS);
    } else if (folder?.compare) {
      folder.compare(row.id);
      onFeedback?.(`Adding ${row.name} to Compare…`, undefined, ADD_PENDING_MS);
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

  new VisibleRowsReporter({
    get list() { return listEl; },
    get folder() { return folder; },
    get shown() { return shown; },
    get grid() { return grid; },
    get columns() { return columns; },
    get rows() { return rows; },
    get allRows() { return allRows; },
    listing: () => { void crumb; void filter; void playableOnly; void activeTab; },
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
    aria-label={session.capabilities.folderRail ? 'Folder' : 'Tools'}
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
    <FolderRailHeader {session} {showTools} {toolsOnly} {activeTab} onPick={(tab) => { tabPick = tab; }} {crumb}
      bind:side bind:dock={dockMode} {mustFloat} {grid} onClose={toggleRail} />
    {#if showTools}
      <FolderRailTools {session} {activeTab} {extraTools} {abActions} {inspection} {mediaInfo} {sourceActions} {onFeedback}
        bind:infoExpanded bind:compareExpanded bind:abExpanded />
    {/if}
    {#if !toolsOnly}
      <FolderRailFiles
        bind:listEl {showTools} {activeTab} {rows} {cursor} {empty} {filter} {playableOnly} {grid} {columns} {videoPosition}
        videoCount={videoRows.length} {canNeighbour} {onNeighbour} onFilter={setFilter} {onFilterKey} {onListKey}
        onPlayable={setPlayable} onOpen={open} onAdd={addToCompare} onHoverEnter={hoverEnter} onHoverLeave={hoverLeave}
        {inCompare} {canAddToCompare}
      />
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
