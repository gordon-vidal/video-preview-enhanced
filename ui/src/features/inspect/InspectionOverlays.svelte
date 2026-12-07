<script lang="ts">
  import type { ClipSurfacePort } from '../../lib/clock';
  import type { InspectionPort } from '../../lib/inspect';
  import type { ISessionController } from '../../lib/session';
  import { fromSignal } from '../../lib/signal.svelte';
  import PixelOverlay from './PixelOverlay.svelte';
  import ScopesCard from './ScopesCard.svelte';
  import StatsCard from './StatsCard.svelte';

  interface Props {
    inspection: InspectionPort;
    session: ISessionController;
    surfaces: ClipSurfacePort;
    /** Px the floating bar covers at the bottom of the stage. */
    clearBottom?: number;
  }

  let { inspection, session, surfaces, clearBottom = 0 }: Props = $props();

  const view = $derived(fromSignal(inspection.state));
  const statsText = $derived(fromSignal(inspection.statsText));
  const layout = $derived(fromSignal(session.layout));
  const st = $derived(view.current);
</script>

<div data-inspection-overlays class="pointer-events-none absolute inset-0 z-inspect">
  {#if st.scopes}
    <ScopesCard {inspection} {surfaces} clockId={layout.current.clockId} mode={st.scopes} />
  {/if}
  {#if st.stats}
    <StatsCard text={statsText.current} {clearBottom} />
  {/if}
  {#if st.inspector && !st.multi}
    <PixelOverlay {inspection} mode={st.inspector} layoutKey={layout.current} />
  {/if}
</div>
