<script lang="ts">
  import Clock from '@lucide/svelte/icons/clock';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import Minimize2 from '@lucide/svelte/icons/minimize-2';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import X from '@lucide/svelte/icons/x';
  import { ICON_SIZE } from '../lib/icons';
  import { keepKeysLocal } from '../lib/keys';
  import { describeOffset, formatOffset } from '../lib/offset';
  import type { ISessionController, TileView } from '../lib/session';
  import IconButton from '../primitives/IconButton.svelte';

  interface Props {
    session: ISessionController;
    tile: TileView;
    /** Tiles on the stage: with more than two, Remove asks once before it removes. */
    count?: number;
    syncMode: boolean;
    /** Split Wipe puts A's pill on the left and B's on the right, with no tile actions. */
    side?: 'L' | 'R' | null;
  }

  let { session, tile, count = 2, syncMode, side = null }: Props = $props();

  const MINI = 'size-[17px] min-w-0 rounded-full p-0 [&_svg]:size-2.5';
  const keepActivation = keepKeysLocal([' ', 'Enter']);
  const stop = (event: Event): void => event.stopPropagation();

  const k = $derived(tile.letter);
  const offsetText = $derived(formatOffset(tile.offset));
  const right = $derived(side === 'R');
  const confirming = $derived(count > 2 && tile.removeConfirm);

  function onRemove(): void {
    if (count > 2 && !tile.removeConfirm) session.execute({ type: 'setRemoveConfirm', clipId: tile.clipId });
    else session.execute({ type: 'removeClip', clipId: tile.clipId });
  }
</script>

{#if side === null}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div
    data-tile-actions
    onclick={stop}
    ondblclick={stop}
    onpointerdown={stop}
    onpointerup={stop}
    onmousedown={stop}
    onmouseup={stop}
    onwheel={stop}
    class={[
      'vpe-card absolute top-1 right-1 z-[3] flex items-center gap-[1px] rounded-full p-[2px] shadow-low transition-opacity duration-150',
      confirming
        ? 'opacity-100'
        : 'opacity-20 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100',
    ]}
  >
    <IconButton label={tile.isSpotlight ? `Back to grid ${k}` : `Spotlight ${k}`} pressed={tile.isSpotlight}
      class="h-[20px] min-w-[20px] rounded-full px-0.5 [&_svg]:size-3" onkeydown={keepActivation}
      onclick={() => session.execute({ type: 'toggleEnlarge', clipId: tile.clipId })}>
      {#if tile.isSpotlight}<Minimize2 size={12} />{:else}<Maximize2 size={12} />{/if}
    </IconButton>
    <IconButton
      label={confirming ? `Confirm remove ${tile.name} from Compare` : `Remove ${k} from compare`}
      title={confirming ? 'Click again to remove' : count > 2 ? 'Remove from compare' : 'Remove from compare (back to one video)'}
      data-remove-confirm={confirming ? '' : undefined}
      class={['h-[20px] min-w-[20px] rounded-full px-0.5 [&_svg]:size-3', confirming && 'border-warning px-1.5 text-[10px] text-warning']}
      onkeydown={keepActivation} onclick={onRemove}>
      {#if confirming}<span>Remove?</span>{:else}<X size={12} />{/if}
    </IconButton>
  </div>
{/if}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  data-tile-pill={tile.clipId}
  onclick={stop}
  ondblclick={stop}
  onpointerdown={stop}
  onpointerup={stop}
  onmousedown={stop}
  onmouseup={stop}
  onwheel={stop}
  class={[
    'absolute bottom-1 z-[3] flex max-w-[calc(100%-8px)] flex-col gap-1',
    right ? 'right-1 items-end' : 'left-1 items-start',
  ]}
>
  {#if syncMode}
    <div role="group" aria-label="Offset of {k}" data-tile-offset
      class="vpe-card flex h-[20px] items-center gap-[2px] rounded-full px-[2px] font-sans text-[11px] shadow-low">
      <IconButton label="{k} earlier" class={MINI} onkeydown={keepActivation}
        onclick={() => session.execute({ type: 'nudgeOffset', clipId: tile.clipId, direction: -1 })}>
        <span aria-hidden="true">&minus;</span>
      </IconButton>
      <output aria-label="Offset of {k}: {describeOffset(tile.offset)}" class="min-w-[5ch] text-center font-mono tabular-nums">{offsetText}</output>
      <IconButton label="{k} later" class={MINI} onkeydown={keepActivation}
        onclick={() => session.execute({ type: 'nudgeOffset', clipId: tile.clipId, direction: 1 })}>
        <span aria-hidden="true">+</span>
      </IconButton>
      <IconButton label="Reset offset of {k}" class={MINI} disabled={!tile.offset.value} onkeydown={keepActivation}
        onclick={() => session.execute({ type: 'resetOffset', clipId: tile.clipId })}>
        <RotateCcw size={ICON_SIZE} />
      </IconButton>
    </div>
  {/if}
  <div class="vpe-card flex h-[20px] max-w-full min-w-0 items-center gap-1 rounded-full px-1.5 font-sans text-[11px] shadow-low">
    <span aria-hidden="true" class="shrink-0 text-[9.5px] font-semibold">{k}</span>
    <span class="min-w-0 truncate" title={tile.name}>{tile.name}</span>
    {#if tile.isClock}
      <span role="img" aria-label="{k} sets the clock" title="Sets the clock" class="flex shrink-0 [&_svg]:size-2.5"><Clock size={10} /></span>
    {/if}
    {#if tile.isSound}
      <span role="img" aria-label="Sound from {k}" title="Sound from {k}" class="flex shrink-0 [&_svg]:size-2.5"><Volume2 size={10} /></span>
    {/if}
  </div>
</div>
