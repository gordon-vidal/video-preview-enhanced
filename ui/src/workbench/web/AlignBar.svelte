<script lang="ts">
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import { describeOffset, formatOffset } from '../../lib/offset';
  import type { TileView } from '../../lib/session';
  import Button from '../../primitives/Button.svelte';
  import IconButton from '../../primitives/IconButton.svelte';
  import Slider from '../../primitives/Slider.svelte';

  interface Props {
    tile: TileView;
    onOffset: (frames: number) => void;
    onKeep: () => void;
    onCancel: () => void;
  }

  let { tile, onOffset, onKeep, onCancel }: Props = $props();

  const REACH = 48;
  const value = $derived(tile.offset.value);
</script>

{#snippet nudge(by: number)}
  <IconButton label="{tile.letter} {Math.abs(by)} {Math.abs(by) === 1 ? 'frame' : 'frames'} {by < 0 ? 'earlier' : 'later'}"
    class="web-mono" onclick={() => onOffset(value + by)}>{by < 0 ? '−' : '+'}{Math.abs(by)}</IconButton>
{/snippet}

<section aria-label="Match frames" data-align-bar class="web-align">
  <p class="web-align-text">Slide {tile.letter} until both pictures show the same moment.</p>
  <div class="web-align-slider">
    <Slider label="Offset of {tile.letter}" valueText={describeOffset(tile.offset)} min={-REACH} max={REACH}
      value={Math.max(-REACH, Math.min(REACH, value))} onChange={onOffset} />
  </div>
  <div role="group" aria-label="Offset of {tile.letter}" class="web-align-steps">
    {@render nudge(-10)}{@render nudge(-1)}
    <output data-align-offset class="web-mono">{formatOffset(tile.offset)}</output>
    {@render nudge(1)}{@render nudge(10)}
    <IconButton label="Reset offset of {tile.letter}" disabled={!value} onclick={() => onOffset(0)}><RotateCcw size={16} /></IconButton>
  </div>
  <div class="web-align-end">
    <Button onclick={onCancel}>Cancel</Button>
    <Button variant="primary" onclick={onKeep}>Keep this match</Button>
  </div>
</section>
