<script lang="ts">
  import type { ClipSurfacePort } from '../lib/clock';
  import type { FolderRailSource } from '../lib/folder';
  import type { IPagePlatform, ISessionController } from '../lib/session';
  import type { ShortcutJumps } from '../lib/shortcuts';
  import type { SubtitleControls } from '../lib/subtitles';
  import OverlayRoot from '../primitives/OverlayRoot.svelte';
  import ComparePanel from './ComparePanel.svelte';
  import FolderRail from './FolderRail.svelte';
  import LifecycleOverlay, { type LifecycleError } from './LifecycleOverlay.svelte';
  import NoticeBanner from './NoticeBanner.svelte';
  import PlayerBar from './PlayerBar.svelte';
  import SettingsPanel from './SettingsPanel.svelte';
  import ShortcutsOverlay from './ShortcutsOverlay.svelte';
  import Stage from './Stage.svelte';
  import Toast from './Toast.svelte';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
    folder?: FolderRailSource;
    subtitles?: SubtitleControls;
    error?: LifecycleError | null;
    onAction?: (id: string) => void;
    mac?: boolean;
    jump?: ShortcutJumps;
  }

  let { session, surfaces, platform, folder, subtitles, error = null, onAction, mac, jump }: Props = $props();
</script>

<OverlayRoot class="box-border flex size-full min-h-0 min-w-0 bg-bg font-sans text-fg">
  <div data-player-shell class="flex size-full min-h-0 min-w-0">
    <FolderRail {session} {folder} />
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <main aria-label="Video" class="relative min-h-0 min-w-0 flex-1">
        <Stage {session} {surfaces} {platform} />
        <LifecycleOverlay {session} {error} {onAction} />
        <SettingsPanel {session} {subtitles} />
        <ComparePanel {session} />
      </main>
      <PlayerBar {session} clock={surfaces.clock} />
    </div>
  </div>
  <ShortcutsOverlay {session} {mac} {jump} />
  <NoticeBanner {session} />
  <Toast {session} />
</OverlayRoot>
