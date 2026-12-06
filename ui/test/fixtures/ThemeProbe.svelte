<script lang="ts">
  let { theme }: { theme: string } = $props();
</script>

<div class={theme}>
  <div data-testid="card" class="vpe-card text-fg">card</div>
  <span data-testid="focus" class="bg-focus"></span>
</div>
