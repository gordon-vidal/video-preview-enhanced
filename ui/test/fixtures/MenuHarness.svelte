<script lang="ts">
  import { Ellipsis } from '@lucide/svelte';
  import Menu from '../../src/primitives/Menu.svelte';
  import MenuRow from '../../src/primitives/MenuRow.svelte';
  import { ICON_SIZE } from '../../src/lib/icons';

  let { onPick }: { onPick: (name: string) => void } = $props();

  let loop = $state(true);
</script>

<div class="p-2 pt-[200px]">
  <Menu label="More">
    {#snippet icon()}<Ellipsis size={ICON_SIZE} />{/snippet}
    <MenuRow label="Copy frame" shortcut="Ctrl+C" onSelect={() => onPick('copy')} />
    <MenuRow label="Loop" shortcut="L" checked={loop} onSelect={() => { loop = !loop; onPick('loop'); }} />
    <MenuRow label="Disabled" disabled onSelect={() => onPick('disabled')} />
  </Menu>
</div>
