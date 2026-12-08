<script lang="ts">
  import { PointerDrag } from '../lib/drag';
  import { ARROW_KEYS, EDGE_KEYS, keepKeysLocal } from '../lib/keys';
  import type { DockSide, ISessionController } from '../lib/session';
  import { HERO_MAX, HERO_MIN, SPLIT_PAGE, SPLIT_STEP } from '../lib/stageLayout';

  interface Props {
    session: ISessionController;
    /** The stage the Spotlight fills; the pointer's distance from the docked edge is the hero ratio. */
    stage: HTMLElement | undefined;
    /** The session's hero ratio, clamped to HERO_MIN..HERO_MAX. */
    hero: number;
    dock: DockSide;
  }

  let { session, stage, hero, dock }: Props = $props();

  const PLACE: Readonly<Record<DockSide, string>> = {
    top: 'inset-x-0 top-[calc(var(--vpe-hero)*100%)] h-[9px] -translate-y-1/2 cursor-ns-resize',
    bottom: 'inset-x-0 top-[calc((1_-_var(--vpe-hero))*100%)] h-[9px] -translate-y-1/2 cursor-ns-resize',
    left: 'inset-y-0 left-[calc(var(--vpe-hero)*100%)] w-[9px] -translate-x-1/2 cursor-ew-resize',
    right: 'inset-y-0 left-[calc((1_-_var(--vpe-hero))*100%)] w-[9px] -translate-x-1/2 cursor-ew-resize',
  };
  const GROW: Readonly<Record<DockSide, { grow: string; shrink: string }>> = {
    top: { grow: 'ArrowDown', shrink: 'ArrowUp' },
    bottom: { grow: 'ArrowUp', shrink: 'ArrowDown' },
    left: { grow: 'ArrowRight', shrink: 'ArrowLeft' },
    right: { grow: 'ArrowLeft', shrink: 'ArrowRight' },
  };

  const sideways = $derived(dock === 'left' || dock === 'right');
  const heroPct = $derived(Math.round(hero * 100));

  const heroDrag = new PointerDrag((event) => {
    const box = stage?.getBoundingClientRect();
    if (!box?.width || !box.height) return;
    const ratio = {
      top: (event.clientY - box.top) / box.height,
      bottom: (box.bottom - event.clientY) / box.height,
      left: (event.clientX - box.left) / box.width,
      right: (box.right - event.clientX) / box.width,
    }[dock];
    setHero(ratio);
  });
  const keepHeroKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ' ', 'Enter']);

  function setHero(ratio: number): void {
    session.execute({ type: 'setHeroRatio', ratio: Math.min(HERO_MAX, Math.max(HERO_MIN, ratio)) });
  }

  function onHeroKey(event: KeyboardEvent): void {
    keepHeroKeys(event);
    const step = event.shiftKey ? SPLIT_PAGE : SPLIT_STEP;
    const { grow, shrink } = GROW[dock];
    let next: number | null = null;
    if (event.key === grow) next = hero + step;
    else if (event.key === shrink) next = hero - step;
    else if (event.key === 'Home') next = HERO_MIN;
    else if (event.key === 'End') next = HERO_MAX;
    if (next === null) return;
    event.preventDefault();
    setHero(Math.round(next * 100) / 100);
  }

  const stop = (event: Event): void => event.stopPropagation();
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  role="separator"
  tabindex="0"
  aria-label="Spotlight size"
  aria-orientation={sideways ? 'vertical' : 'horizontal'}
  aria-valuemin={HERO_MIN * 100}
  aria-valuemax={HERO_MAX * 100}
  aria-valuenow={heroPct}
  aria-valuetext="Spotlight {heroPct}%"
  title="Drag, or the arrow keys (Shift: 10 %), Home / End"
  data-hero-divider={dock}
  {@attach heroDrag.attach}
  onclick={stop}
  ondblclick={stop}
  onwheel={stop}
  onkeydown={onHeroKey}
  class={[
    'group vpe-focus-ring absolute z-divider flex touch-none items-center justify-center outline-none',
    PLACE[dock],
  ]}
>
  <span aria-hidden="true" class={[
    'bg-fg opacity-0 shadow-low group-hover:opacity-60 group-focus-visible:opacity-100',
    sideways ? 'h-full w-px' : 'h-px w-full',
  ]}></span>
</div>
