<script lang="ts">
  import InspectionOverlays from '../../src/features/inspect/InspectionOverlays.svelte';
  import type { ClipSurfacePort } from '../../src/lib/clock';
  import type { InspectionPort } from '../../src/lib/inspect';
  import type { ISessionController } from '../../src/lib/session';

  interface Props {
    inspection: InspectionPort;
    session: ISessionController;
    surfaces: ClipSurfacePort;
    clearBottom?: number;
  }

  let { inspection, session, surfaces, clearBottom = 0 }: Props = $props();
</script>

<div class="vpe-theme-vscode-dark box-border p-[20px]">
  <main data-testid="stage" class="relative box-border h-[360px] w-[640px] overflow-hidden bg-bg">
    <div data-tile data-testid="tile" class="absolute inset-0"></div>
    <InspectionOverlays {inspection} {session} {surfaces} {clearBottom} />
  </main>
</div>
