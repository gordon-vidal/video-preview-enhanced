<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import Maximize from '@lucide/svelte/icons/maximize';
  import Minimize from '@lucide/svelte/icons/minimize';
  import PanelLeft from '@lucide/svelte/icons/panel-left';
  import Pause from '@lucide/svelte/icons/pause';
  import Pin from '@lucide/svelte/icons/pin';
  import Play from '@lucide/svelte/icons/play';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Settings from '@lucide/svelte/icons/settings';
  import StepBack from '@lucide/svelte/icons/step-back';
  import StepForward from '@lucide/svelte/icons/step-forward';
  import Volume1 from '@lucide/svelte/icons/volume-1';
  import Volume2 from '@lucide/svelte/icons/volume-2';
  import VolumeX from '@lucide/svelte/icons/volume-x';
  import type { Attachment } from 'svelte/attachments';
  import { effectiveDuration, formatClock, formatTimecode, type PlaybackClockSnapshot } from '../lib/clock';
  import { ICON_SIZE } from '../lib/icons';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import IconButton from '../primitives/IconButton.svelte';
  import Popover from '../primitives/Popover.svelte';
  import Slider from '../primitives/Slider.svelte';
  import ComparePopover from './ComparePopover.svelte';
  import SeekBar from './SeekBar.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    onToggleSidebar?: () => void;
    sidebarOpen?: boolean;
    speedPinned?: boolean;
    onToggleSpeedPin?: () => void;
    onFeedback?: (label: string, shortcut?: string) => void;
  }

  let { session, clock, onToggleSidebar, sidebarOpen = false, speedPinned = false, onToggleSpeedPin, onFeedback }: Props = $props();

  const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

  const now = $derived(fromSignal(clock));
  const transport = $derived(fromSignal(session.transport));
  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));

  let barWidth = $state(0);
  let timeMode = $state<0 | 1 | 2>(0);

  const measureBar: Attachment<HTMLElement> = (el) => {
    barWidth = el.clientWidth;
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { barWidth = el.clientWidth; });
    ro.observe(el);
    return () => ro.disconnect();
  };

  const snap = $derived(now.current);
  const t = $derived(transport.current);
  const comparing = $derived(layout.current.mode === 'compare');
  const canCompare = $derived(session.capabilities.maxVideos > 1);
  const adding = $derived(chrome.current.capture);
  const settingsOpen = $derived(chrome.current.panel?.id === 'settings');
  const fullscreen = $derived(chrome.current.fullscreen);
  const canFullscreen = $derived(session.capabilities.fullscreen);
  const volumePct = $derived(Math.round(t.volume * 100));
  const rateText = $derived(`${t.rate}×`);
  const unlocks = $derived(t.audioBlocked && !t.muted);
  const muteLabel = $derived(unlocks ? 'Enable sound' : t.muted ? 'Unmute' : 'Mute');
  const inlineVolume = $derived(barWidth >= 560);
  const showSpeed = $derived(t.rate !== 1 || speedPinned);
  const rateSliderVal = $derived(Math.round(t.rate * 20));

  function onSpeedWheel(event: WheelEvent): void {
    if (!event.deltaY) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.05 : 0.25;
    const dir = event.deltaY < 0 ? 1 : -1;
    const next = Math.round(Math.min(4, Math.max(0.25, t.rate + dir * step)) * 20) / 20;
    session.execute({ type: 'setRate', rate: next });
    onFeedback?.(`Speed ${next}×`);
  }

  const timeText = $derived.by(() => {
    const dur = effectiveDuration(snap);
    if (timeMode === 1) return `${formatTimecode(snap.frame, snap.fps)} / ${formatTimecode(Math.max(0, snap.frames - 1), snap.fps)}`;
    if (timeMode === 2) return `f${Math.round(snap.frame)} / ${Math.max(0, Math.round(snap.frames))}`;
    return `${formatClock(snap.time)} / ${formatClock(dur)}`;
  });

  function cycleTimeMode(): void {
    timeMode = ((timeMode + 1) % 3) as 0 | 1 | 2;
    const names = ['Time', 'Timecode', 'Frames'] as const;
    onFeedback?.(`Readout: ${names[timeMode]}`);
  }
</script>

