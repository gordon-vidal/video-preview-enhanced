<script lang="ts">
  import ChevronsLeftRight from '@lucide/svelte/icons/chevrons-left-right';
  import { PointerDrag } from '../lib/drag';
  import { keepKeysLocal } from '../lib/keys';
  import type { ISessionController } from '../lib/session';
  import { SPLIT_PAGE, SPLIT_STEP } from '../lib/stageLayout';

  interface Props {
    session: ISessionController;
    /** The stage the divider wipes across; the pointer's place in it is the split. */
    stage: HTMLElement | undefined;
    /** The session's split, 0..1. */
    split: number;
  }

  let { session, stage, split }: Props = $props();
  const splitPct = $derived(Math.round(split * 100));

  const wipe = new PointerDrag((event) => {
    const box = stage?.getBoundingClientRect();
    if (!box?.width) return;
    setSplit((event.clientX - box.left) / box.width);
  });
  const keepDividerKeys = keepKeysLocal(['ArrowLeft', 'ArrowRight', 'Home', 'End', ' ', 'Enter']);

  function setSplit(ratio: number): void {
    session.execute({ type: 'setSplit', ratio: Math.min(1, Math.max(0, ratio)) });
  }

  function onDividerKey(event: KeyboardEvent): void {
    keepDividerKeys(event);
    const step = event.shiftKey ? SPLIT_PAGE : SPLIT_STEP;
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = split - step;
    else if (event.key === 'ArrowRight') next = split + step;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = 1;
    if (next === null) return;
    event.preventDefault();
    setSplit(Math.round(next * 100) / 100);
  }

  const stop = (event: Event): void => event.stopPropagation();
</script>

<!-- A focusable separator is a widget (WAI-ARIA window splitter); Svelte's a11y table does not know that. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  role="separator"
  tabindex="0"
  aria-label="Split position"
  aria-orientation="vertical"
  aria-valuemin={0}
  aria-valuemax={100}
  aria-valuenow={splitPct}
  aria-valuetext="A {splitPct}%, B {100 - splitPct}%"
  title="Drag, or ← → (Shift: 10 %), Home / End"
  data-split-divider
  {@attach wipe.attach}
  onclick={stop}
  ondblclick={stop}
  onwheel={stop}
  onkeydown={onDividerKey}
  class={[
    'vpe-focus-ring absolute top-0 bottom-0 left-[calc(var(--vpe-wipe)*100%)] z-divider flex w-[13px] -translate-x-1/2',
    'cursor-ew-resize touch-none justify-center outline-none',
  ]}
>
  <span aria-hidden="true" class="h-full w-px bg-fg shadow-low"></span>
  <span aria-hidden="true" data-split-knob
    class="vpe-card absolute top-1/2 left-1/2 flex size-[24px] -translate-1/2 items-center justify-center rounded-full text-fg shadow-low [&_svg]:size-3.5">
    <ChevronsLeftRight size={14} />
  </span>
</div>
