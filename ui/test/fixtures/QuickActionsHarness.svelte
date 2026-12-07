<script lang="ts">
  import QuickActions from '../../src/features/QuickActions.svelte';
  import type { ISessionController } from '../../src/lib/session';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';

  interface Props {
    session: ISessionController;
    open?: boolean;
    onStageClick?: () => void;
  }

  let { session, open = $bindable(true), onStageClick }: Props = $props();
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div data-testid="player" class="vpe-theme-vscode-dark box-border h-[300px] w-[480px] bg-bg" onclick={onStageClick}>
  <OverlayRoot class="box-border h-full w-full overflow-hidden">
    <button type="button" data-testid="opener" onclick={() => { open = true; }}>Palette</button>
    <QuickActions {open} {session} onClose={() => { open = false; }} />
  </OverlayRoot>
</div>
