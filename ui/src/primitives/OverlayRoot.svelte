<script lang="ts">
  import type { Snippet } from 'svelte';
  import { ownsPlayerKey, ownsPlayerWheel } from '../lib/inputRouter';
  import { provideOverlayHost } from '../lib/overlay';

  interface Props {
    children: Snippet;
    class?: string;
  }

  let { children, class: className }: Props = $props();

  let root = $state<HTMLElement>();
  let layer = $state<HTMLElement>();
  let messages = $state<HTMLElement>();

  // Svelte-delegated handler so child Svelte onkeydown handlers run first, then local control keys stop before document hotkeys.
  function onOverlayKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') return;
    if (ownsPlayerKey(event, root?.ownerDocument.defaultView ?? window)) event.stopPropagation();
  }

  function onOverlayWheel(event: WheelEvent): void {
    if (ownsPlayerWheel(event)) event.stopPropagation();
  }

  provideOverlayHost({
    get portalTarget() {
      return layer;
    },
    get collisionBoundary() {
      return root;
    },
    get messageStack() {
      return messages;
    },
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  bind:this={root}
  data-vpe-overlay-root
  onkeydown={onOverlayKeyDown}
  onwheel={onOverlayWheel}
  class={['relative', className]}
>
  {@render children()}
  <!-- z 12: the toast's Compare level, above tile controls; the notice shares it now that they cannot overlap. -->
  <div
    bind:this={messages}
    data-vpe-message-stack
    class={[
      'pointer-events-none absolute top-2 left-1/2 z-[12] box-border flex max-h-[calc(100%-16px)] w-max',
      'max-w-[min(32em,calc(100%-16px))] -translate-x-1/2 flex-col items-center gap-2 overflow-hidden',
    ]}
  ></div>
  <div bind:this={layer} data-vpe-overlay-layer class="contents"></div>
</div>
