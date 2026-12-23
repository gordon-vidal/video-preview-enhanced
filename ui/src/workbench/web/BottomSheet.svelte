<script lang="ts">
  import type { Snippet } from 'svelte';
  import { SheetDrag } from './touch.svelte';

  interface Props {
    /** Slides in from the right instead of the bottom, for a screen wider than high. */
    side: boolean;
    /** The free height under the picture; the sheet stays inside it. */
    height: number;
    onClose: () => void;
    children: Snippet;
  }

  let { side, height, onClose, children }: Props = $props();

  const drag = new SheetDrag(() => (side ? 'x' : 'y'), () => onClose());
</script>

<div data-sheet={side ? 'side' : 'bottom'} data-dragging={drag.dragging ? '' : undefined}
  style:height={side ? undefined : `${height}px`}
  style:transform={drag.offset ? `translate${side ? 'X' : 'Y'}(${drag.offset}px)` : undefined}
  class="vpe-card web-sheet">
  <button type="button" aria-label="Close sheet (or drag it away)" class="vpe-focus-ring web-sheet-grip" {@attach drag.attach}>
    <span aria-hidden="true"></span>
  </button>
  <div class="web-sheet-body">{@render children()}</div>
</div>
