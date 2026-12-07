<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import type { ClipSurfacePort } from '../lib/clock';
  import type { ClipId } from '../lib/session';
  import type { FolderRailSource } from '../lib/folder';
  import type { IPagePlatform, ISessionController } from '../lib/session';
  import type { ShortcutJumps } from '../lib/shortcuts';
  import { fromSignal } from '../lib/signal.svelte';
  import type { SubtitleControls } from '../lib/subtitles';
  import type { TrackControls } from '../lib/tracks';
  import type { TranscodeControls } from '../lib/transcode';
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

  /** A surface port that can also paint any moment of a clip, for the seek preview. */
  interface FramePreviewPort {
    drawPreview(target: HTMLCanvasElement, clipId: ClipId, seconds: number): boolean;
  }

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort & Partial<FramePreviewPort>;
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
    folder?: FolderRailSource;
    subtitles?: SubtitleControls;
    tracks?: TrackControls;
    transcode?: TranscodeControls;
    error?: LifecycleError | null;
    onAction?: (id: string) => void;
    mac?: boolean;
    jump?: ShortcutJumps;
    extraQuickActions?: readonly QuickActionItem[];
    extraTools?: readonly SidebarToolAction[];
  }

  let { session, surfaces, platform, folder, subtitles, tracks, transcode, error = null, onAction, mac, jump, extraQuickActions, extraTools }: Props = $props();

  const chrome = $derived(fromSignal(session.chrome));
  const railOpen = $derived(session.capabilities.folderRail && chrome.current.rail.available && chrome.current.rail.open);
  const canSidebar = $derived(session.capabilities.folderRail && chrome.current.rail.available);

  const layout = $derived(fromSignal(session.layout));
  const clock = $derived(fromSignal(surfaces.clock));
  const clockId = $derived(layout.current.clockId);

  let quickOpen = $state(false);
  let barMode = $state<'dock' | 'float'>('dock');
  const barFloating = $derived(barMode === 'float' || chrome.current.fullscreen);
  let pointerActive = $state(false);
  let nearLeftEdge = $state(false);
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
    nearLeftEdge = event.clientX - box.left < 96;
  }

  function onShellPointerLeave(): void {
    nearLeftEdge = false;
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
    const timer = setTimeout(() => { pointerActive = false; nearLeftEdge = false; }, 2200);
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
      <FolderRail {session} {folder} showTools={true} {extraTools} {openSection} onFeedback={feedback} />
      <main aria-label="Video" class="relative min-h-0 min-w-0 flex-1">
        <Stage {session} {surfaces} {platform} idle={stageIdle} />
        {#if canSidebar && !railOpen}
          <button
            type="button"
            aria-label="Open tools and folder sidebar"
            title="Tools & Folder"
            onclick={() => session.execute({ type: 'toggleRail' })}
            class={[
              'vpe-card vpe-focus-ring absolute top-1/2 left-0 z-[6] flex h-[128px] w-[24px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-l-none rounded-r-card border-l-0 p-0 shadow-low transition-[opacity,border-color,color] duration-200 focus-visible:opacity-100',
              stageIdle
                ? 'pointer-events-none opacity-0'
                : nearLeftEdge
                  ? 'border-bd-active text-fg opacity-100'
                  : 'text-dim opacity-25 hover:border-bd-active hover:text-fg hover:opacity-100',
            ]}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        {/if}
        <LifecycleOverlay {session} {error} {onAction} />
        <SettingsPanel {session} {subtitles} {transcode} openPage={settingsPage} {barMode} onBarMode={(m) => { barMode = m; }} />
        <ComparePanel {session} />
        <QuickActions open={quickOpen} {session} extraActions={extraQuickActions} onClose={() => { quickOpen = false; }} />
      </main>
    </div>
    <div
      data-bar-host
      data-bar-mode={barFloating ? 'float' : 'dock'}
      class={[
        barFloating
          ? 'pointer-events-auto absolute inset-x-2 bottom-2 z-[12] transition-opacity duration-200'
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
        {transcodeLabel}
        onOpenTranscode={transcode ? openTranscodeSettings : undefined}
        {tracks}
        onFeedback={feedback}
        preview={paintPreview}
      />
    </div>
  </div>
  <ShortcutsOverlay {session} {mac} {jump} />
  <NoticeBanner {session} />
  <Toast {session} />
</OverlayRoot>
