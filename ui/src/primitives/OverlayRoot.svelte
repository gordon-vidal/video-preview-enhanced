<script lang="ts">
  import type { Snippet } from 'svelte';
  import { provideOverlayHost } from '../lib/overlay';

  interface Props {
    children: Snippet;
    class?: string;
  }

  let { children, class: className }: Props = $props();

  let root = $state<HTMLElement>();
  let layer = $state<HTMLElement>();

  provideOverlayHost({
    get portalTarget() {
      return layer;
    },
    get collisionBoundary() {
      return root;
    },
  });
</script>

<div bind:this={root} data-vpe-overlay-root class={['relative', className]}>
  {@render children()}
  <div bind:this={layer} data-vpe-overlay-layer class="contents"></div>
</div>
