<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import Maximize from '@lucide/svelte/icons/maximize';
  import Minimize from '@lucide/svelte/icons/minimize';
  import Ruler from '@lucide/svelte/icons/ruler';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import VolumeX from '@lucide/svelte/icons/volume-x';
  import type { PlaybackClockSnapshot } from '../../lib/clock';
  import { ICON_SIZE } from '../../lib/icons';
  import type { ISessionController } from '../../lib/session';
  import { fromSignal } from '../../lib/signal.svelte';
  import { resolveStepSize, stepChoice } from '../../lib/transport';
  import IconButton from '../../primitives/IconButton.svelte';
  import Popover from '../../primitives/Popover.svelte';
  import SegmentedControl from '../../primitives/SegmentedControl.svelte';
  import Slider from '../../primitives/Slider.svelte';
  import type { TouchControlId, TouchControls } from './controls.svelte';

  interface Props {
    id: TouchControlId;
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    controls: TouchControls;
  }

  let { id, session, clock, controls }: Props = $props();

  const RATES = ['0.25', '0.5', '1', '1.5', '2'].map((value) => ({ value, label: `${value}×` }));

  const now = $derived(fromSignal(clock));
  const transport = $derived(fromSignal(session.transport));
  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));
  const t = $derived(transport.current);
  const volumePct = $derived(Math.round(t.volume * 100));
  const fullscreen = $derived(chrome.current.fullscreen);
  const stepState = $derived(fromSignal(controls.steps.state));
  const step = $derived(stepChoice(resolveStepSize(stepState.current, 'frame', 'frame')));
  const zoomPct = $derived(Math.round(layout.current.picture.zoom * 100));
</script>

{#snippet speaker()}
  {#if t.muted || t.volume === 0}<VolumeX size={ICON_SIZE} />{:else}<Volume2 size={ICON_SIZE} />{/if}
{/snippet}

{#if id === 'time'}
  <button type="button" data-timecode aria-label="Time display (tap to change format)" onclick={() => controls.nextReadout()}
    class="vpe-focus-ring web-text-button web-mono">{controls.readout(now.current)}</button>
{:else if id === 'step'}
  <button type="button" data-step-size aria-label="Step size: {step.name} (tap to change)" onclick={() => controls.nextStepSize()}
    class="vpe-focus-ring web-text-button web-mono">±{step.text}</button>
{:else if id === 'volume'}
  <Popover label="Volume" side="top" align="center">
    {#snippet icon()}{@render speaker()}{/snippet}
    <div class="web-volume">
      <IconButton label={t.muted ? 'Unmute' : 'Mute'} pressed={t.muted} onclick={() => session.execute({ type: 'toggleMute' })}>
        {@render speaker()}
      </IconButton>
      <Slider label="Volume level" valueText="{volumePct}%" value={volumePct}
        onChange={(v) => session.execute({ type: 'setVolume', volume: v / 100 })} />
    </div>
  </Popover>
{:else if id === 'full'}
  <IconButton label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} pressed={fullscreen}
    onclick={() => session.execute({ type: 'toggleFullscreen' })}>
    {#if fullscreen}<Minimize size={ICON_SIZE} />{:else}<Maximize size={ICON_SIZE} />{/if}
  </IconButton>
{:else if id === 'zoom'}
  <button type="button" data-picture-chip aria-label="Zoom {zoomPct}% (tap to reset)" onclick={() => session.execute({ type: 'resetPicture' })}
    class="vpe-focus-ring web-text-button web-mono">{zoomPct}%</button>
{:else if id === 'speed'}
  <Popover label="Playback speed" side="top" align="end">
    {#snippet icon()}<span class="web-mono">{t.rate}×</span>{/snippet}
    <SegmentedControl label="Speed" value={String(t.rate)} options={RATES}
      onChange={(rate) => session.execute({ type: 'setRate', rate: Number(rate) })} />
  </Popover>
{:else}
  <IconButton label="Detail ruler" pressed={controls.rulerOpen} disabled={controls.rulerReplaced} onclick={() => controls.toggleRuler()}>
    <Ruler size={ICON_SIZE} />
  </IconButton>
{/if}
