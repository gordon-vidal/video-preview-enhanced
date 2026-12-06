<script lang="ts">
  import ShortcutsOverlay from '../../src/features/ShortcutsOverlay.svelte';
  import type { ISessionController } from '../../src/lib/session';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';

  interface Props {
    session: ISessionController;
    onStageClick?: () => void;
    onStageWheel?: () => void;
  }

  let { session, onStageClick, onStageWheel }: Props = $props();
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div data-testid="player" class="vpe-theme-vscode-dark box-border h-[300px] w-[480px] bg-bg"
  onclick={onStageClick} onwheel={onStageWheel}>
  <OverlayRoot class="box-border h-full w-full overflow-hidden">
    <button type="button" data-testid="opener">Shortcuts</button>
    <ShortcutsOverlay {session} />
  </OverlayRoot>
</div>
