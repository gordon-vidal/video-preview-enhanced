<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import Plus from '@lucide/svelte/icons/plus';
  import Settings from '@lucide/svelte/icons/settings';
  import StepBack from '@lucide/svelte/icons/step-back';
  import StepForward from '@lucide/svelte/icons/step-forward';
  import Volume1 from '@lucide/svelte/icons/volume-1';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import VolumeX from '@lucide/svelte/icons/volume-x';
  import { effectiveDuration, formatClock, type PlaybackClockSnapshot } from '../lib/clock';
  import { ICON_SIZE } from '../lib/icons';
  import { keepKeysLocal } from '../lib/keys';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import IconButton from '../primitives/IconButton.svelte';
  import Menu from '../primitives/Menu.svelte';
  import MenuRow from '../primitives/MenuRow.svelte';
  import Popover from '../primitives/Popover.svelte';
  import Slider from '../primitives/Slider.svelte';
  import ComparePopover from './ComparePopover.svelte';
  import SeekBar from './SeekBar.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
  }

  let { session, clock }: Props = $props();

  const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
  const keepActivation = keepKeysLocal([' ', 'Enter']);

  const now = $derived(fromSignal(clock));
  const transport = $derived(fromSignal(session.transport));
  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));

  const snap = $derived(now.current);
  const t = $derived(transport.current);
  const comparing = $derived(layout.current.mode === 'compare');
  const canCompare = $derived(session.capabilities.maxVideos > 1);
  const adding = $derived(chrome.current.capture);
  const settingsOpen = $derived(chrome.current.panel?.id === 'settings');
  const volumePct = $derived(Math.round(t.volume * 100));
  const rateText = $derived(`${t.rate}×`);
  const unlocks = $derived(t.audioBlocked && !t.muted);
  const muteLabel = $derived(unlocks ? 'Enable sound' : t.muted ? 'Unmute' : 'Mute');
</script>

<div data-player-bar class="box-border flex w-full min-w-0 flex-col gap-1 px-2 py-1 font-sans text-fg">
  <SeekBar {session} {clock} />
  <div data-bar-row class="flex h-[30px] min-w-0 items-center gap-1">
    <IconButton label={snap.playing ? 'Pause' : 'Play'} onkeydown={keepActivation}
      onclick={() => session.execute({ type: 'togglePlay' })}>
      {#if snap.playing}<Pause size={ICON_SIZE} />{:else}<Play size={ICON_SIZE} />{/if}
    </IconButton>
    <IconButton label="Previous frame" onkeydown={keepActivation}
      onclick={() => session.execute({ type: 'step', frames: -1 })}>
      <StepBack size={ICON_SIZE} />
    </IconButton>
    <IconButton label="Next frame" onkeydown={keepActivation}
      onclick={() => session.execute({ type: 'step', frames: 1 })}>
      <StepForward size={ICON_SIZE} />
    </IconButton>

    <span data-timecode class="min-w-0 flex-1 truncate px-1 font-mono text-[12px] whitespace-nowrap tabular-nums">
      {formatClock(snap.time)} / {formatClock(effectiveDuration(snap))}
    </span>

    <Popover label="Volume" side="top" align="center">
      {#snippet icon()}
        {#if t.muted || unlocks || t.volume === 0}<VolumeX size={ICON_SIZE} />{:else if t.volume < 0.5}<Volume1 size={ICON_SIZE} />{:else}<Volume2 size={ICON_SIZE} />{/if}
      {/snippet}
      <div class="flex w-[180px] max-w-full items-center gap-2">
        <IconButton label={muteLabel} pressed={t.muted} onkeydown={keepActivation}
          onclick={() => session.execute({ type: 'toggleMute' })}>
          {#if t.muted || unlocks}<VolumeX size={ICON_SIZE} />{:else}<Volume2 size={ICON_SIZE} />{/if}
        </IconButton>
        <Slider label="Volume level" min={0} max={100} step={1} value={volumePct}
          onChange={(v) => session.execute({ type: 'setVolume', volume: v / 100 })} />
      </div>
    </Popover>

    {#if comparing}
      <ComparePopover {session} />
      <IconButton label="Add videos" dot={adding} aria-pressed={adding} disabled={!layout.current.canAdd && !adding} onkeydown={keepActivation}
        onclick={() => session.execute({ type: 'toggleCapture' })}>
        <Plus size={ICON_SIZE} />
      </IconButton>
    {:else if canCompare}
      <IconButton label="Compare" dot={adding} aria-pressed={adding} onkeydown={keepActivation}
        onclick={() => session.execute({ type: 'toggleCapture' })}>
        <Columns2 size={ICON_SIZE} />
      </IconButton>
    {/if}

    <Menu label="Playback speed" side="top" align="end">
      {#snippet icon()}<span class="font-sans text-[12px] tabular-nums">{rateText}</span>{/snippet}
      {#each RATES as rate (rate)}
        <MenuRow label="{rate}×" checked={t.rate === rate} onSelect={() => session.execute({ type: 'setRate', rate })} />
      {/each}
    </Menu>

    <IconButton label="Settings" pressed={settingsOpen} onkeydown={keepActivation}
      onclick={() => session.execute({ type: 'togglePanel', panel: 'settings' })}>
      <Settings size={ICON_SIZE} />
    </IconButton>
  </div>
</div>
