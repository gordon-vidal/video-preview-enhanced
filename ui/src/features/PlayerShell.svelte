<script lang="ts">
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import type { ClipSurfacePort } from '../lib/clock';
  import type { ClipId } from '../lib/session';
  import type { FolderRailSource } from '../lib/folder';
  import type { IPagePlatform, ISessionController } from '../lib/session';
  import type { ShortcutJumps } from '../lib/shortcuts';
  import { fromSignal } from '../lib/signal.svelte';
  import type { SubtitleControls } from '../lib/subtitles';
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
    error?: LifecycleError | null;
    onAction?: (id: string) => void;
    mac?: boolean;
    jump?: ShortcutJumps;
    extraQuickActions?: readonly QuickActionItem[];
    extraTools?: readonly SidebarToolAction[];
  }

  let { session, surfaces, platform, folder, subtitles, error = null, onAction, mac, jump, extraQuickActions, extraTools }: Props = $props();

  const chrome = $derived(fromSignal(session.chrome));
  const railOpen = $derived(session.capabilities.folderRail && chrome.current.rail.available && chrome.current.rail.open);
  const canSidebar = $derived(session.capabilities.folderRail && chrome.current.rail.available);

  const layout = $derived(fromSignal(session.layout));
  const clockId = $derived(layout.current.clockId);

  let quickOpen = $state(false);
  let speedPinned = $state(false);

  function toggleSpeedPin(): void {
    speedPinned = !speedPinned;
    feedback(speedPinned ? 'Speed pinned to bar' : 'Speed unpinned');
  }

  function paintPreview(target: HTMLCanvasElement, seconds: number): boolean {
    const id = clockId;
    if (!id) return false;
    if (surfaces.drawPreview) return surfaces.drawPreview(target, id, seconds);
    const live = surfaces.canvasOf(id);
    const ctx = target.getContext('2d');
    if (!live || !ctx || !live.width || !live.height) return false;
    ctx.drawImage(live, 0, 0, target.width, target.height);
    return true;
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
  <div data-player-shell class="flex size-full min-h-0 min-w-0">
    <FolderRail {session} {folder} showTools={true} {extraTools} onFeedback={feedback} />
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <main aria-label="Video" class="relative min-h-0 min-w-0 flex-1">
        <Stage {session} {surfaces} {platform} />
        {#if canSidebar && !railOpen}
          <button
            type="button"
            aria-label="Open tools and folder sidebar"
            title="Tools & Folder"
            onclick={() => session.execute({ type: 'toggleRail' })}
            class="vpe-card vpe-focus-ring absolute top-1/2 left-0 z-[6] flex h-[84px] w-[20px] -translate-y-1/2 cursor-pointer items-center justify-center rounded-l-none rounded-r-card border-l-0 p-0 text-dim opacity-65 shadow-low transition-opacity duration-150 hover:border-bd-active hover:text-fg hover:opacity-100"
          >
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        {/if}
        <LifecycleOverlay {session} {error} {onAction} />
        <SettingsPanel {session} {subtitles} {speedPinned} onToggleSpeedPin={toggleSpeedPin} />
        <ComparePanel {session} />
        <QuickActions open={quickOpen} {session} extraActions={extraQuickActions} onClose={() => { quickOpen = false; }} />
      </main>
      <PlayerBar
        {session}
        clock={surfaces.clock}
        sidebarOpen={railOpen}
        {speedPinned}
        onToggleSpeedPin={toggleSpeedPin}
        onToggleSidebar={canSidebar ? () => session.execute({ type: 'toggleRail' }) : undefined}
        onFeedback={feedback}
        preview={paintPreview}
      />
    </div>
  </div>
  <ShortcutsOverlay {session} {mac} {jump} />
  <NoticeBanner {session} />
  <Toast {session} />
</OverlayRoot>
