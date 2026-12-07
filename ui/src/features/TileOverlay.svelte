<script lang="ts">
  import ArrowUpLeft from '@lucide/svelte/icons/arrow-up-left';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import Minimize2 from '@lucide/svelte/icons/minimize-2';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import VolumeX from '@lucide/svelte/icons/volume-x';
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
    /** The session's mute: the sound tile's button mutes and unmutes it. */
    muted?: boolean;
    /** The frame this tile shows, offset applied; null hides the readout. */
    frame?: number | null;
    /** Index of this tile in the current compare order (0 = Primary / Slot A). */
    index?: number;
    /** True when the pointer has been idle over the player; fades tile chrome away. */
    idle?: boolean;
  }

  let { session, tile, count = 2, syncMode, side = null, muted = false, frame = null, index = 0, idle = false }: Props = $props();

  const MINI = 'size-[17px] min-w-0 rounded-full p-0 [&_svg]:size-2.5';
  const PILL_BTN = [
    'vpe-focus-ring inline-flex size-[16px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0',
    'bg-transparent p-0 text-fg hover:bg-hover aria-pressed:bg-hover [&_svg]:size-2.5',
  ].join(' ');
  const keepActivation = keepKeysLocal([' ', 'Enter']);
  const stop = (event: Event): void => event.stopPropagation();

  const k = $derived(tile.letter);
  const offsetText = $derived(formatOffset(tile.offset));
  const right = $derived(side === 'R');
  const heard = $derived(tile.isSound && !muted);
  const soundLabel = $derived(!tile.isSound ? `Sound from ${k}` : muted ? `Unmute ${k}` : `Mute ${k}`);

  function onRemove(): void {
    session.execute({ type: 'removeClip', clipId: tile.clipId });
  }

  function onSound(): void {
    if (tile.isSound) session.execute({ type: 'toggleMute' });
    else session.execute({ type: 'setSound', clipId: tile.clipId });
  }

  function onMakePrimary(): void {
    if (index > 0) session.execute({ type: 'moveTile', from: index, to: 0 });
    if (!tile.isClock) session.execute({ type: 'setClock', clipId: tile.clipId });
  }

  const chromeOpacity = $derived(
    idle
      ? (syncMode ? 'opacity-40 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100' : 'opacity-0 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100')
      : (syncMode ? 'opacity-90 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100' : 'opacity-30 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100'),
  );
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
    oncontextmenu={stop}
    class={[
      'vpe-card absolute top-1 right-1 z-[3] flex items-center gap-[1px] rounded-full p-[2px] shadow-low transition-opacity duration-200',
      chromeOpacity,
    ]}
  >
    <IconButton size="xs" label={tile.isSpotlight ? `Back to grid ${k}` : `Spotlight ${k}`} pressed={tile.isSpotlight}
      class="rounded-full" onkeydown={keepActivation}
      onclick={() => session.execute({ type: 'toggleEnlarge', clipId: tile.clipId })}>
      {#if tile.isSpotlight}<Minimize2 size={12} />{:else}<Maximize2 size={12} />{/if}
    </IconButton>
    <IconButton size="xs"
      label="Remove {k} from compare"
      title={count > 2 ? 'Remove from compare' : 'Remove from compare (back to one video)'}
      class="rounded-full"
      onkeydown={keepActivation} onclick={onRemove}>
      <X size={12} />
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
    'absolute top-1 z-[3] flex max-w-[calc(100%-64px)] flex-col gap-1 transition-opacity duration-200',
    right ? 'right-1 items-end' : 'left-1 items-start',
    chromeOpacity,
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
  <div class="vpe-card flex h-[20px] max-w-full min-w-0 items-center gap-1 rounded-full pr-[2px] pl-1 font-sans text-[11px] shadow-low">
    <span
      aria-label={tile.isClock ? `${k} primary video` : undefined}
      title={tile.isClock ? 'Primary video (controls timeline)' : undefined}
      data-tile-primary={tile.isClock ? '' : undefined}
      class={[
        'inline-flex h-[15px] min-w-[15px] shrink-0 items-center justify-center rounded-full px-1 text-[9.5px] font-semibold',
        tile.isClock ? 'bg-focus/25 text-fg' : 'text-dim',
      ]}
    >{k}</span>
    <span class="min-w-0 truncate" title={tile.name}>{tile.name}</span>
    {#if frame !== null}
      <span data-tile-frame aria-label="Frame {frame} of {k}" class="shrink-0 font-mono text-dim tabular-nums">{frame}</span>
    {/if}
    {#if !tile.isClock}
      <button type="button" aria-label="Make {k} primary" data-tile-clock={tile.clipId}
        title="Make primary (move to slot A & control timeline)"
        class={[PILL_BTN, 'opacity-60 hover:opacity-100']} onkeydown={keepActivation} onclick={onMakePrimary}>
        <ArrowUpLeft size={10} />
      </button>
    {/if}
    <button type="button" aria-label={soundLabel} aria-pressed={heard} data-tile-sound={tile.clipId} title={soundLabel}
      class={[PILL_BTN, !heard && 'opacity-50 hover:opacity-100']} onkeydown={keepActivation} onclick={onSound}>
      {#if heard}<Volume2 size={10} />{:else}<VolumeX size={10} />{/if}
    </button>
    {#if side !== null}
      <button type="button" aria-label="Remove {k} from compare" title="Remove from compare (exit split)"
        class={[PILL_BTN, 'opacity-60 hover:opacity-100']} onkeydown={keepActivation} onclick={onRemove}>
        <X size={10} />
      </button>
    {/if}
  </div>
</div>
