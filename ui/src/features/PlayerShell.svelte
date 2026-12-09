<script lang="ts">
  import { untrack } from 'svelte';
  import type { ClipSurfacePort } from '../lib/clock';
  import type { FolderRailSource, RailDock, RailSide } from '../lib/folder';
  import type { AutoplayControls, HostActions, StepSizeControls, TimeDisplayControls, UiPrefsStore, UiPrefValues } from '../lib/host';
  import { ownsPlayerKey } from '../lib/inputRouter';
  import type { InspectionPort, MediaInfoControls, SourceActions } from '../lib/inspect';
  import type { PageNoticeSource } from '../lib/notices';
  import type { IPagePlatform, ISessionController } from '../lib/session';
  import { unifyQuality, type QualityControls } from '../lib/quality';
  import type { ShortcutJumps } from '../lib/shortcuts';
  import { fromSignal } from '../lib/signal.svelte';
  import type { SubtitleControls } from '../lib/subtitles';
  import type { TrackControls } from '../lib/tracks';
  import type { TranscodeControls } from '../lib/transcode';
  import EdgeRibbon from '../primitives/EdgeRibbon.svelte';
  import OverlayRoot from '../primitives/OverlayRoot.svelte';
  import ComparePanel from './ComparePanel.svelte';
  import FolderRail, { type SidebarTool, type SidebarToolAction } from './FolderRail.svelte';
  import InspectionOverlays from './inspect/InspectionOverlays.svelte';
  import LifecycleOverlay, { type LifecycleError } from './LifecycleOverlay.svelte';
  import NoticeBanner from './NoticeBanner.svelte';
  import PlaybackOsd from './PlaybackOsd.svelte';
  import PlayerBar from './PlayerBar.svelte';
  import QuickActions, { type QuickActionItem } from './QuickActions.svelte';
  import SettingsPanel from './SettingsPanel.svelte';
  import ShortcutsOverlay from './ShortcutsOverlay.svelte';
  import Stage from './Stage.svelte';
  import Toast from './Toast.svelte';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
    folder?: FolderRailSource;
    notices?: PageNoticeSource;
    subtitles?: SubtitleControls;
    tracks?: TrackControls;
    transcode?: TranscodeControls;
    error?: LifecycleError | null;
    onAction?: (id: string) => void;
    mac?: boolean;
    jump?: ShortcutJumps;
    /** The page's frame copy and save, and the extension settings; without them those rows stay out. */
    actions?: HostActions;
    /** Keeps the bar mode and the sidebar's side and dock across a reload; without it they start at their defaults. */
    prefs?: UiPrefsStore;
    extraQuickActions?: readonly QuickActionItem[];
    extraTools?: readonly SidebarToolAction[];
    /** Native inspection: the sidebar's Inspect switches, the stage overlays and the bar's X-ray strip. */
    inspection?: InspectionPort;
    mediaInfo?: MediaInfoControls;
    quality?: QualityControls;
    sourceActions?: SourceActions;
    autoplay?: AutoplayControls;
    timeDisplay?: TimeDisplayControls;
    stepSize?: StepSizeControls;
  }

  let {
    session, surfaces, platform, folder, notices, subtitles, tracks, transcode, error = null, onAction, mac, jump, actions, prefs, extraQuickActions,
    extraTools, inspection, mediaInfo, quality, sourceActions, autoplay, timeDisplay, stepSize,
  }: Props = $props();

  const chrome = $derived(fromSignal(session.chrome));
  const hasFolder = $derived(session.capabilities.folderRail && chrome.current.rail.available);
  // A URL stream or an image sequence has no folder, but Media Info, Inspect, A–B and Compare still live in the sidebar.
  let toolsOpen = $state(false);
  const railOpen = $derived(hasFolder ? chrome.current.rail.open : toolsOpen);

  function toggleSidebar(): void {
    if (hasFolder) session.execute({ type: 'toggleRail' });
    else toolsOpen = !toolsOpen;
  }

  const layout = $derived(fromSignal(session.layout));
  const clockId = $derived(layout.current.clockId);

  let quickOpen = $state(false);
  const saved = (): Partial<UiPrefValues> => prefs?.read() ?? {};
  const start = saved();
  let barMode = $state<'dock' | 'float'>(start.barMode ?? 'dock');
  const barFloating = $derived(barMode === 'float' || chrome.current.fullscreen);
  // A bar that starts floating starts shown: it hides once idle, not before it was seen.
  let pointerActive = $state(untrack(() => barFloating));
  let nearEdge = $state(false);
  // Right by default: VS Code's own side bar (the Explorer) is usually on the left.
  let railSide = $state<RailSide>(start.railSide ?? 'right');
  let railDock = $state<RailDock>(start.railDock ?? 'dock');
  let written: UiPrefValues = { barMode: start.barMode ?? 'dock', railSide: start.railSide ?? 'right', railDock: start.railDock ?? 'dock' };
  $effect(() => {
    const next: UiPrefValues = { barMode, railSide, railDock };
    if (next.barMode === written.barMode && next.railSide === written.railSide && next.railDock === written.railDock) return;
    written = next;
    untrack(() => prefs?.write(next));
  });
  let wakeSeq = $state(0);
  const tcState = $derived(transcode ? fromSignal(transcode.state) : null);
  const remoteQuality = $derived(quality ? fromSignal(quality.state) : null);
  const qualityView = $derived(unifyQuality(remoteQuality?.current ?? null, tcState?.current ?? null, chrome.current.transcode));
  let settingsPage = $state<{ page: 'main' | 'quality'; seq: number } | null>(null);

  function openQualitySettings(): void {
    settingsPage = { page: 'quality', seq: (settingsPage?.seq ?? 0) + 1 };
    if (chrome.current.panel?.id !== 'settings') session.execute({ type: 'openPanel', panel: 'settings' });
  }
  let openSection = $state<{ tab: 'tools' | 'folder'; tool?: SidebarTool; seq: number } | null>(null);
  let lastTool = $state<SidebarTool | null>(null);
  let barHeight = $state(0);

  function onShellPointerMove(event: PointerEvent): void {
    pointerActive = true;
    wakeSeq += 1;
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const threshold = Math.max(180, box.width * 0.25);
    nearEdge = railSide === 'right' ? box.right - event.clientX < threshold : event.clientX - box.left < threshold;
  }

  function onShellPointerLeave(): void {
    nearEdge = false;
    pointerActive = false;
  }

  function wakeBar(): void {
    pointerActive = true;
    wakeSeq += 1;
  }

  function openTool(tool: SidebarTool): void {
    if (railOpen && lastTool === tool) {
      toggleSidebar();
      lastTool = null;
      return;
    }
    lastTool = tool;
    openSection = { tab: 'tools', tool, seq: (openSection?.seq ?? 0) + 1 };
    if (!railOpen) toggleSidebar();
  }

  function showTileInfo(index: number): void {
    mediaInfo?.select(index);
    lastTool = 'info';
    openSection = { tab: 'tools', tool: 'info', seq: (openSection?.seq ?? 0) + 1 };
    if (!railOpen) toggleSidebar();
  }

  function openFolder(): void {
    lastTool = null;
    openSection = { tab: 'folder', seq: (openSection?.seq ?? 0) + 1 };
    if (!railOpen) toggleSidebar();
  }

  let barHost = $state<HTMLElement | null>(null);
  /** Focus that Tab moved into the bar. A clicked button, or one a popover hands focus back to, matches :focus-visible
   * after any key press too: that must not pin the bar. */
  let barKeyFocus = $state(false);
  let tabbing = false;

  /** The pointer rests on the floating bar, or one of its popovers or menus is open. */
  function barHeld(): boolean {
    const el = barHost;
    return !!el && barFloating && (el.matches(':hover') || el.querySelector('[aria-expanded="true"]') !== null);
  }

  function onBarFocusIn(): void {
    barKeyFocus = tabbing;
  }

  function onKeyCapture(event: KeyboardEvent): void {
    tabbing = event.key === 'Tab';
  }

  function onBarFocusOut(event: FocusEvent): void {
    if (!(event.relatedTarget instanceof Node && barHost?.contains(event.relatedTarget))) barKeyFocus = false;
  }

  // Floating (also in fullscreen), the bar shows and then hides by itself, without a first pointer move.
  $effect(() => {
    if (barFloating) untrack(wakeBar);
  });

  $effect(() => {
    void wakeSeq;
    if (!pointerActive || chrome.current.panel || railOpen) return;
    const timer = setTimeout(() => {
      if (barHeld()) { wakeSeq += 1; return; }
      pointerActive = false;
      nearEdge = false;
    }, 2200);
    return () => clearTimeout(timer);
  });

  const stageIdle = $derived(!pointerActive && !chrome.current.panel && !railOpen);
  const barHidden = $derived(barFloating && stageIdle && !barKeyFocus);

  const paintPreview = $derived(
    surfaces.drawPreview
      ? (target: HTMLCanvasElement, seconds: number): boolean => {
          const id = clockId;
          return id ? surfaces.drawPreview!(target, id, seconds) : false;
        }
      : undefined,
  );
  const leavePreview = $derived(surfaces.leavePreview ? (immediate: boolean): void => surfaces.leavePreview?.(immediate) : undefined);

  const canNeighbour = $derived(chrome.current.available.nextInFolder);

  /** Previous or next video in the folder: the folder's own `go` keeps the sidebar's state across the switch. */
  function goNeighbour(direction: 1 | -1): void {
    if (!canNeighbour) return;
    if (folder?.go) folder.go(direction);
    else session.execute({ type: 'nextInFolder', direction });
  }

  function feedback(label: string, shortcut?: string): void {
    session.execute({ type: 'showToast', text: shortcut ? `${label} [${shortcut}]` : label, ms: 1200 });
  }

  const quickActions = $derived.by((): readonly QuickActionItem[] => {
    const rows: QuickActionItem[] = [...(extraQuickActions ?? [])];
    if (mediaInfo) rows.push({ id: 'media-info', group: 'View', label: 'Media info', shortcut: 'I', run: () => openTool('info') });
    if (sourceActions) {
      rows.push({ id: 'open-url', group: 'Source', label: 'Open video URL…', run: () => sourceActions.openUrl() });
      if (canExternal?.current) rows.push({ id: 'open-external', group: 'Source', label: 'Open in system player', run: () => sourceActions.openExternal() });
    }
    return rows;
  });
  const AB_EXPORT_IDS = ['export-frames-ab', 'export-clip-ab', 'ffmpeg-ab'];
  const abActions = $derived<readonly SidebarToolAction[]>(
    (extraQuickActions ?? []).filter((a) => AB_EXPORT_IDS.includes(a.id)),
  );
  const canExternal = $derived(sourceActions ? fromSignal(sourceActions.canExternal) : null);

  // I opens Media Info in the sidebar; captured before the legacy hotkeys, which would open their own hidden panel.
  $effect(() => {
    if (!mediaInfo) return;
    const win = window;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() !== 'i' || event.defaultPrevented || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if (ownsPlayerKey(event, win)) return;
      event.preventDefault();
      event.stopPropagation();
      openTool('info');
    };
    win.addEventListener('keydown', onKey, { capture: true });
    return () => win.removeEventListener('keydown', onKey, { capture: true });
  });

  function onWindowKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (event.key === '/') {
      event.preventDefault();
      quickOpen = !quickOpen;
    }
  }
