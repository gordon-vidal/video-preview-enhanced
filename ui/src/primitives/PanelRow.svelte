<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    label: string;
    children: Snippet;
  }

  let { label, children }: Props = $props();
</script>

<div class="flex min-h-[30px] min-w-0 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
  <span class="truncate">{label}</span>
  {@render children()}
</div>
