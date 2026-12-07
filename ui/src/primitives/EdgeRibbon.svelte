<script lang="ts">
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';

  export type RibbonState = 'hidden' | 'dim' | 'near';

  interface Props {
    label: string;
    title?: string;
    /** Which way the sidebar moves: open slides it out from its edge, close slides it back. */
    direction: 'open' | 'close';
    /** The player edge the sidebar lives on: the ribbon's flat side faces that edge, its curve the stage. */
    side?: 'left' | 'right';
    state?: RibbonState;
    onclick: () => void;
    /** Horizontal placement and stacking only (e.g. left-0 z-rail-tab); the ribbon owns its height and vertical centre. */
    class?: string;
  }

  let { label, title, direction, side = 'left', state = 'dim', onclick, class: className }: Props = $props();

  const pointsRight = $derived((side === 'left') === (direction === 'open'));
</script>

<!-- Height is a share of the stage so open and closed ribbons sit at the same pixel; width follows height. -->
<button
  type="button"
  aria-label={label}
  title={title ?? label}
  data-edge-ribbon={direction}
  data-ribbon-side={side}
  data-ribbon-state={state}
  {onclick}
  class={[
    'group/ribbon vpe-focus-ring absolute top-1/2 box-border flex aspect-[1/6] h-[clamp(124px,32%,220px)] min-w-[26px] max-w-[36px]',
    '-translate-y-1/2 cursor-pointer items-center border border-panel-border bg-surface-float p-0 shadow-low backdrop-blur-[2px]',
    side === 'left'
      ? 'justify-start rounded-[0_100%_100%_0/0_50%_50%_0] border-l-0 pl-[2px]'
      : 'justify-end rounded-[100%_0_0_100%/50%_0_0_50%] border-r-0 pr-[2px]',
    'transition-[opacity,border-color,color] duration-200 ease-out motion-reduce:transition-none focus-visible:opacity-100',
    state === 'hidden' && 'pointer-events-none text-dim opacity-0',
    state === 'dim' && 'text-fg/80 opacity-80 hover:border-bd-active hover:text-fg hover:opacity-100',
    state === 'near' && 'border-bd-active text-fg opacity-100',
    className,
  ]}
>
  <span
    aria-hidden="true"
    class={[
      'flex transition-[opacity,transform] duration-200 ease-out group-hover/ribbon:opacity-100 motion-reduce:transition-none',
      'opacity-100',
      pointsRight
        ? 'group-hover/ribbon:translate-x-px motion-reduce:group-hover/ribbon:translate-x-0'
        : 'group-hover/ribbon:-translate-x-px motion-reduce:group-hover/ribbon:translate-x-0',
    ]}
  >
    {#if pointsRight}<ChevronRight size={18} />{:else}<ChevronLeft size={18} />{/if}
  </span>
</button>