<div
  data-player-bar
  {@attach measureBar}
  class="box-border flex w-full min-w-0 flex-col gap-1 border-t border-divider bg-(--vpe-widget-bg,var(--vpe-bg)) px-2 pt-1 pb-[5px] font-sans text-fg"
>
  <SeekBar {session} {clock} />
  <div data-bar-row class="flex h-[30px] min-w-0 items-center gap-1">
    {#if onToggleSidebar}
      <IconButton label={sidebarOpen ? 'Hide sidebar' : 'Show tools & folder'} pressed={sidebarOpen}
        onclick={onToggleSidebar}>
        <PanelLeft size={ICON_SIZE} />
      </IconButton>
    {/if}
    <IconButton label="Previous frame"
      oncontextmenu={(e) => { e.preventDefault(); onFeedback?.('Previous video in folder', 'Shift+P'); }}
      onclick={() => { session.execute({ type: 'step', frames: -1 }); onFeedback?.('Previous frame', ','); }}>
      <StepBack size={ICON_SIZE} />
    </IconButton>
    <IconButton label={snap.playing ? 'Pause' : 'Play'}
      onclick={() => { session.execute({ type: 'togglePlay' }); onFeedback?.(snap.playing ? 'Paused' : 'Playing', 'Space'); }}>
      {#if snap.playing}<Pause size={ICON_SIZE} />{:else}<Play size={ICON_SIZE} />{/if}
    </IconButton>
    <IconButton label="Next frame"
      oncontextmenu={(e) => { e.preventDefault(); onFeedback?.('Next video in folder', 'Shift+N'); }}
      onclick={() => { session.execute({ type: 'step', frames: 1 }); onFeedback?.('Next frame', '.'); }}>
      <StepForward size={ICON_SIZE} />
    </IconButton>

    {#if inlineVolume}
      <div class="group/vol flex shrink-0 items-center">
        <IconButton label={muteLabel} pressed={t.muted}
          onclick={() => { session.execute({ type: 'toggleMute' }); onFeedback?.(t.muted ? 'Unmuted' : 'Muted', 'M'); }}>
          {#if t.muted || unlocks || t.volume === 0}<VolumeX size={ICON_SIZE} />{:else if t.volume < 0.5}<Volume1 size={ICON_SIZE} />{:else}<Volume2 size={ICON_SIZE} />{/if}
        </IconButton>
        <div class="flex w-0 items-center overflow-hidden opacity-0 transition-[width,opacity] duration-150 group-focus-within/vol:w-[76px] group-focus-within/vol:pr-1 group-focus-within/vol:opacity-100 group-hover/vol:w-[76px] group-hover/vol:pr-1 group-hover/vol:opacity-100">
          <Slider label="Volume level" min={0} max={100} step={1} value={volumePct}
            onChange={(v) => { session.execute({ type: 'setVolume', volume: v / 100 }); onFeedback?.(`Volume ${v}%`, '↑ ↓'); }} />
        </div>
      </div>
    {:else}
      <Popover label="Volume" side="top" align="center">
        {#snippet icon()}
          {#if t.muted || unlocks || t.volume === 0}<VolumeX size={ICON_SIZE} />{:else if t.volume < 0.5}<Volume1 size={ICON_SIZE} />{:else}<Volume2 size={ICON_SIZE} />{/if}
        {/snippet}
        <div class="flex w-[180px] max-w-full items-center gap-2">
          <IconButton label={muteLabel} pressed={t.muted}
            onclick={() => { session.execute({ type: 'toggleMute' }); onFeedback?.(t.muted ? 'Unmuted' : 'Muted', 'M'); }}>
            {#if t.muted || unlocks}<VolumeX size={ICON_SIZE} />{:else}<Volume2 size={ICON_SIZE} />{/if}
          </IconButton>
          <Slider label="Volume level" min={0} max={100} step={1} value={volumePct}
            onChange={(v) => { session.execute({ type: 'setVolume', volume: v / 100 }); onFeedback?.(`Volume ${v}%`, '↑ ↓'); }} />
        </div>
      </Popover>
    {/if}

    <button
      type="button"
      data-timecode
      aria-label="Time display (click to cycle format)"
      title="Click: time / timecode / frames"
      onclick={cycleTimeMode}
      class="vpe-focus-ring inline-flex h-[30px] min-w-0 shrink cursor-pointer items-center truncate rounded-btn border-0 bg-transparent px-1.5 font-mono text-[12px] whitespace-nowrap text-fg tabular-nums hover:bg-hover"
    >
      {timeText}
    </button>

    <span class="min-w-0 flex-1" aria-hidden="true"></span>

    {#if showSpeed}
      <span class="relative inline-flex shrink-0 items-center" onwheel={onSpeedWheel}>
        <Popover label="Playback speed" side="top" align="end">
          {#snippet icon()}<span class="font-mono text-[11px] tabular-nums">{rateText}</span>{/snippet}
          <div class="flex w-[216px] flex-col gap-2 font-sans text-[11px]">
            <div class="flex items-center justify-between">
              <span class="font-medium text-fg">Speed · <span class="font-mono tabular-nums">{rateText}</span></span>
              {#if onToggleSpeedPin}
                <button
                  type="button"
                  aria-pressed={speedPinned}
                  onclick={onToggleSpeedPin}
                  class={[
                    'vpe-focus-ring inline-flex h-[20px] cursor-pointer items-center gap-1 rounded-btn border px-1.5 font-sans text-[10px]',
                    speedPinned ? 'border-focus bg-hover text-fg' : 'border-bd-subtle bg-transparent text-dim hover:bg-hover hover:text-fg',
                  ]}
                >
                  <Pin size={10} aria-hidden="true" />
                  <span>{speedPinned ? 'Pinned' : 'Pin to bar'}</span>
                </button>
              {/if}
            </div>
            <Slider label="Playback speed slider" min={5} max={80} step={1} value={rateSliderVal}
              onChange={(v) => { const rate = v / 20; session.execute({ type: 'setRate', rate }); onFeedback?.(`Speed ${rate}×`); }} />
            <div class="grid grid-cols-5 gap-1">
              {#each RATES as rate (rate)}
                <button
                  type="button"
                  onclick={() => { session.execute({ type: 'setRate', rate }); onFeedback?.(`Speed ${rate}×`); }}
                  class={[
                    'vpe-focus-ring h-[22px] cursor-pointer rounded-btn border font-mono text-[10.5px] tabular-nums',
                    t.rate === rate ? 'border-bd-active bg-hover font-semibold text-fg' : 'border-bd-subtle bg-fill-subtle text-fg hover:bg-hover',
                  ]}
                >
                  {rate}×
                </button>
              {/each}
            </div>
          </div>
        </Popover>
        {#if t.rate !== 1}
          <button
            type="button"
            aria-label="Reset speed to 1×"
            title="Reset speed to 1×"
            onclick={() => { session.execute({ type: 'setRate', rate: 1 }); onFeedback?.('Speed 1×'); }}
            class="vpe-focus-ring absolute -top-[6px] left-1/2 z-[2] inline-flex h-[13px] -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-sep bg-bg px-1 text-dim hover:border-bd-active hover:text-fg"
          >
            <RotateCcw size={9} aria-hidden="true" />
          </button>
        {/if}
      </span>
    {/if}

    {#if comparing}
      <ComparePopover {session} />
    {:else if canCompare}
      <IconButton label="Compare" dot={adding} aria-pressed={adding}
        onclick={() => { session.execute({ type: 'toggleCapture' }); onFeedback?.(adding ? 'Stopped adding' : 'Compare mode', 'Shift+D'); }}>
        <Columns2 size={ICON_SIZE} />
      </IconButton>
    {/if}

    <IconButton label="Settings" pressed={settingsOpen}
      onclick={() => { session.execute({ type: 'togglePanel', panel: 'settings' }); }}>
      <Settings size={ICON_SIZE} />
    </IconButton>

    {#if canFullscreen}
      <IconButton label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} pressed={fullscreen}
        onclick={() => { session.execute({ type: 'toggleFullscreen' }); onFeedback?.(fullscreen ? 'Exited fullscreen' : 'Fullscreen', 'F'); }}>
        {#if fullscreen}<Minimize size={ICON_SIZE} />{:else}<Maximize size={ICON_SIZE} />{/if}
      </IconButton>
    {/if}
  </div>
</div>
