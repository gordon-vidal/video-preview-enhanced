<script lang="ts">
  import ContextMenu from '../../src/primitives/ContextMenu.svelte';
  import MenuRow from '../../src/primitives/MenuRow.svelte';

  let { disabled = false, onOuter }: { disabled?: boolean; onOuter: () => void } = $props();
</script>

<div data-testid="outer" role="presentation" oncontextmenu={onOuter} class="p-2">
  <ContextMenu label="Seek bar" {disabled}>
    {#snippet menu()}
      <MenuRow label="Set A" onSelect={() => {}} />
    {/snippet}
    <div data-testid="inner" class="h-8 w-40">Seek</div>
  </ContextMenu>
</div>
