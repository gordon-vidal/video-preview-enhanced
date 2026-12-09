<script lang="ts">
  import Stage from '../../src/features/Stage.svelte';
  import type { ClipSurfacePort } from '../../src/lib/clock';
  import type { HostActions, StepSizeControls } from '../../src/lib/host';
  import type { IPagePlatform, ISessionController } from '../../src/lib/session';
  import type { ShortcutJumps } from '../../src/lib/shortcuts';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
    actions?: HostActions;
    onAddVideo?: () => void;
    jump?: Pick<ShortcutJumps, 'wheel' | 'wheelShift'>;
    stepSize?: StepSizeControls;
    onTileInfo?: (index: number) => void;
    width?: 360 | 480;
  }

  let { session, surfaces, platform, actions, onAddVideo, jump, stepSize, onTileInfo, width = 480 }: Props = $props();

  const WIDTHS = { 360: 'w-[360px]', 480: 'w-[480px]' } as const;
</script>

<div data-testid="stage-box" class={['vpe-theme-vscode-dark box-border h-[270px]', WIDTHS[width]]}>
  <Stage {session} {surfaces} {platform} {actions} {onAddVideo} {jump} {stepSize} {onTileInfo} />
</div>
