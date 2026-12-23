<script lang="ts">
  import ArrowUpLeft from '@lucide/svelte/icons/arrow-up-left';
  import Info from '@lucide/svelte/icons/info';
  import Maximize2 from '@lucide/svelte/icons/maximize-2';
  import Minimize2 from '@lucide/svelte/icons/minimize-2';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import VolumeX from '@lucide/svelte/icons/volume-x';
  import X from '@lucide/svelte/icons/x';
  import { POINTER_SHIELD, stopEvents } from '../lib/attach';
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
    /** Split Wipe puts A's pill on the left and B's on the right; with no action bar, the pills keep Make primary, Sound and Remove. */
    side?: 'L' | 'R' | null;
    muted?: boolean;
    /** The frame this tile shows, offset applied; null hides the readout. */
    frame?: number | null;
    /** The encoded height of this tile's Live transcode; null while it plays its own pixels. */
    transcodeHeight?: number | null;
    index?: number;
    idle?: boolean;
    onInfo?: (index: number) => void;
  }

  let { session, tile, count = 2, syncMode, side = null, muted = false, frame = null, transcodeHeight = null, index = 0, idle = false, onInfo }: Props = $props();

  // IconButton's md min-width outranks a plain min-w-0 here; only the variant lets a cramped tile's stepper shrink.
  const MINI = 'size-[17px] min-w-0 rounded-full p-0 tile-cramped:min-w-0 tile-cramped:px-0 tile-narrow:min-w-0 tile-narrow:px-0 [&_svg]:size-2.5';
  const PILL_BTN = [
    'vpe-focus-ring inline-flex size-[16px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0',
    'bg-transparent p-0 text-fg hover:bg-hover aria-pressed:bg-hover [&_svg]:size-2.5',
  ].join(' ');
  const keepActivation = keepKeysLocal([' ', 'Enter']);

  const k = $derived(tile.letter);
  const offsetText = $derived(formatOffset(tile.offset));
  const right = $derived(side === 'R');
  const heard = $derived(tile.isSound && !muted);
  const soundLabel = $derived(!tile.isSound ? `Sound from ${k}` : muted ? `Unmute ${k}` : `Mute ${k}`);
  const PRIMARY_TITLE = 'Make primary (move to slot A & control timeline)';
  const cardTitle = $derived(
    [tile.name, transcodeHeight !== null && `Live transcode ${transcodeHeight}p`, frame !== null && `frame ${frame}`, tile.isClock && 'primary video (controls timeline)'].filter(Boolean).join(' · '),
  );
  const merged = $derived(side === null && syncMode);
  const SHRINKS_BEFORE_FRAME = 'shrink-[999]';
  const MERGED =
    'tile-tight:h-auto tile-tight:border-0 tile-tight:bg-transparent tile-tight:px-0 tile-tight:shadow-none tile-tight:[backdrop-filter:none]';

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

