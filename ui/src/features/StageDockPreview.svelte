<script lang="ts">
  import type { DockSide } from '../lib/session';
  import { dockBoxes } from '../lib/stageLayout';

  interface Props {
    /** The hero ratio the Spotlight keeps on its new edge. */
    hero: number;
    /** The edge the dragged hero shows docked on: the drop edge, else the current one. */
    dock: DockSide;
    /** True while the hero is near an edge it would dock on; the previews fade in. */
    docking: boolean;
  }

  let { hero, dock, docking }: Props = $props();
  const boxes = $derived(dockBoxes(dock, hero));
</script>

<div
  data-dock-strip-preview
  aria-hidden="true"
  style:left="calc({boxes.strip.l}% + 4px)"
  style:top="calc({boxes.strip.t}% + 4px)"
  style:width="calc({boxes.strip.w}% - 8px)"
  style:height="calc({boxes.strip.h}% - 8px)"
  class={[
    'pointer-events-none absolute z-reflow-ghost rounded-btn border border-dashed border-bd-subtle bg-bg/40 transition-[left,top,width,height,opacity] duration-200 ease-out',
    docking ? 'opacity-100' : 'opacity-0',
  ]}
></div>
<div
  data-dock-preview={docking ? dock : undefined}
  aria-hidden="true"
  style:left="calc({boxes.hero.l}% + 4px)"
  style:top="calc({boxes.hero.t}% + 4px)"
  style:width="calc({boxes.hero.w}% - 8px)"
  style:height="calc({boxes.hero.h}% - 8px)"
  class={[
    'pointer-events-none absolute z-reflow-target flex items-center justify-center rounded-btn border-2 border-dashed border-focus bg-fill-subtle transition-[left,top,width,height,opacity] duration-200 ease-out',
    docking ? 'opacity-100' : 'opacity-0',
  ]}
>
  <span class="rounded-btn bg-surface-float px-2 py-0.5 font-sans text-[11px] font-medium text-fg">
    Dock {dock}
  </span>
</div>
