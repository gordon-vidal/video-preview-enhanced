<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import { formatClock, type PlaybackClockSnapshot } from '../lib/clock';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, keepKeysLocal } from '../lib/keys';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    label?: string;
  }

  let { session, clock, label = 'Seek' }: Props = $props();

  const PAGE_SECONDS = 10;
  const keepSeekKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS]);

  const now = $derived(fromSignal(clock));
  const transport = $derived(fromSignal(session.transport));

  let track = $state<HTMLElement>();
  let dragTime = $state<number | null>(null);

  const snap = $derived(now.current);
  const duration = $derived(snap.duration > 0 ? snap.duration : 0);
  const maxFrame = $derived(Math.max(0, snap.frames - 1));
  const shownTime = $derived(dragTime ?? snap.time);
  const shownFrame = $derived(dragTime === null ? snap.frame : frameAt(dragTime));
  const ab = $derived(transport.current.ab);

  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

  function frameAt(seconds: number): number {
    return snap.fps > 0 ? clamp(Math.floor(seconds * snap.fps + 1e-6), 0, maxFrame) : 0;
  }

  function pct(seconds: number): string {
    return `${duration ? clamp((seconds / duration) * 100, 0, 100) : 0}%`;
  }

  function timeAt(clientX: number): number {
    if (!track) return 0;
    const box = track.getBoundingClientRect();
    return box.width ? clamp((clientX - box.left) / box.width, 0, 1) * duration : 0;
  }

  function scrub(event: PointerEvent): void {
    const seconds = timeAt(event.clientX);
    dragTime = seconds;
    session.execute({ type: 'seekTime', seconds });
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || !duration || !track) return;
    event.preventDefault();
    track.focus({ preventScroll: true });
    track.setPointerCapture(event.pointerId);
    scrub(event);
  }

  function onPointerMove(event: PointerEvent): void {
    if (dragTime !== null) scrub(event);
  }

  function release(): void {
    dragTime = null;
  }

  function onKeyDown(event: KeyboardEvent): void {
    keepSeekKeys(event);
    if (!duration) return;
    switch (event.key) {
      case 'ArrowRight': case 'ArrowUp': session.execute({ type: 'step', frames: 1 }); break;
      case 'ArrowLeft': case 'ArrowDown': session.execute({ type: 'step', frames: -1 }); break;
      case 'PageUp': session.execute({ type: 'skip', seconds: PAGE_SECONDS }); break;
      case 'PageDown': session.execute({ type: 'skip', seconds: -PAGE_SECONDS }); break;
      case 'Home': session.execute({ type: 'seekFrame', frame: 0 }); break;
      case 'End': session.execute({ type: 'seekFrame', frame: maxFrame }); break;
      default: return;
    }
    event.preventDefault();
  }
</script>

<div
  bind:this={track}
  role="slider"
  tabindex="0"
  aria-label={label}
  aria-valuemin={0}
  aria-valuemax={maxFrame}
  aria-valuenow={shownFrame}
  aria-valuetext="{formatClock(shownTime)} of {formatClock(duration)}"
  aria-disabled={duration ? undefined : 'true'}
  data-scrubbing={dragTime === null ? undefined : ''}
  onpointerdown={onPointerDown}
  onpointermove={onPointerMove}
  onpointerup={release}
  onpointercancel={release}
  onlostpointercapture={release}
  onkeydown={onKeyDown}
  class="vpe-focus-ring relative box-border h-[16px] w-full shrink-0 cursor-pointer touch-none rounded-btn select-none"
>
  <svg class="pointer-events-none absolute inset-0 size-full overflow-visible" aria-hidden="true">
    <rect y="6" height="4" width="100%" rx="2" class="fill-bd-subtle" />
    <rect data-seek-buffered y="6" height="4" width={pct(snap.bufferedEnd)} rx="2" class="fill-bd-subtle" />
    {#if ab.a && ab.b}
      <rect data-seek-ab y="5" height="6" x={pct(ab.a.time)} width={pct(Math.max(0, ab.b.time - ab.a.time))} class="fill-focus opacity-50" />
    {/if}
    <rect data-seek-played y="6" height="4" width={pct(shownTime)} rx="2" class="fill-fg" />
    <circle data-seek-thumb cx={pct(shownTime)} cy="8" r="6" class="fill-fg" />
  </svg>
</div>