{#snippet pill(placement: string, inRow: boolean)}
  <div
    data-tile-pill={tile.clipId}
    {@attach stopEvents(...POINTER_SHIELD)}
    class={['pointer-events-none flex gap-1', placement]}
  >
    {#if syncMode}
      <div role="group" aria-label="Offset of {k}" title="Offset of {k}: {offsetText}" data-tile-offset
        class={['vpe-card pointer-events-auto flex h-[20px] w-max shrink-0 items-center gap-[2px] rounded-full px-[2px] font-sans text-[11px] shadow-low tile-cramped:box-border tile-narrow:box-border', merged && [MERGED, 'tile-tight:gap-0']]}>
        <IconButton label="{k} earlier" class={MINI} onkeydown={keepActivation}
          onclick={() => session.execute({ type: 'nudgeOffset', clipId: tile.clipId, direction: -1 })}>
          <span aria-hidden="true">&minus;</span>
        </IconButton>
        <output aria-label="Offset of {k}: {describeOffset(tile.offset)}" class="min-w-[5ch] text-center font-mono tabular-nums tile-cramped:sr-only tile-narrow:sr-only">{offsetText}</output>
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
    {#if inRow}
      <!-- Inline-size containment keeps a long name out of the wrapper's min-content, so only the stepper decides when it wraps. -->
      <div class={['pointer-events-none flex min-w-0 self-stretch [contain:inline-size]', syncMode ? 'tile-roomy:flex-1 tile-cramped:flex-[1_1_64px]' : 'flex-1']}>{@render card()}</div>
    {:else}
      {@render card()}
    {/if}
  </div>
{/snippet}

{#snippet card()}
  <div data-tile-name title={cardTitle}
    class={['vpe-card pointer-events-auto box-border flex h-[20px] max-w-full min-w-0 items-center gap-1 rounded-full pr-[2px] pl-1 font-sans text-[11px] shadow-low', merged && [MERGED, 'tile-tight:gap-px']]}>
    <span
      aria-label={tile.isClock ? `${k} primary video` : undefined}
      data-tile-primary={tile.isClock ? '' : undefined}
      class={[
        'inline-flex h-[15px] min-w-[15px] shrink-0 items-center justify-center rounded-full px-1 text-[9.5px] font-semibold',
        tile.isClock ? 'bg-focus/25 text-fg' : 'text-dim',
        merged && 'tile-tight:px-0',
      ]}
    >{k}</span>
    <span class={['min-w-0 truncate', SHRINKS_BEFORE_FRAME, merged && 'tile-tight:sr-only']} title={tile.name}>{tile.name}</span>
    {#if transcodeHeight !== null}
      <span data-tile-resolution aria-label="Live transcode {transcodeHeight}p of {k}" class="shrink-0 text-dim tabular-nums tile-cramped:sr-only tile-narrow:sr-only">{transcodeHeight}p</span>
    {/if}
    {#if frame !== null}
      <span data-tile-frame aria-label="Frame {frame} of {k}" class={['shrink-0 font-mono text-dim tabular-nums', merged && 'tile-tight:min-w-0 tile-tight:shrink tile-tight:truncate tile-tiny:sr-only']}>{frame}</span>
    {/if}
    {#if onInfo}
      <button type="button" aria-label="Media info for {k}" data-tile-info={tile.clipId} title="Media info for {k}"
        class={[PILL_BTN, 'opacity-60 hover:opacity-100']} onkeydown={keepActivation} onclick={() => onInfo(index)}>
        <Info size={10} />
      </button>
    {/if}
    {#if side !== null}
      {#if !tile.isClock}
        <button type="button" aria-label="Make {k} primary" data-tile-clock={tile.clipId} title={PRIMARY_TITLE}
          class={[PILL_BTN, 'opacity-60 hover:opacity-100']} onkeydown={keepActivation} onclick={onMakePrimary}>
          <ArrowUpLeft size={10} />
        </button>
      {/if}
      <button type="button" aria-label={soundLabel} aria-pressed={heard} data-tile-sound={tile.clipId} title={soundLabel}
        class={[PILL_BTN, !heard && 'opacity-50 hover:opacity-100']} onkeydown={keepActivation} onclick={onSound}>
        {#if heard}<Volume2 size={10} />{:else}<VolumeX size={10} />{/if}
      </button>
      <button type="button" aria-label="Remove {k} from compare" title="Remove from compare (exit split)"
        class={[PILL_BTN, 'opacity-60 hover:opacity-100']} onkeydown={keepActivation} onclick={onRemove}>
        <X size={10} />
      </button>
    {/if}
  </div>
{/snippet}

{#if side === null}
  <div class="vpe-tile-frame pointer-events-none absolute inset-0 z-tile-chrome">
    <div class={['absolute inset-x-1 top-1 flex flex-row-reverse flex-wrap items-start gap-1 tile-cramped:gap-y-[3px] transition-opacity duration-200', chromeOpacity]}>
      <!-- DOM order is focus order, so order-last draws the pill left of the bar; tile-roomy/-cramped are exact complements because a later sheet's plain utility outranks a variant. -->
      {@render pill(['order-last items-start', syncMode ? 'tile-roomy:flex-[1_1_112px] tile-roomy:flex-col tile-cramped:flex-[1_1_180px] tile-tight:vpe-card tile-tight:pointer-events-auto tile-tight:box-border tile-tight:h-[20px] tile-tight:items-stretch tile-tight:gap-px tile-tight:rounded-full tile-tight:px-px tile-tight:shadow-low' : 'flex-[1_1_112px] flex-col'].join(' '), true)}
      <div
        data-tile-actions
        {@attach stopEvents(...POINTER_SHIELD, 'contextmenu')}
        class="vpe-card pointer-events-auto flex shrink-0 items-center gap-[1px] rounded-full p-[2px] shadow-low"
      >
        {#if !tile.isClock}
          <IconButton size="xs" label="Make {k} primary" title={PRIMARY_TITLE} data-tile-clock={tile.clipId}
            class="rounded-full" onkeydown={keepActivation} onclick={onMakePrimary}>
            <ArrowUpLeft size={12} />
          </IconButton>
        {/if}
        <IconButton size="xs" label={soundLabel} pressed={heard} data-tile-sound={tile.clipId}
          class={['rounded-full', !heard && 'opacity-60 hover:opacity-100']} onkeydown={keepActivation} onclick={onSound}>
          {#if heard}<Volume2 size={12} />{:else}<VolumeX size={12} />{/if}
        </IconButton>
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
    </div>
  </div>
{:else}
  {@render pill(['absolute top-1 z-tile-chrome flex-col max-w-[calc(100%-64px)] transition-opacity duration-200', right ? 'right-1 items-end' : 'left-1 items-start', chromeOpacity].join(' '), false)}
{/if}
