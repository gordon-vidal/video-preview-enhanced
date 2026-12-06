<script lang="ts">
  import { Settings } from '@lucide/svelte';
  import Popover from '../../src/primitives/Popover.svelte';
  import { ICON_SIZE } from '../../src/lib/icons';
</script>

<div data-testid="narrow" class="flex h-[300px] w-[480px] items-end justify-end p-1">
  <Popover label="Quality" side="top" align="center">
    {#snippet icon()}<Settings size={ICON_SIZE} />{/snippet}
    <div class="w-[360px]">
      <p>Pick the picture quality for this tab.</p>
      <button type="button">Inside</button>
    </div>
  </Popover>
</div>
