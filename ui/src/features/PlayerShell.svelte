<script lang="ts">
  import { untrack } from 'svelte';
  import type { ClipSurfacePort } from '../lib/clock';
  import type { FolderRailSource, RailDock, RailSide } from '../lib/folder';
  import type { HostActions, UiPrefsStore, UiPrefValues } from '../lib/host';
  import type { PageNoticeSource } from '../lib/notices';
  import type { IPagePlatform, ISessionController } from '../lib/session';
  import type { ShortcutJumps } from '../lib/shortcuts';
  import { fromSignal } from '../lib/signal.svelte';
  import type { SubtitleControls } from '../lib/subtitles';
  import type { TrackControls } from '../lib/tracks';
  import type { TranscodeControls } from '../lib/transcode';
  import EdgeRibbon from '../primitives/EdgeRibbon.svelte';
  import OverlayRoot from '../primitives/OverlayRoot.svelte';
  import ComparePanel from './ComparePanel.svelte';
  import FolderRail, { type SidebarToolAction } from './FolderRail.svelte';
  import LifecycleOverlay, { type LifecycleError } from './LifecycleOverlay.svelte';
  import NoticeBanner from './NoticeBanner.svelte';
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
  }

  let { session, surfaces, platform, folder, notices, subtitles, tracks, transcode, error = null, onAction, mac, jump, actions, prefs, extraQuickActions, extraTools }: Props = $props();

  const chrome = $derived(fromSignal(session.chrome));
  const railOpen = $derived(session.capabilities.folderRail && chrome.current.rail.available && chrome.current.rail.open);
  const canSidebar = $derived(session.capabilities.folderRail && chrome.current.rail.available);

  const layout = $derived(fromSignal(session.layout));
  const clock = $derived(fromSignal(surfaces.clock));
  const clockId = $derived(layout.current.clockId);

  let quickOpen = $state(false);
  const saved = (): Partial<UiPrefValues> => prefs?.read() ?? {};
  const start = saved();
  let barMode = $state<'dock' | 'float'>(start.barMode ?? 'dock');
  const barFloating = $derived(barMode === 'float' || chrome.current.fullscreen);
  let pointerActive = $state(false);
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
  const transcodeLabel = $derived(
    tcState?.current.active ? (tcState.current.height ? `${tcState.current.height}p` : 'Live') : null,
  );
  let settingsPage = $state<{ page: 'main' | 'resolution'; seq: number } | null>(null);

  function openTranscodeSettings(): void {
    settingsPage = { page: 'resolution', seq: (settingsPage?.seq ?? 0) + 1 };
    if (chrome.current.panel?.id !== 'settings') session.execute({ type: 'openPanel', panel: 'settings' });
  }
  let openSection = $state<{ tab: 'tools' | 'folder'; tool?: 'compare' | 'ab'; seq: number } | null>(null);
  let lastTool = $state<'compare' | 'ab' | null>(null);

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

  function openTool(tool: 'compare' | 'ab'): void {
    if (railOpen && lastTool === tool) {
      session.execute({ type: 'toggleRail' });
      lastTool = null;
      return;
    }
    lastTool = tool;
    openSection = { tab: 'tools', tool, seq: (openSection?.seq ?? 0) + 1 };
    if (!railOpen) session.execute({ type: 'toggleRail' });
  }

  $effect(() => {
    void wakeSeq;
    if (!pointerActive || chrome.current.panel || railOpen) return;
    const timer = setTimeout(() => { pointerActive = false; nearEdge = false; }, 2200);
    return () => clearTimeout(timer);
  });

  const stageIdle = $derived(!pointerActive && !chrome.current.panel && !railOpen);
  const barHidden = $derived(barFloating && clock.current.playing && stageIdle);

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

<svelte:window onkeydown={onWindowKey} />

<OverlayRoot class="box-border flex size-full min-h-0 min-w-0 bg-bg font-sans text-fg">
  <!-- Passive pointer activity wakes the floating bar, tile chrome and sidebar handle; keyboard focus wakes via focus-within. -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div data-player-shell onpointermove={onShellPointerMove} onpointerdown={wakeBar} onpointerleave={onShellPointerLeave} class="relative flex size-full min-h-0 min-w-0 flex-col">
    <div class="relative flex min-h-0 min-w-0 flex-1">
      <FolderRail {session} {folder} showTools={true} {extraTools} {openSection} onFeedback={feedback}
        onNeighbour={goNeighbour} {canNeighbour}
        bind:side={railSide} bind:dock={railDock} />
      <main aria-label="Video" class="relative min-h-0 min-w-0 flex-1">
        <Stage {session} {surfaces} {platform} {actions} idle={stageIdle} />
        {#if canSidebar && !railOpen}
          <EdgeRibbon
            direction="open"
            side={railSide}
            label="Open tools and folder sidebar"
            title="Tools & Folder"
            state={stageIdle ? 'hidden' : nearEdge ? 'near' : 'dim'}
            onclick={() => session.execute({ type: 'toggleRail' })}
            class={railSide === 'right' ? 'right-0 z-rail-tab' : 'left-0 z-rail-tab'}
          />
        {/if}
        <LifecycleOverlay {session} {error} {onAction} />
        <SettingsPanel {session} {subtitles} {transcode} openPage={settingsPage} {barMode} onBarMode={(m) => { barMode = m; }}
          onExtensionSettings={actions?.openExtensionSettings ? () => actions.openExtensionSettings?.() : undefined} />
        <ComparePanel {session} />
        <QuickActions open={quickOpen} {session} extraActions={extraQuickActions} onClose={() => { quickOpen = false; }} />
      </main>
    </div>
    <div
      data-bar-host
      data-bar-mode={barFloating ? 'float' : 'dock'}
      class={[
        barFloating
          ? 'pointer-events-auto absolute inset-x-2 bottom-2 z-messages transition-opacity duration-200'
          : 'relative shrink-0',
        barHidden && 'pointer-events-none opacity-0 focus-within:pointer-events-auto focus-within:opacity-100',
      ]}
    >
      <PlayerBar
        {session}
        clock={surfaces.clock}
        sidebarOpen={railOpen}
        floating={barFloating}
        onToggleSidebar={canSidebar ? () => session.execute({ type: 'toggleRail' }) : undefined}
        onOpenTool={canSidebar ? openTool : undefined}
        onNeighbour={canNeighbour ? goNeighbour : undefined}
        {transcodeLabel}
        onOpenTranscode={transcode ? openTranscodeSettings : undefined}
        {tracks}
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
