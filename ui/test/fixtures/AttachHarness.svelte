<script lang="ts">
  import { POINTER_SHIELD, stopEvents } from '../../src/lib/attach';

  interface Props {
    onInner: () => void;
    onOuter: () => void;
    show?: boolean;
  }

  let { onInner, onOuter, show = true }: Props = $props();
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div data-testid="outer" onclick={onOuter} onpointerdown={onOuter}>
  {#if show}
    <div data-testid="card" {@attach stopEvents(...POINTER_SHIELD)}>
      <button type="button" onclick={onInner}>Inside</button>
    </div>
  {/if}
</div>
