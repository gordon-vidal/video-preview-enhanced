<script lang="ts">
  import ComparePanel from '../../src/features/ComparePanel.svelte';
  import LifecycleOverlay, { type LifecycleError } from '../../src/features/LifecycleOverlay.svelte';
  import NoticeBanner from '../../src/features/NoticeBanner.svelte';
  import SettingsPanel from '../../src/features/SettingsPanel.svelte';
  import Toast from '../../src/features/Toast.svelte';
  import type { ISessionController } from '../../src/lib/session';
  import type { SubtitleControls } from '../../src/lib/subtitles';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';

  interface Props {
    session: ISessionController;
    subtitles?: SubtitleControls;
    error?: LifecycleError | null;
    onAction?: (id: string) => void;
    theme?: string;
    mainAction?: boolean;
    height?: 300 | 180;
  }

  let {
    session, subtitles, error = null, onAction, theme = 'vpe-theme-vscode-dark', mainAction, height = 300,
  }: Props = $props();

  const HEIGHTS = { 300: 'h-[300px]', 180: 'h-[180px]' } as const;
</script>

<div class="vpe-theme-web-light box-border p-[20px]">
  <div data-testid="player" class={[theme, HEIGHTS[height], 'box-border w-[480px] bg-bg']}>
    <OverlayRoot class="box-border h-full w-full overflow-hidden">
      <button type="button" data-testid="play">Play</button>
      <NoticeBanner {session} {mainAction} />
      <Toast {session} />
      <LifecycleOverlay {session} {error} {onAction} status="Opening clip-0.mp4" />
      <SettingsPanel {session} {subtitles} />
      <ComparePanel {session} />
    </OverlayRoot>
  </div>
</div>
