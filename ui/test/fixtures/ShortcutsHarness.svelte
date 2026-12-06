<script lang="ts">
  import ShortcutsOverlay from '../../src/features/ShortcutsOverlay.svelte';
  import type { ISessionController } from '../../src/lib/session';
  import type { ShortcutJumps } from '../../src/lib/shortcuts';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';

  interface Props {
    session: ISessionController;
    onStageClick?: () => void;
    onStageWheel?: () => void;
    mac?: boolean;
    jump?: ShortcutJumps;
  }

  let { session, onStageClick, onStageWheel, mac, jump }: Props = $props();
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div data-testid="player" class="vpe-theme-vscode-dark box-border h-[300px] w-[480px] bg-bg"
  onclick={onStageClick} onwheel={onStageWheel}>
  <OverlayRoot class="box-border h-full w-full overflow-hidden">
    <button type="button" data-testid="opener">Shortcuts</button>
    <button type="button" data-testid="behind">Settings</button>
    <ShortcutsOverlay {session} {mac} {jump} />
  </OverlayRoot>
</div>
