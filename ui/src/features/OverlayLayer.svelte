<script lang="ts">
  import { untrack } from 'svelte';
  import { pictureRect } from '../../../media/playback/picture-geometry';
  import type { ClipSurfacePort } from '../lib/clock';
  import { paintOverlay, type OverlayTrack } from '../lib/overlayTrack';
  import type { ClipId, LayoutView } from '../lib/session';

  interface Props {
    surfaces: ClipSurfacePort;
    clipId: ClipId;
    tracks: readonly OverlayTrack[];
    /** The stage's picture mode, zoom and pan: a change moves the picture under the overlay. */
    picture: LayoutView['picture'];
    /** Changes with the clip's canvas and its size (CanvasSlots.version). */
    canvasVersion: number;
    /** The side of the tile that Split Wipe leaves visible longest. */
    badge: 'left' | 'right';
  }

  let { surfaces, clipId, tracks, picture, canvasVersion, badge }: Props = $props();

  let canvas = $state<HTMLCanvasElement>();
  let approximate = $state(false);

  function draw(): void {
    if (!canvas) return;
    const shown = surfaces.picture(clipId);
    const source = surfaces.canvasOf(clipId);
    const rect = source?.isConnected
      ? pictureRect(picture.mode, source.getBoundingClientRect(), { w: source.width, h: source.height })
      : null;
    paintOverlay(canvas, tracks, shown, rect);
    approximate = shown?.timing === 'resampled';
  }

  $effect(() => surfaces.onPicture(clipId, draw));

  $effect(() => {
    if (!canvas) return;
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  });

  $effect(() => {
    void [tracks, picture, canvasVersion];
    untrack(draw);
  });
</script>

<canvas bind:this={canvas} data-overlay-layer={clipId} aria-hidden="true"
  class="pointer-events-none absolute inset-0 size-full font-sans"></canvas>
{#if approximate}
  <div data-overlay-approximate
    class={[
      'vpe-card pointer-events-none absolute bottom-1 rounded-full px-2 py-0.5 font-sans text-[11px] text-fg shadow-low',
      badge === 'left' ? 'left-1' : 'right-1',
    ]}>≈ Approximate timing</div>
{/if}
