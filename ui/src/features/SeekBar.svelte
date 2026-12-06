<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import { effectiveDuration, formatClock, type PlaybackClockSnapshot } from '../lib/clock';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, keepKeysLocal } from '../lib/keys';
  import type { ISessionController, SessionCommand } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    label?: string;
  }

  let { session, clock, label = 'Seek' }: Props = $props();

  const PAGE_SECONDS = 10;
  const keepSeekKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);

  const now = $derived(fromSignal(clock));
  const transport = $derived(fromSignal(session.transport));

  let track = $state<HTMLElement>();
  let pointerId = $state<number | null>(null);
  let dragTime = $state<number | null>(null);
  let hover = $state<{ seconds: number; ratio: number; width: number } | null>(null);

  const usable = (v: number): boolean => Number.isFinite(v) && v > 0;
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

  const snap = $derived(now.current);
  const fps = $derived(usable(snap.fps) ? snap.fps : 0);
  const frames = $derived(usable(snap.frames) ? Math.floor(snap.frames) : 0);
  const byFrame = $derived(frames > 0 && fps > 0);
  const duration = $derived(effectiveDuration(snap));
  const maxFrame = $derived(Math.max(0, frames - 1));
  const clockTime = $derived(Number.isFinite(snap.time) ? clamp(snap.time, 0, duration) : 0);
  const clockFrame = $derived(Number.isFinite(snap.frame) ? clamp(Math.round(snap.frame), 0, maxFrame) : 0);
  const shownTime = $derived(dragTime ?? clockTime);
  const shownFrame = $derived(dragTime === null ? clockFrame : clamp(Math.round(dragTime * fps), 0, maxFrame));
  const ab = $derived(transport.current.ab);
  const scrubbing = $derived(dragTime !== null);
  const hoverFrame = $derived(hover && byFrame ? clamp(Math.round(hover.seconds * fps), 0, maxFrame) : null);
  const previewLeft = $derived.by(() => {
    if (!hover || !hover.width) return '50%';
    const half = scrubbing ? 42 : 66;
    const px = clamp(hover.ratio * hover.width, half, Math.max(half, hover.width - half));
    return `${px}px`;
  });

  const valueMax = $derived(byFrame ? maxFrame : round2(duration));
  const valueNow = $derived(byFrame ? shownFrame : round2(shownTime));

  function round2(v: number): number {
    return Math.round(v * 100) / 100;
  }

  function pct(seconds: number): string {
    return `${duration ? clamp((seconds / duration) * 100, 0, 100) : 0}%`;
  }

  function timeAt(clientX: number): number {
    if (!track) return 0;
    const box = track.getBoundingClientRect();
    return box.width ? clamp((clientX - box.left) / box.width, 0, 1) * duration : 0;
  }

  function updateHover(clientX: number): void {
    if (!track || !duration) { hover = null; return; }
    const box = track.getBoundingClientRect();
    if (!box.width) { hover = null; return; }
    const ratio = clamp((clientX - box.left) / box.width, 0, 1);
    hover = { seconds: ratio * duration, ratio, width: box.width };
  }

  function scrub(event: PointerEvent): void {
    const seconds = timeAt(event.clientX);
    dragTime = seconds;
    updateHover(event.clientX);
    session.execute({ type: 'seekTime', seconds });
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || pointerId !== null || !duration || !track) return;
    event.preventDefault();
    pointerId = event.pointerId;
    track.focus({ preventScroll: true });
    track.setPointerCapture(event.pointerId);
    scrub(event);
  }

  function onPointerMove(event: PointerEvent): void {
    if (event.pointerId === pointerId) scrub(event);
    else if (pointerId === null && event.pointerType !== 'touch') updateHover(event.clientX);
  }

  function onPointerLeave(): void {
    if (pointerId === null) hover = null;
  }

  function release(event: PointerEvent): void {
    if (event.pointerId !== pointerId) return;
    pointerId = null;
    dragTime = null;
  }

  function keyCommand(key: string): SessionCommand | null {
    switch (key) {
      case 'ArrowRight': case 'ArrowUp': return byFrame ? { type: 'step', frames: 1 } : { type: 'skip', seconds: 1 };
      case 'ArrowLeft': case 'ArrowDown': return byFrame ? { type: 'step', frames: -1 } : { type: 'skip', seconds: -1 };
      case 'PageUp': return { type: 'skip', seconds: PAGE_SECONDS };
      case 'PageDown': return { type: 'skip', seconds: -PAGE_SECONDS };
      case 'Home': return byFrame ? { type: 'seekFrame', frame: 0 } : { type: 'seekTime', seconds: 0 };
      case 'End': return byFrame ? { type: 'seekFrame', frame: maxFrame } : { type: 'seekTime', seconds: duration };
      default: return null;
    }
  }

  function onKeyDown(event: KeyboardEvent): void {
    keepSeekKeys(event);
    const command = duration ? keyCommand(event.key) : null;
    if (!command) return;
    event.preventDefault();
    session.execute(command);
  }
