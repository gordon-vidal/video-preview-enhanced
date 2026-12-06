<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import { fromSignal } from '../../src/lib/signal.svelte';

  let { source }: { source: ReadonlySignal<number> } = $props();

  const reader = $derived(fromSignal(source));
  const doubled = $derived(reader.current * 2);
</script>

<output data-testid="value">{reader.current}</output>
<output data-testid="doubled">{doubled}</output>
