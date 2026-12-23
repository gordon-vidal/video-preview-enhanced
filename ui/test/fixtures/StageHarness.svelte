<script lang="ts">
  import Stage from '../../src/features/Stage.svelte';
  import type { ClipSurfacePort } from '../../src/lib/clock';
  import type { HostActions, StepSizeControls } from '../../src/lib/host';
  import type { IPagePlatform, ISessionController } from '../../src/lib/session';
  import type { OverlaySource } from '../../src/lib/overlayTrack';
  import type { ReadonlySignal } from '@preact/signals-core';
  import type { ShortcutJumps } from '../../src/lib/shortcuts';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    platform?: Pick<IPagePlatform, 'reportTileSize'> & Partial<Pick<IPagePlatform, 'wheelPolicy'>>;
    actions?: HostActions;
    onAddVideo?: () => void;
    jump?: Pick<ShortcutJumps, 'wheel' | 'wheelShift'>;
    stepSize?: StepSizeControls;
    onTileInfo?: (index: number) => void;
    overlays?: OverlaySource;
    transcodeHeights?: ReadonlySignal<ReadonlyMap<string, number>>;
    width?: number;
    height?: number;
  }

  let { session, surfaces, platform, actions, onAddVideo, jump, stepSize, onTileInfo, overlays, transcodeHeights, width = 480, height = 270 }: Props = $props();
</script>

<div data-testid="stage-box" class="vpe-theme-vscode-dark box-border" style:width="{width}px" style:height="{height}px">
  <Stage {session} {surfaces} {platform} {actions} {onAddVideo} {jump} {stepSize} {onTileInfo} {overlays} {transcodeHeights} />
</div>
