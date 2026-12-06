<script lang="ts">
  import Stage from '../../src/features/Stage.svelte';
  import type { ClipSurfacePort } from '../../src/lib/clock';
  import type { IPagePlatform, ISessionController } from '../../src/lib/session';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
    platform?: Pick<IPagePlatform, 'reportTileSize'>;
  }

  let { session, surfaces, platform }: Props = $props();
</script>

<div data-testid="stage-box" class="vpe-theme-vscode-dark box-border h-[270px] w-[480px]">
  <Stage {session} {surfaces} {platform} />
</div>
