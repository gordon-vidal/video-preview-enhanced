<script lang="ts">
  import { Play } from '@lucide/svelte';
  import IconButton from '../../src/primitives/IconButton.svelte';
  import { ICON_SIZE } from '../../src/lib/icons';

  let { pressed, dot = false }: { pressed?: boolean; dot?: boolean } = $props();
</script>

<div class="flex items-center gap-1 p-2">
  <IconButton label="Play" {pressed} {dot}><Play size={ICON_SIZE} /></IconButton>
  <span data-testid="probe-hover" class="bg-hover"></span>
  <span data-testid="probe-focus" class="bg-focus"></span>
  <span data-testid="probe-divider" class="border border-divider"></span>
</div>
