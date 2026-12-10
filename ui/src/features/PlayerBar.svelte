<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import AudioLines from '@lucide/svelte/icons/audio-lines';
  import Captions from '@lucide/svelte/icons/captions';
  import Check from '@lucide/svelte/icons/check';
  import Columns2 from '@lucide/svelte/icons/columns-2';
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import Maximize from '@lucide/svelte/icons/maximize';
  import Minimize from '@lucide/svelte/icons/minimize';
  import Pause from '@lucide/svelte/icons/pause';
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
  import type { ISessionController, SubtitleBackground } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import type { StepSizeControls, StepSizeValue, TimeDisplayControls } from '../lib/host';
  import { resolveStepSize } from '../lib/stepSize';
  import type { InspectionPort } from '../lib/inspect';
  import { SUB_SIZE_MAX, SUB_SIZE_MIN, type SubtitleControls } from '../lib/subtitles';
  import type { TrackControls } from '../lib/tracks';
  import IconButton from '../primitives/IconButton.svelte';
  import Popover from '../primitives/Popover.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import Slider from '../primitives/Slider.svelte';
  import ComparePopover from './ComparePopover.svelte';
  import XrayStrip from './inspect/XrayStrip.svelte';
  import SeekBar from './SeekBar.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    /** Universal active-tool shortcut: opens the Left Sidebar directly to that tool's section. */
    onOpenTool?: (tool: 'compare' | 'ab') => void;
    /** Quiet Quality indicator: the remote variant or the Live transcode height (e.g. "1080p"); null hides it. */
    qualityLabel?: string | null;
    /** Opens the ⚙ panel's Quality picker. */
    onOpenQuality?: () => void;
    /** Right-click on a step button: the previous (-1) or next (1) video in the folder; absent when there is none. */
    onNeighbour?: (direction: 1 | -1) => void;
    /** Codec X-ray draws its strip above the seek track and its chapter ticks on it while on. */
    inspection?: InspectionPort;
    /** Audio & subtitle track controls (shows bar pickers when tracks exist). */
    tracks?: TrackControls;
    /** Subtitle size and background, shared by all videos: the Subtitles menu shows them under Delay. */
    subtitles?: SubtitleControls;
    /** The page keeps the time display mode (so "Copy tile time" matches it); without it the bar keeps its own. */
    timeDisplay?: TimeDisplayControls;
    /** The page keeps the step size (shared by every tab, and the `stepButtons` setting); without it the bar keeps its own. */
    stepSize?: StepSizeControls;
    onFeedback?: (label: string, shortcut?: string) => void;
    /** Floating overlay style (translucent card lifted above the bottom of the stage). */
    floating?: boolean;
    /** Paints the picture at `seconds` into the seek preview; false when it has none. */
    preview?: (target: HTMLCanvasElement, seconds: number) => boolean;
    /** The seek preview closed: a paint still due is dropped. */
    leavePreview?: (immediate: boolean) => void;
  }

  let {
    session, clock, onOpenTool, qualityLabel = null, onOpenQuality, onNeighbour, tracks, subtitles, timeDisplay, stepSize, onFeedback, floating = false,
    preview, leavePreview, inspection,
  }: Props = $props();

  const RATES = [0.5, 1, 1.5, 2] as const;
  const PICTURE_NAMES = { fit: 'Fit', fill: 'Fill', stretch: 'Stretch', actual: '100%' } as const;
  const RATE_MIN = 0.25;
  const RATE_MAX = 4;
  const RATE_FINE = 0.05;
  const INLINE_VOL_SLIDER_PX = 80;
  const TIME_PAD_PX = 12;
  const STEP_CHOICES: readonly StepSizeValue[] = ['frame', 'frames5', 1, 5, 10];
  const stepOf = (v: StepSizeValue): { text: string; frames: number; seconds: number; name: string } =>
    v === 'frame' ? { text: '1f', frames: 1, seconds: 0, name: '1 frame' }
      : v === 'frames5' ? { text: '5f', frames: 5, seconds: 0, name: '5 frames' }
        : { text: `${v}s`, frames: 0, seconds: v, name: v === 1 ? '1 second' : `${v} seconds` };

  const now = $derived(fromSignal(clock));
  const inspectView = $derived(inspection ? fromSignal(inspection.state) : null);
  const chapterList = $derived(inspection ? fromSignal(inspection.chapters) : null);
  const xrayOn = $derived(!!inspectView?.current.xray);
  const transport = $derived(fromSignal(session.transport));
  const layout = $derived(fromSignal(session.layout));
  const chrome = $derived(fromSignal(session.chrome));
  const trackView = $derived(tracks ? fromSignal(tracks.state) : null);
  const audioTracks = $derived(trackView?.current.audio ?? []);
  const subTracks = $derived(trackView?.current.subtitles ?? []);
  const activeAudio = $derived(audioTracks.find((a) => a.id === trackView?.current.activeAudioId) ?? null);
  const activeSubId = $derived(trackView?.current.activeSubtitleId ?? null);
  const activeSub = $derived(activeSubId === null ? null : (subTracks.find((s) => s.id === activeSubId) ?? null));
  const subDelay = $derived(trackView?.current.subtitleDelaySec ?? 0);
  const subLook = $derived(subtitles ? fromSignal(subtitles.state) : null);
  const subBackgroundOptions: readonly { value: SubtitleBackground; label: string }[] = [
    { value: 'outline', label: 'Outline' },
    { value: 'box', label: 'Box' },
  ];

  let rowWidth = $state(0);
  let coreWidth = $state(0);
  // Last measured widths of optional controls so shedding never oscillates when hidden.
  let speedW = $state(44);
  let fullW = $state(34);
  let ownTimeMode = $state<0 | 1 | 2>(0);
  const lentTimeMode = $derived(timeDisplay ? fromSignal(timeDisplay.state) : null);
  const timeMode = $derived(lentTimeMode ? lentTimeMode.current : ownTimeMode);
  let ownStep = $state<StepSizeValue>('frame');
  const lentStep = $derived(stepSize ? fromSignal(stepSize.state) : null);
  const lentStepMode = $derived(stepSize ? fromSignal(stepSize.mode) : null);
  const lentCtrl = $derived(stepSize ? fromSignal(stepSize.ctrlJump) : null);
  const stepValue = $derived<StepSizeValue>(
    !stepSize ? ownStep : resolveStepSize(lentStep?.current ?? null, lentStepMode?.current ?? 'frame', lentCtrl?.current ?? 'frame'),
  );

  function measureRow(el: HTMLElement): void {
    rowWidth = el.clientWidth;
    const gap = Number.parseFloat(getComputedStyle(el).columnGap) || 4;
    let core = 0;
    let coreCount = 0;
    for (const child of el.children) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.dataset['spacer'] !== undefined) continue;
      const opt = child.dataset['opt'];
      const volSlider = child.querySelector<HTMLElement>('[data-vol-slider]');
      const isTime = child.dataset['timecode'] !== undefined;
      let w = isTime ? Math.max(child.offsetWidth, child.scrollWidth) : child.offsetWidth - (volSlider?.offsetWidth ?? 0);
      // The compact readout is narrower: count the full one (monospace, so width follows the text) so the row never flips back and forth.
      if (isTime && compactTime && timeShort.length > 0) w = TIME_PAD_PX + (w - TIME_PAD_PX) * (timeFull.length / timeShort.length);
      if (opt === 'speed') { if (w > 0) speedW = w + gap; continue; }
      if (opt === 'full') { if (w > 0) fullW = w + gap; continue; }
      core += w;
      coreCount++;
    }
    coreWidth = core + Math.max(0, coreCount) * gap;
  }

  const observeRow: Attachment<HTMLElement> = (el) => {
    measureRow(el);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measureRow(el));
    ro.observe(el);
    // Controls change width without the row resizing (track tags, chips); re-measuring a frame later avoids a ResizeObserver loop.
    let frame = 0;
    const later = (): void => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; measureRow(el); });
    };
    const kids = new ResizeObserver(later);
    const watch = (): void => { for (const child of el.children) kids.observe(child); };
    const mo = new MutationObserver((records) => {
      for (const r of records) for (const n of r.removedNodes) if (n instanceof Element) kids.unobserve(n);
      watch();
      later();
    });
    watch();
    mo.observe(el, { childList: true });
    return () => {
      ro.disconnect();
      kids.disconnect();
      mo.disconnect();
      cancelAnimationFrame(frame);
    };
  };

  const snap = $derived(now.current);
  const t = $derived(transport.current);
  const comparing = $derived(layout.current.mode === 'compare');
  const adding = $derived(chrome.current.capture);
  const abActive = $derived(Boolean(t.ab.a || t.ab.b));
  const compareChipLabel = $derived(
    comparing
      ? `${layout.current.tiles.length} · ${layout.current.layout === 'split' ? 'Split' : layout.current.layout === 'spotlight' ? 'Spotlight' : 'Grid'}`
      : 'Adding',
  );
  const settingsOpen = $derived(chrome.current.panel?.id === 'settings');
  const fullscreen = $derived(chrome.current.fullscreen);
  const canFullscreen = $derived(session.capabilities.fullscreen);
  const volumePct = $derived(Math.round(t.volume * 100));
  const rateText = $derived(`${t.rate}×`);
  const unlocks = $derived(t.audioBlocked && !t.muted);
  const muteLabel = $derived(unlocks ? 'Enable sound' : t.muted ? 'Unmute' : 'Mute');
  const rateSliderVal = $derived(Math.round(t.rate * 20));
  const clockLetter = $derived(comparing ? (layout.current.tiles.find((tile) => tile.isClock)?.letter ?? null) : null);
  const step = $derived(stepOf(stepValue));
  const stepIsFrame = $derived(stepValue === 'frame');
  const picture = $derived(layout.current.picture);
  const pictureChip = $derived(
    picture.zoomed ? `${Math.round(picture.zoom * 100)}%` : picture.mode === 'fit' ? null : PICTURE_NAMES[picture.mode],
  );

  function resetPicture(): void {
    if (picture.zoomed) {
      session.execute({ type: 'resetPicture' });
      onFeedback?.(picture.mode === 'fit' ? 'Zoom reset · Fit' : `Zoom reset · ${PICTURE_NAMES[picture.mode]}`);
      return;
    }
    session.execute({ type: 'setPicture', mode: 'fit' });
    onFeedback?.('Picture: Fit');
  }

  // Priority-ordered dynamic overflow from actual measured row width (no hardcoded pixel breakpoints).
  const fit = $derived.by(() => {
    if (!rowWidth) return { full: canFullscreen, speed: true, inlineVol: false };
    let used = coreWidth;
    const full = canFullscreen && used + fullW <= rowWidth;
    if (full) used += fullW;
    const speed = t.rate !== 1 || used + speedW <= rowWidth;
    if (speed) used += speedW;
    const inlineVol = rowWidth - used >= INLINE_VOL_SLIDER_PX;
    return { full, speed, inlineVol };
  });
  const inlineVolume = $derived(fit.inlineVol);

  function onVolumeWheel(event: WheelEvent): void {
    if (event.deltaY === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const next = Math.round(Math.min(1, Math.max(0, t.volume + (event.deltaY < 0 ? 0.05 : -0.05))) * 100) / 100;
    session.execute({ type: 'setVolume', volume: next });
    onFeedback?.(`Volume ${Math.round(next * 100)}%`, '↑ ↓');
  }
  const showSpeed = $derived(fit.speed);
  const showFullscreen = $derived(fit.full);

  function setRate(rate: number): void {
    const next = Math.round(Math.min(RATE_MAX, Math.max(RATE_MIN, rate)) * 20) / 20;
    session.execute({ type: 'setRate', rate: next });
    onFeedback?.(`Speed ${next}×`);
  }

  function onSpeedWheel(event: WheelEvent): void {
    if (!event.deltaY) return;
    event.preventDefault();
    setRate(t.rate + (event.deltaY < 0 ? 1 : -1) * (event.shiftKey ? RATE_FINE : 0.25));
  }

  function stepBy(dir: 1 | -1): void {
    if (step.frames) session.execute({ type: 'step', frames: dir * step.frames });
    else session.execute({ type: 'skip', seconds: dir * step.seconds });
  }

  function neighbour(direction: 1 | -1): void {
    const word = direction === 1 ? 'Next' : 'Previous';
    const key = direction === 1 ? 'Shift+N' : 'Shift+P';
    if (!onNeighbour) { onFeedback?.(`No ${word.toLowerCase()} video in this folder`); return; }
    onNeighbour(direction);
    onFeedback?.(`${word} video in folder`, key);
  }

  function cycleStep(): void {
    const next = STEP_CHOICES[(STEP_CHOICES.indexOf(stepValue) + 1) % STEP_CHOICES.length]!;
    if (stepSize) stepSize.set(next); else ownStep = next;
    onFeedback?.(`Step ${stepOf(next).name}`);
  }

  const timeFull = $derived.by(() => {
    const dur = effectiveDuration(snap);
    if (timeMode === 1) return `${formatTimecode(snap.frame, snap.fps)} / ${formatTimecode(Math.max(0, snap.frames - 1), snap.fps)}`;
    if (timeMode === 2) return `f${Math.round(snap.frame)} / ${Math.max(0, Math.round(snap.frames))}`;
    return `${formatClock(snap.time)} / ${formatClock(dur)}`;
  });
  const timeShort = $derived(timeFull.split(' / ')[0] ?? timeFull);
  // Last resort of the priority shed: when even the core controls do not fit (wide fonts, 360 px), the readout drops the duration instead of clipping.
  const compactTime = $derived(rowWidth > 0 && coreWidth > rowWidth);
  const timeText = $derived(compactTime ? timeShort : timeFull);

  function cycleTimeMode(): void {
    const next = ((timeMode + 1) % 3) as 0 | 1 | 2;
    if (timeDisplay) timeDisplay.set(next); else ownTimeMode = next;
    const names = ['Time', 'Timecode', 'Frames'] as const;
    onFeedback?.(`Readout: ${names[next]}`);
  }
</script>

{#snippet stepBadge(reveal: string)}
  <button
    type="button"
    data-step-badge
    aria-label="Step size: {step.name} (click to change)"
    title="Step size: {step.name} · click: 1f / 5f / 1s / 5s / 10s"
    onclick={cycleStep}
    class={[
      'vpe-focus-ring absolute -top-[7px] left-1/2 z-divider inline-flex h-[13px] -translate-x-1/2 cursor-pointer items-center',
      'rounded-full border border-sep bg-bg px-1 font-mono text-[9px] leading-none text-dim tabular-nums',
      'transition-opacity duration-150 hover:border-bd-active hover:text-fg focus-visible:opacity-100',
      stepIsFrame ? ['opacity-0', reveal] : 'opacity-100',
    ]}
  >
    {step.text}
  </button>
{/snippet}

<div
  data-player-bar
  class={[
    'box-border flex w-full min-w-0 flex-col gap-1 px-2 pt-1 pb-[5px] font-sans text-fg',
    floating
      ? 'rounded-card border border-bd-subtle bg-surface-float/85 shadow-high backdrop-blur-md'
      : 'border-t border-divider bg-(--vpe-widget-bg,var(--vpe-bg))',
  ]}
>
  {#if inspection && xrayOn}
    <XrayStrip {inspection} />
  {/if}
  <SeekBar {session} {clock} {preview} {leavePreview} chapters={xrayOn ? (chapterList?.current ?? []) : []} />
  <div data-bar-row {@attach observeRow} class="flex h-[30px] min-w-0 items-center gap-1">
    <span class="group/prev relative inline-flex shrink-0">
      <IconButton data-testid="prev" label={!stepIsFrame ? `Back ${step.name}` : 'Previous frame'}
        oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); neighbour(-1); }}
        onclick={() => { stepBy(-1); onFeedback?.(`Back ${step.name}`, ','); }}>
        <StepBack size={ICON_SIZE} />
      </IconButton>
      {@render stepBadge('group-hover/prev:opacity-100 group-focus-within/prev:opacity-100')}
    </span>
    <IconButton data-testid="play" label={snap.playing ? 'Pause' : 'Play'}
      onclick={() => { session.execute({ type: 'togglePlay' }); onFeedback?.(snap.playing ? 'Paused' : 'Playing', 'Space'); }}>
      {#if snap.playing}<Pause size={ICON_SIZE} />{:else}<Play size={ICON_SIZE} />{/if}
    </IconButton>
    <span class="group/next relative inline-flex shrink-0">
      <IconButton data-testid="next" label={!stepIsFrame ? `Forward ${step.name}` : 'Next frame'}
        oncontextmenu={(e) => { e.preventDefault(); e.stopPropagation(); neighbour(1); }}
        onclick={() => { stepBy(1); onFeedback?.(`Forward ${step.name}`, '.'); }}>
        <StepForward size={ICON_SIZE} />
      </IconButton>
      {@render stepBadge('group-hover/next:opacity-100 group-focus-within/next:opacity-100')}
    </span>

    {#if inlineVolume}
      <div class="group/vol flex shrink-0 items-center" onwheel={onVolumeWheel}>
        <IconButton data-testid="mute" label={muteLabel} pressed={t.muted}
          onclick={() => { session.execute({ type: 'toggleMute' }); onFeedback?.(t.muted ? 'Unmuted' : 'Muted', 'M'); }}>
          {#if t.muted || unlocks || t.volume === 0}<VolumeX size={ICON_SIZE} />{:else if t.volume < 0.5}<Volume1 size={ICON_SIZE} />{:else}<Volume2 size={ICON_SIZE} />{/if}
        </IconButton>
        <div data-vol-slider class="mr-1 flex w-[72px] items-center overflow-hidden opacity-100">
          <Slider label="Volume level" min={0} max={100} step={1} value={volumePct}
            onChange={(v) => { session.execute({ type: 'setVolume', volume: v / 100 }); onFeedback?.(`Volume ${v}%`, '↑ ↓'); }} />
        </div>
      </div>
    {:else}
      <span class="inline-flex shrink-0" onwheel={onVolumeWheel}>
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
      </span>
    {/if}

    <button
      type="button"
      data-timecode
      aria-label="Time display (click to cycle format)"
      title="Click: time / timecode / frames"
      onclick={cycleTimeMode}
      class="vpe-focus-ring inline-flex h-[30px] shrink-0 cursor-pointer items-center gap-1.5 truncate rounded-btn border-0 bg-transparent px-1.5 font-mono text-[12px] whitespace-nowrap text-fg tabular-nums hover:bg-hover"
    >
      {#if clockLetter}<span data-clock-letter class="font-semibold text-dim">{`${clockLetter} `}</span>{/if}<span>{timeText}</span>
    </button>

    <span data-spacer class="min-w-0 flex-1" aria-hidden="true"></span>

    {#if onOpenTool && abActive}
      <button
        type="button"
        data-active-tool="ab"
        aria-label="A–B Range options"
        title="Open A–B Loop in Tools"
        onclick={() => onOpenTool('ab')}
        class="vpe-focus-ring inline-flex h-[30px] shrink-0 cursor-pointer items-center gap-1 rounded-btn border border-bd-subtle bg-fill-subtle px-2 font-mono text-[11px] text-fg hover:bg-hover"
      >
        <span>{t.ab.a && t.ab.b ? 'A–B' : t.ab.a ? 'A·' : '·B'}</span>
      </button>
    {/if}

    {#if onOpenTool}
      {#if comparing || adding}
        <button
          type="button"
          data-active-tool="compare"
          aria-label="Compare options"
          title={adding ? 'Add mode active — click to open Compare in Tools' : 'Open Compare in Tools'}
          onclick={() => onOpenTool('compare')}
          class="vpe-focus-ring relative inline-flex h-[30px] shrink-0 cursor-pointer items-center gap-1.5 rounded-btn border border-bd-subtle bg-fill-subtle px-2 font-sans text-[11px] text-fg hover:bg-hover"
        >
          <Columns2 size={13} aria-hidden="true" />
          <span class="font-mono text-[11px] tabular-nums">{compareChipLabel}</span>
          {#if adding}
            <span data-dot aria-hidden="true" class="inline-block size-1.5 rounded-full bg-focus"></span>
          {/if}
        </button>
      {/if}
    {:else if comparing}
      <ComparePopover {session} />
    {/if}

    {#if pictureChip}
      <button
        type="button"
        data-picture-chip
        aria-label={picture.zoomed ? `Zoom ${pictureChip} (click to reset zoom)` : `Picture ${pictureChip} (click to return to Fit)`}
        title={picture.zoomed ? 'Zoomed — click to reset zoom' : 'Click to return to Fit'}
        onclick={resetPicture}
        class="vpe-focus-ring inline-flex h-[30px] shrink-0 cursor-pointer items-center rounded-btn border border-transparent bg-transparent px-1.5 font-mono text-[11px] text-dim tabular-nums hover:bg-hover hover:text-fg"
      >
        {pictureChip}
      </button>
    {/if}

    {#if tracks && audioTracks.length > 1}
      <Popover label="Audio track" side="top" align="end">
        {#snippet icon()}
          <span data-audio-trigger class="inline-flex items-center gap-1">
            <AudioLines size={ICON_SIZE} aria-hidden="true" />
            {#if activeAudio?.short}<span data-track-tag class="font-mono text-[10.5px] leading-none uppercase">{activeAudio.short}</span>{/if}
          </span>
        {/snippet}
        <div class="flex w-[200px] flex-col gap-0.5 font-sans text-[12px]">
          <div class="px-2 py-1 text-[11px] font-semibold tracking-wider text-dim uppercase">Audio track</div>
          {#each audioTracks as track (track.id)}
            {@const active = track.id === trackView?.current.activeAudioId}
            <button
              type="button"
              role="radio"
              aria-checked={active}
              onclick={() => { tracks.selectAudio(track.id); onFeedback?.(`Audio: ${track.label}`); }}
              class={[
                'vpe-focus-ring flex h-[28px] w-full cursor-pointer items-center justify-between gap-2 rounded-btn border border-transparent px-2 text-left text-fg hover:bg-row-hover',
                active ? 'bg-hover font-medium' : 'bg-transparent',
              ]}
            >
              <span class="min-w-0 truncate">{track.label}{#if track.detail}<span class="ml-1 text-[11px] text-dim">{track.detail}</span>{/if}</span>
              {#if active}<Check size={13} class="shrink-0 text-fg" aria-hidden="true" />{/if}
            </button>
          {/each}
        </div>
      </Popover>
    {/if}

    {#if tracks && (subTracks.length > 0 || tracks.loadSubtitleFile) && !comparing}
      <Popover label="Subtitles" side="top" align="end">
        {#snippet icon()}
          <span data-cc-trigger data-active={activeSubId !== null ? '' : undefined}
            class={['inline-flex items-center gap-1', activeSubId !== null ? 'text-fg' : 'text-dim']}>
            <Captions size={ICON_SIZE} aria-hidden="true" />
            {#if activeSubId !== null && activeSub?.short}<span data-track-tag class="font-mono text-[10.5px] leading-none uppercase">{activeSub.short}</span>{/if}
          </span>
        {/snippet}
        <div class="flex w-[210px] flex-col gap-0.5 font-sans text-[12px]">
          <div class="px-2 py-1 text-[11px] font-semibold tracking-wider text-dim uppercase">Subtitles</div>
          {#if subTracks.length === 0}
            <div data-no-subtitles class="px-2 py-1 text-[11px] text-dim">No subtitle tracks in this video</div>
          {:else}
          <button
            type="button"
            role="radio"
            aria-checked={activeSubId === null}
            onclick={() => { tracks.selectSubtitle(null); onFeedback?.('Subtitles off'); }}
            class={[
              'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between rounded-btn border border-transparent px-2 text-left text-fg hover:bg-row-hover',
              activeSubId === null ? 'bg-hover font-medium' : 'bg-transparent',
            ]}
          >
            <span>Off</span>
            {#if activeSubId === null}<Check size={13} class="shrink-0 text-fg" aria-hidden="true" />{/if}
          </button>
          {#each subTracks as track (track.id)}
            {@const active = track.id === activeSubId}
            <button
              type="button"
              role="radio"
              aria-checked={active}
              onclick={() => { tracks.selectSubtitle(track.id); onFeedback?.(`Subtitles: ${track.label}`); }}
              class={[
                'vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center justify-between gap-2 rounded-btn border border-transparent px-2 text-left text-fg hover:bg-row-hover',
                active ? 'bg-hover font-medium' : 'bg-transparent',
              ]}
            >
              <span class="min-w-0 truncate">{track.label}{#if track.detail}<span class="ml-1 text-[11px] text-dim">{track.detail}</span>{/if}</span>
              {#if active}<Check size={13} class="shrink-0 text-fg" aria-hidden="true" />{/if}
            </button>
          {/each}
          {/if}
          {#if subTracks.length > 0}
          <div class="my-1 h-px bg-sep" role="separator"></div>
          <div class="flex h-[26px] items-center justify-between px-2 text-[11px]">
            <span class="text-dim">Delay</span>
            <div class="flex items-center gap-1">
              <IconButton size="xs" label="Earlier subtitles" onclick={() => tracks.adjustSubtitleDelay(-0.1)}>
                <Minus size={11} />
              </IconButton>
              <span class="min-w-[4.5ch] text-center font-mono text-[11px] tabular-nums">{subDelay >= 0 ? `+${subDelay.toFixed(1)}` : subDelay.toFixed(1)}s</span>
              <IconButton size="xs" label="Later subtitles" onclick={() => tracks.adjustSubtitleDelay(0.1)}>
                <Plus size={11} />
              </IconButton>
            </div>
          </div>
          {/if}
          {#if subtitles && subLook}
            {@const size = subLook.current.sizePct}
            <div class="my-1 h-px bg-sep" role="separator"></div>
            <div class="flex h-[26px] items-center justify-between px-2 text-[11px]">
              <span class="text-dim">Size</span>
              <div role="group" aria-label="Subtitle size" class="flex items-center gap-1">
                <IconButton size="xs" label="Smaller subtitles" disabled={size <= SUB_SIZE_MIN} onclick={() => subtitles.adjustSize(-1)}>
                  <Minus size={11} />
                </IconButton>
                <output data-subtitle-size class="min-w-[4.5ch] text-center font-mono text-[11px] tabular-nums">{size}%</output>
                <IconButton size="xs" label="Larger subtitles" disabled={size >= SUB_SIZE_MAX} onclick={() => subtitles.adjustSize(1)}>
                  <Plus size={11} />
                </IconButton>
              </div>
            </div>
            <div class="flex min-h-[34px] items-center justify-between gap-2 px-2 text-[11px]">
              <span class="text-dim">Background</span>
              <SegmentedControl label="Subtitle background" value={subLook.current.background} options={subBackgroundOptions}
                onChange={(background) => subtitles.setBackground(background)} />
            </div>
          {/if}
          {#if tracks.loadSubtitleFile}
            <div class="my-1 h-px bg-sep" role="separator"></div>
            <button
              type="button"
              onclick={() => tracks.loadSubtitleFile?.()}
              class="vpe-focus-ring flex h-[26px] w-full cursor-pointer items-center rounded-btn border border-transparent bg-transparent px-2 text-left text-[11px] text-dim hover:bg-row-hover hover:text-fg"
            >
              Load subtitle file…
            </button>
          {/if}
        </div>
      </Popover>
    {/if}

    {#if showSpeed}
      <span data-opt="speed" class="relative inline-flex shrink-0 items-center" onwheel={onSpeedWheel}>
        <Popover label="Playback speed" side="top" align="end">
          {#snippet icon()}<span class="font-mono text-[11px] tabular-nums">{rateText}</span>{/snippet}
          <div class="flex w-[216px] flex-col gap-2 font-sans text-[12px]">
            <div class="flex items-center justify-between">
              <span class="font-medium text-fg">Speed · <span class="font-mono tabular-nums">{rateText}</span></span>
            </div>
            <div class="grid grid-cols-4 gap-1">
              {#each RATES as rate (rate)}
                <button
                  type="button"
                  aria-pressed={t.rate === rate}
                  onclick={() => setRate(rate)}
                  class={[
                    'vpe-focus-ring h-[24px] cursor-pointer rounded-btn border font-mono text-[11px] tabular-nums',
                    t.rate === rate ? 'border-bd-active bg-hover font-semibold text-fg' : 'border-bd-subtle bg-fill-subtle text-fg hover:bg-hover',
                  ]}
                >
                  {rate}×
                </button>
              {/each}
            </div>
            <div class="flex items-center gap-1">
              <IconButton label="Slower" class="h-[24px] min-w-[24px] px-0" disabled={t.rate <= RATE_MIN}
                onclick={() => setRate(t.rate - RATE_FINE)}>
                <Minus size={12} />
              </IconButton>
              <Slider label="Playback speed slider" min={RATE_MIN * 20} max={RATE_MAX * 20} step={1} value={rateSliderVal}
                onChange={(v) => setRate(v / 20)} />
              <IconButton label="Faster" class="h-[24px] min-w-[24px] px-0" disabled={t.rate >= RATE_MAX}
                onclick={() => setRate(t.rate + RATE_FINE)}>
                <Plus size={12} />
              </IconButton>
            </div>
          </div>
        </Popover>
        {#if t.rate !== 1}
          <button
            type="button"
            aria-label="Reset speed to 1×"
            title="Reset speed to 1×"
            onclick={() => { session.execute({ type: 'setRate', rate: 1 }); onFeedback?.('Speed 1×'); }}
            class="vpe-focus-ring absolute -top-[6px] left-1/2 z-divider inline-flex h-[13px] -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-sep bg-bg px-1 text-dim hover:border-bd-active hover:text-fg"
          >
            <RotateCcw size={9} aria-hidden="true" />
          </button>
        {/if}
      </span>
    {/if}

    {#if qualityLabel && onOpenQuality}
      <button
        type="button"
        data-quality-chip
        data-transcode-chip
        aria-label="Quality ({qualityLabel})"
        title="Quality — click to change"
        onclick={onOpenQuality}
        class="vpe-focus-ring inline-flex h-[30px] shrink-0 cursor-pointer items-center rounded-btn border border-transparent bg-transparent px-1.5 font-mono text-[11px] text-fg tabular-nums hover:bg-hover"
      >
        {qualityLabel}
      </button>
    {/if}

    <IconButton label="Settings" pressed={settingsOpen}
      onclick={() => { session.execute({ type: 'togglePanel', panel: 'settings' }); }}>
      <Settings size={ICON_SIZE} />
    </IconButton>

    {#if showFullscreen}
      <span data-opt="full" class="inline-flex shrink-0">
        <IconButton label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} pressed={fullscreen}
          onclick={() => { session.execute({ type: 'toggleFullscreen' }); onFeedback?.(fullscreen ? 'Exited fullscreen' : 'Fullscreen', 'F'); }}>
          {#if fullscreen}<Minimize size={ICON_SIZE} />{:else}<Maximize size={ICON_SIZE} />{/if}
        </IconButton>
      </span>
    {/if}
  </div>
</div>