</script>

<div
  bind:this={track}
  role="slider"
  tabindex="0"
  aria-label={label}
  aria-valuemin={0}
  aria-valuemax={valueMax}
  aria-valuenow={valueNow}
  aria-valuetext="{formatClock(shownTime)} of {formatClock(duration)}"
  aria-disabled={duration ? undefined : 'true'}
  data-scrubbing={dragTime === null ? undefined : ''}
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerleave={onPointerLeave}
  onpointerup={release}
  onpointercancel={release}
  onlostpointercapture={release}
  onkeydown={onKeyDown}
  class={[
    'vpe-focus-ring relative box-border h-[16px] w-full shrink-0 touch-none rounded-btn select-none',
    duration ? 'cursor-pointer' : 'cursor-default opacity-40',
  ]}
>
  {#if hover && duration}
    <div
      data-seek-preview
      aria-hidden="true"
      style:left={previewLeft}
      class="vpe-card pointer-events-none absolute bottom-[22px] z-[10] flex -translate-x-1/2 flex-col items-center gap-1 p-1 shadow-low"
    >
      {#if !scrubbing}
        <div
          class="relative flex h-[64px] w-[114px] items-end justify-between overflow-hidden rounded-[4px] border border-bd-subtle bg-bg px-1.5 py-1"
        >
          <span class="font-mono text-[9px] text-dim">preview</span>
          {#if hoverFrame !== null}
            <span class="font-mono text-[9px] text-fg tabular-nums">#{hoverFrame}</span>
          {/if}
        </div>
      {/if}
      <span class="px-1 font-mono text-[11px] whitespace-nowrap text-fg tabular-nums">
        {formatClock(hover.seconds)}{hoverFrame !== null ? ` · f${hoverFrame}` : ''}
      </span>
    </div>
  {/if}
  <svg class="pointer-events-none absolute inset-0 size-full overflow-visible" aria-hidden="true">
    <rect y="6" height="4" width="100%" rx="2" class="fill-bd-subtle" />
    <rect data-seek-buffered y="6" height="4" width={pct(usable(snap.bufferedEnd) ? snap.bufferedEnd : 0)} rx="2" class="fill-bd-subtle" />
    {#if duration && ab.a && ab.b && ab.b.time > ab.a.time}
      <rect data-seek-ab y="5" height="6" x={pct(ab.a.time)} width={pct(ab.b.time - ab.a.time)} class="fill-focus opacity-50" />
    {/if}
    <rect data-seek-played y="6" height="4" width={pct(shownTime)} rx="2" class="fill-fg" />
    {#if duration && ab.a}
      <rect data-seek-a y="2" height="12" width="2" x={pct(ab.a.time)} transform="translate(-1 0)" class="fill-focus" />
    {/if}
    {#if duration && ab.b}
      <rect data-seek-b y="2" height="12" width="2" x={pct(ab.b.time)} transform="translate(-1 0)" class="fill-focus" />
    {/if}
    <circle data-seek-thumb cx={pct(shownTime)} cy="8" r="6" class="fill-fg" />
  </svg>
</div>