</script>

<svelte:window onkeydown={onWindowKey} onkeydowncapture={onKeyCapture} onpointerdowncapture={() => { tabbing = false; }} />

<OverlayRoot class="box-border flex size-full min-h-0 min-w-0 bg-bg font-sans text-fg">
  <!-- Passive pointer activity wakes the floating bar, tile chrome and sidebar handle; keyboard focus wakes via focus-within. -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div data-player-shell onpointermove={onShellPointerMove} onpointerdown={wakeBar} onpointerleave={onShellPointerLeave} class="relative flex size-full min-h-0 min-w-0 flex-col">
    <div class="relative flex min-h-0 min-w-0 flex-1">
      <FolderRail {session} {folder} showTools={true} {extraTools} {openSection} onFeedback={feedback}
        onNeighbour={goNeighbour} {canNeighbour}
        {inspection} {mediaInfo} {sourceActions} {abActions} toolsOnly={!hasFolder} toolsOpen={toolsOpen} onToggle={toggleSidebar} bind:side={railSide} bind:dock={railDock} />
      <main aria-label="Video" class="relative min-h-0 min-w-0 flex-1">
        <Stage {session} {surfaces} {platform} {actions} {jump} {stepSize} idle={stageIdle} onAddVideo={hasFolder ? openFolder : undefined}
          onTileInfo={mediaInfo ? showTileInfo : undefined} />
        <PlaybackOsd {session} />
        {#if inspection}
          <InspectionOverlays {inspection} {session} {surfaces} clearBottom={barFloating ? barHeight : 0} />
        {/if}
        {#if !railOpen}
          <EdgeRibbon
            direction="open"
            side={railSide}
            label="Open tools and folder sidebar"
            title="Tools & Folder"
            state={stageIdle ? 'hidden' : nearEdge ? 'near' : 'dim'}
            onclick={toggleSidebar}
            class={railSide === 'right' ? 'right-0 z-rail-tab' : 'left-0 z-rail-tab'}
          />
        {/if}
        <LifecycleOverlay {session} {error} {onAction} />
        <SettingsPanel {session} {transcode} {autoplay} {quality} openPage={settingsPage} {barMode} onBarMode={(m) => { barMode = m; }}
          onExtensionSettings={actions?.openExtensionSettings ? () => actions.openExtensionSettings?.() : undefined} />
        <ComparePanel {session} />
        <QuickActions open={quickOpen} {session} extraActions={quickActions} onClose={() => { quickOpen = false; }} />
      </main>
    </div>
    <!-- Pointer and focus here only decide whether the floating bar may hide; the bar's own buttons take the input. -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      data-bar-host
      data-bar-mode={barFloating ? 'float' : 'dock'}
      data-bar-hidden={barHidden ? '' : undefined}
      bind:this={barHost}
      bind:offsetHeight={barHeight}
      onfocusin={onBarFocusIn}
      onfocusout={onBarFocusOut}
      onpointerdown={() => { barKeyFocus = false; }}
      class={[
        barFloating
          ? 'pointer-events-auto absolute inset-x-2 bottom-2 z-messages transition-opacity duration-200'
          : 'relative shrink-0',
        barHidden && 'pointer-events-none opacity-0',
      ]}
    >
      <PlayerBar
        {session}
        clock={surfaces.clock}
        floating={barFloating}
        onOpenTool={openTool}
        onNeighbour={canNeighbour ? goNeighbour : undefined}
        qualityLabel={qualityView.chip}
        onOpenQuality={qualityView.kind !== 'none' ? openQualitySettings : undefined}
        {inspection}
        {tracks}
        {subtitles}
        {timeDisplay}
        {stepSize}
        onFeedback={feedback}
        preview={paintPreview}
        {leavePreview}
      />
    </div>
  </div>
  <ShortcutsOverlay {session} {mac} {jump} />
  <NoticeBanner {session} page={notices} />
  <Toast {session} />
</OverlayRoot>
