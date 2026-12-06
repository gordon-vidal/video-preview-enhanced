<script lang="ts">
  import { Ellipsis, Settings } from '@lucide/svelte';
  import Menu from '../../src/primitives/Menu.svelte';
  import MenuRow from '../../src/primitives/MenuRow.svelte';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';
  import Popover from '../../src/primitives/Popover.svelte';
  import { ICON_SIZE } from '../../src/lib/icons';

  const rows = Array.from({ length: 24 }, (_, i) => `Row ${i + 1}`);
</script>

<div class="box-border h-[500px] w-[1024px] pt-[100px] pl-[200px]">
  <div data-testid="player" class="vpe-theme-web-light h-[300px] w-[480px]">
    <OverlayRoot class="box-border flex h-full w-full items-end justify-end gap-1 p-1">
      <Menu label="More" align="start">
        {#snippet icon()}<Ellipsis size={ICON_SIZE} />{/snippet}
        {#each rows as row (row)}
          <MenuRow label={row} />
        {/each}
      </Menu>
      <Popover label="Quality">
        {#snippet icon()}<Settings size={ICON_SIZE} />{/snippet}
        <div class="h-[40px] w-[650px]">A child wider than the player.</div>
      </Popover>
    </OverlayRoot>
  </div>
</div>
