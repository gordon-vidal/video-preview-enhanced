<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
  import { SvelteMap } from 'svelte/reactivity';
  import type { Attachment } from 'svelte/attachments';
  import SeekBar, { type SeekPreview } from '../../features/SeekBar.svelte';
  import TransportGroup from '../../features/TransportGroup.svelte';
  import type { PlaybackClockSnapshot } from '../../lib/clock';
  import { ICON_SIZE } from '../../lib/icons';
  import type { ISessionController } from '../../lib/session';
  import { fromSignal } from '../../lib/signal.svelte';
  import IconButton from '../../primitives/IconButton.svelte';
  import { planBar } from './barPlan';
  import { TOUCH_CONTROLS, UPPER_ROW, type TouchControlId, type TouchControls } from './controls.svelte';
  import TouchControl from './TouchControl.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    controls: TouchControls;
    preview: SeekPreview;
    /** The controls that found no room: the sheet shows them. */
    onOverflow: (ids: readonly TouchControlId[]) => void;
  }

  let { session, clock, controls, preview, onOverflow }: Props = $props();

  const GAP = 2;
  const UNMEASURED = 44;

  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));
  // A control keeps its last measured width while it sits in the sheet, so the plan never flips back and forth.
  const widths = new SvelteMap<TouchControlId | 'transport' | 'menu', number>();
  let room = $state(0);

  const wanted = $derived(TOUCH_CONTROLS.filter((id) => id !== 'zoom' || layout.current.picture.zoomed));
  const plan = $derived(planBar(
    room,
    (widths.get('transport') ?? 3 * UNMEASURED) + GAP + (widths.get('menu') ?? UNMEASURED),
    GAP,
    wanted.map((id) => ({ id, width: widths.get(id) ?? UNMEASURED, upper: UPPER_ROW.has(id) })),
  ));
  const overflow = $derived(plan.more.join());

  $effect(() => {
    void overflow;
    onOverflow(plan.more);
  });

  function measured(id: TouchControlId | 'transport' | 'menu'): Attachment<HTMLElement> {
    return (el) => {
      const read = (): void => {
        const width = Math.ceil(el.getBoundingClientRect().width);
        if (width && widths.get(id) !== width) widths.set(id, width);
      };
      const observer = new ResizeObserver(read);
      observer.observe(el);
      return () => observer.disconnect();
    };
  }
</script>

{#snippet item(id: TouchControlId)}
  <span class="web-bar-item" data-control={id} {@attach measured(id)}><TouchControl {id} {session} {clock} {controls} /></span>
{/snippet}

<div data-touch-bar data-rows={plan.oneRow ? 1 : 2} class="web-bar">
  <div class="web-bar-measure" bind:clientWidth={room}></div>
  {#if plan.upper.length}
    <div class="web-bar-row">
      {#each plan.upper as id, i (id)}
        {#if i === 1}<span class="web-spacer"></span>{/if}
        {@render item(id)}
      {/each}
    </div>
  {/if}
  <SeekBar {session} {clock} {preview} />
  <div class="web-bar-row">
    <span class="web-bar-item" data-control="transport" {@attach measured('transport')}>
      <TransportGroup {session} {clock} stepSize={controls.steps} onFeedback={controls.feedback} />
    </span>
    {#each plan.lower as id, i (id)}
      {#if i === (plan.oneRow ? 1 : 0)}<span class="web-spacer"></span>{/if}
      {@render item(id)}
    {/each}
    {#if !plan.lower.length}<span class="web-spacer"></span>{/if}
    <span class="web-bar-item" data-control="menu" {@attach measured('menu')}>
      <IconButton label="Settings and tools" pressed={chrome.current.panel !== null}
        onclick={() => session.execute(chrome.current.panel ? { type: 'closePanel' } : { type: 'openPanel', panel: 'settings' })}>
        <SlidersHorizontal size={ICON_SIZE} />
      </IconButton>
    </span>
  </div>
</div>
