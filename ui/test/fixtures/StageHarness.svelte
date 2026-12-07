<script lang="ts">
  import Stage from '../../src/features/Stage.svelte';
  import type { ClipSurfacePort } from '../../src/lib/clock';
  import type { HostActions } from '../../src/lib/host';
  import type { IPagePlatform, ISessionController } from '../../src/lib/session';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
    actions?: HostActions;
    onAddVideo?: () => void;
  }

  let { session, surfaces, platform, actions, onAddVideo }: Props = $props();
</script>

<div data-testid="stage-box" class="vpe-theme-vscode-dark box-border h-[270px] w-[480px]">
  <Stage {session} {surfaces} {platform} {actions} {onAddVideo} />
</div>
