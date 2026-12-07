<script lang="ts">
  import ComparePanel from '../../src/features/ComparePanel.svelte';
  import LifecycleOverlay, { type LifecycleError } from '../../src/features/LifecycleOverlay.svelte';
  import NoticeBanner from '../../src/features/NoticeBanner.svelte';
  import SettingsPanel from '../../src/features/SettingsPanel.svelte';
  import Toast from '../../src/features/Toast.svelte';
  import type { QualityControls } from '../../src/lib/quality';
  import type { ISessionController } from '../../src/lib/session';
  import type { SubtitleControls } from '../../src/lib/subtitles';
  import type { TranscodeControls } from '../../src/lib/transcode';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';
  import Popover from '../../src/primitives/Popover.svelte';

  interface Props {
    session: ISessionController;
    subtitles?: SubtitleControls;
    transcode?: TranscodeControls;
    quality?: QualityControls;
    error?: LifecycleError | null;
    onAction?: (id: string) => void;
    theme?: string;
    mainAction?: boolean;
    height?: 300 | 180;
    withPopover?: boolean;
  }

  let {
    session, subtitles, transcode, quality, error = null, onAction, theme = 'vpe-theme-vscode-dark', mainAction, height = 300,
    withPopover = false,
  }: Props = $props();

  const HEIGHTS = { 300: 'h-[300px]', 180: 'h-[180px]' } as const;
</script>

<div class="vpe-theme-web-light box-border p-[20px]">
  <div data-testid="player" class={[theme, HEIGHTS[height], 'box-border w-[480px] bg-bg']}>
    <OverlayRoot class="box-border h-full w-full overflow-hidden">
      <button type="button" data-testid="play">Play</button>
      {#if withPopover}
        <div class="absolute bottom-1 left-1">
          <Popover label="Volume">
            {#snippet icon()}V{/snippet}
            <div>Volume level</div>
          </Popover>
        </div>
      {/if}
      <NoticeBanner {session} {mainAction} />
      <Toast {session} />
      <LifecycleOverlay {session} {error} {onAction} status="Opening clip-0.mp4" />
      <SettingsPanel {session} {subtitles} {transcode} {quality} />
      <ComparePanel {session} />
    </OverlayRoot>
  </div>
</div>
