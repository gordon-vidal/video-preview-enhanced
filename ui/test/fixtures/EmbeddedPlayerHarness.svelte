<script lang="ts">
  import { Ellipsis, Settings } from '@lucide/svelte';
  import Menu from '../../src/primitives/Menu.svelte';
  import MenuRow from '../../src/primitives/MenuRow.svelte';
  import OverlayRoot from '../../src/primitives/OverlayRoot.svelte';
  import Popover from '../../src/primitives/Popover.svelte';
  import { ICON_SIZE } from '../../src/lib/icons';
</script>

<div class="vpe-theme-vscode-dark box-border h-[500px] w-[1024px] pt-[100px] pl-[200px]">
  <div data-testid="player" class="vpe-theme-web-light h-[300px] w-[480px]">
    <OverlayRoot class="box-border flex h-full w-full items-end justify-end gap-1 p-1">
      <Menu label="More" align="start">
        {#snippet icon()}<Ellipsis size={ICON_SIZE} />{/snippet}
        <MenuRow label="Copy the current frame to the clipboard" shortcut="Ctrl+C" />
      </Menu>
      <Popover label="Quality">
        {#snippet icon()}<Settings size={ICON_SIZE} />{/snippet}
        <div class="w-[360px]">Pick the picture quality for this tab.</div>
      </Popover>
    </OverlayRoot>
  </div>
</div>
<div class="vpe-theme-web-light"><span data-testid="probe-light" class="vpe-card"></span></div>
<div class="vpe-theme-vscode-dark"><span data-testid="probe-dark" class="vpe-card"></span></div>
