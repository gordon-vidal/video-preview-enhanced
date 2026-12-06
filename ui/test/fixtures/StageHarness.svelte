<script lang="ts">
  import Stage from '../../src/features/Stage.svelte';
  import type { ClipSurfacePort } from '../../src/lib/clock';
  import type { ISessionController } from '../../src/lib/session';

  interface Props {
    session: ISessionController;
    surfaces: ClipSurfacePort;
  }

  let { session, surfaces }: Props = $props();
</script>

<div class="vpe-theme-vscode-dark box-border h-[270px] w-[480px]">
  <Stage {session} {surfaces} />
</div>
