<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import type { Attachment } from 'svelte/attachments';
  import { effectiveDuration, formatClock, type PlaybackClockSnapshot } from '../lib/clock';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, keepKeysLocal } from '../lib/keys';
  import type { ISessionController, SessionCommand } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    label?: string;
    /** Paints the picture at `seconds` into the hover preview; false when it has none. */
    preview?: (target: HTMLCanvasElement, seconds: number) => boolean;
  }

  type PinEnd = 'a' | 'b';
  interface PinDrag {
    readonly end: PinEnd;
    readonly pointerId: number;
    readonly el: HTMLElement;
    readonly seconds: number;
  }

  let { session, clock, label = 'Seek', preview }: Props = $props();

  const PAGE_SECONDS = 10;
  const keepSeekKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);

  const now = $derived(fromSignal(clock));
  const transport = $derived(fromSignal(session.transport));

  let track = $state<HTMLElement>();
  let previewEl = $state<HTMLElement>();
  let pointerId = $state<number | null>(null);
  let dragTime = $state<number | null>(null);
  let hover = $state<{ seconds: number; ratio: number; width: number } | null>(null);
  let pinDrag = $state.raw<PinDrag | null>(null);
  let seekMenu = $state<{ x: number; seconds: number; frame: number } | null>(null);

  function onContextMenu(event: MouseEvent): void {
    if (!duration || !track) return;
    event.preventDefault();
    event.stopPropagation();
    const box = track.getBoundingClientRect();
    const ratio = box.width ? clamp((event.clientX - box.left) / box.width, 0, 1) : 0;
    const seconds = ratio * duration;
    const frame = byFrame ? clamp(Math.round(seconds * fps), 0, maxFrame) : Math.round(seconds * 30);
    const x = clamp(event.clientX - box.left, 76, Math.max(76, box.width - 76));
    seekMenu = { x, seconds, frame };
  }

  $effect(() => {
    if (!seekMenu) return;
    const close = (): void => { seekMenu = null; };
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey, true);
    };
  });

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
  const aTime = $derived(pinDrag?.end === 'a' ? pinDrag.seconds : (ab.a?.time ?? null));
  const bTime = $derived(pinDrag?.end === 'b' ? pinDrag.seconds : (ab.b?.time ?? null));
  const pins = $derived(
    ([['a', aTime], ['b', bTime]] as const).filter((p): p is readonly [PinEnd, number] => p[1] !== null),
  );
  const hoverFrame = $derived(hover && byFrame ? clamp(Math.round(hover.seconds * fps), 0, maxFrame) : null);
  let previewWidth = $state(0);
  $effect(() => {
    const el = previewEl;
    if (!el) { previewWidth = 0; return; }
    previewWidth = el.offsetWidth;
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => { previewWidth = el.offsetWidth; });
    ro.observe(el);
    return () => ro.disconnect();
  });
  const previewLeft = $derived.by(() => {
    if (!hover || !hover.width) return '50%';
    const half = previewWidth ? previewWidth / 2 : 0;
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
    if (pointerId === null && !pinDrag) hover = null;
  }

  const frameSeconds = (seconds: number): number => clamp(Math.round(seconds * fps), 0, maxFrame) / fps;

  function onPinDown(end: PinEnd, event: PointerEvent): void {
    event.stopPropagation();
    if (event.button !== 0 || pinDrag || pointerId !== null || !duration || !byFrame) return;
    event.preventDefault();
    const el = event.currentTarget as HTMLElement;
    el.focus({ preventScroll: true });
    try { el.setPointerCapture(event.pointerId); } catch { /* synthetic pointer */ }
    pinDrag = { end, pointerId: event.pointerId, el, seconds: frameSeconds(timeAt(event.clientX)) };
    updateHover(event.clientX);
  }

  function onPinMove(event: PointerEvent): void {
    if (!pinDrag || event.pointerId !== pinDrag.pointerId) return;
    event.stopPropagation();
    pinDrag = { ...pinDrag, seconds: frameSeconds(timeAt(event.clientX)) };
    updateHover(event.clientX);
  }

  function onPinUp(event: PointerEvent): void {
    event.stopPropagation();
    if (!pinDrag || event.pointerId !== pinDrag.pointerId) return;
    const { end } = pinDrag;
    const frame = Math.round(frameSeconds(timeAt(event.clientX)) * fps);
    endPinDrag();
    hover = null;
    session.execute({ type: 'setAbMark', end, frame });
  }

  function onPinCancel(event: PointerEvent): void {
    if (!pinDrag || event.pointerId !== pinDrag.pointerId) return;
    event.stopPropagation();
    endPinDrag();
  }

  function onPinKey(event: KeyboardEvent): void {
    if (!pinDrag || event.key !== 'Escape') return;
    event.stopPropagation();
    event.preventDefault();
    endPinDrag();
  }

  function endPinDrag(): void {
    const drag = pinDrag;
    if (!drag) return;
    pinDrag = null;
    try { if (drag.el.hasPointerCapture(drag.pointerId)) drag.el.releasePointerCapture(drag.pointerId); } catch { /* released */ }
  }

  $effect(() => () => endPinDrag());

  const paintThumb: Attachment<HTMLCanvasElement> = (canvas) => {
    const at = hover?.seconds;
    if (at !== undefined && preview) canvas.toggleAttribute('data-painted', preview(canvas, at));
  };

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
  oncontextmenu={onContextMenu}
  onkeydown={onKeyDown}
  class={[
    'vpe-focus-ring relative box-border h-[16px] w-full shrink-0 touch-none rounded-btn select-none',
    duration ? 'cursor-pointer' : 'cursor-default opacity-40',
  ]}
>
  {#if seekMenu}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <div
      role="menu"
      tabindex="-1"
      aria-label="Seek bar menu"
      data-seek-menu
      style:left="{seekMenu.x}px"
      onpointerdown={(e) => e.stopPropagation()}
      onclick={(e) => e.stopPropagation()}
      oncontextmenu={(e) => e.stopPropagation()}
      class="vpe-card absolute bottom-[22px] z-[25] flex w-[176px] -translate-x-1/2 flex-col py-1 font-sans text-[12px] shadow-high"
    >
      <button
        type="button"
        role="menuitem"
        onclick={() => { session.execute({ type: 'setAbMark', end: 'a', frame: seekMenu!.frame }); seekMenu = null; }}
        class="flex h-[26px] cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-2.5 text-left text-fg hover:bg-row-hover"
      >
        <span>Set A here</span>
        <span class="font-mono text-[11px] text-dim tabular-nums">{formatClock(seekMenu.seconds)}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onclick={() => { session.execute({ type: 'setAbMark', end: 'b', frame: seekMenu!.frame }); seekMenu = null; }}
        class="flex h-[26px] cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-2.5 text-left text-fg hover:bg-row-hover"
      >
        <span>Set B here</span>
        <span class="font-mono text-[11px] text-dim tabular-nums">{formatClock(seekMenu.seconds)}</span>
      </button>
      {#if ab.a || ab.b}
        <div class="my-1 h-px bg-sep" role="separator"></div>
        <button
          type="button"
          role="menuitem"
          onclick={() => { session.execute({ type: 'clearAb' }); seekMenu = null; }}
          class="flex h-[26px] cursor-pointer items-center justify-between gap-2 border-0 bg-transparent px-2.5 text-left text-dim hover:bg-row-hover hover:text-fg"
        >
          <span>Clear A–B range</span>
        </button>
      {/if}
    </div>
  {/if}
  {#if hover && duration && !seekMenu}
    <div
      bind:this={previewEl}
      data-seek-preview
      aria-hidden="true"
      style:left={previewLeft}
      class="vpe-card pointer-events-none absolute bottom-[22px] z-[10] flex -translate-x-1/2 flex-col items-center gap-1 p-1 shadow-low"
    >
      {#if !scrubbing}
        <div
          data-seek-thumb-card
          class="relative flex h-[64px] w-[114px] items-end justify-between overflow-hidden rounded-[4px] border border-bd-subtle bg-bg px-1.5 py-1"
        >
          {#if preview}
            <canvas data-seek-thumbnail width="228" height="128" class="absolute inset-0 block size-full" {@attach paintThumb}></canvas>
          {:else}
            <span class="font-mono text-[9px] text-dim">preview</span>
          {/if}
          {#if hoverFrame !== null}
            <span class="relative ml-auto rounded-[3px] bg-bg px-0.5 font-mono text-[9px] text-fg tabular-nums opacity-85">#{hoverFrame}</span>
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
    <rect data-seek-buffered y="6" height="4" width={pct(usable(snap.bufferedEnd) ? snap.bufferedEnd : 0)} rx="2" class="fill-fg opacity-20" />
    {#if duration && aTime !== null && bTime !== null && bTime > aTime}
      <rect data-seek-ab y="5" height="6" x={pct(aTime)} width={pct(bTime - aTime)} class="fill-focus opacity-50" />
    {/if}
    <rect data-seek-played y="6" height="4" width={pct(shownTime)} rx="2" class="fill-fg" />
    {#if duration && aTime !== null}
      <rect data-seek-a y="2" height="12" width="2" x={pct(aTime)} transform="translate(-1 0)" class="fill-focus" />
    {/if}
    {#if duration && bTime !== null}
      <rect data-seek-b y="2" height="12" width="2" x={pct(bTime)} transform="translate(-1 0)" class="fill-focus" />
    {/if}
    <circle data-seek-thumb cx={pct(shownTime)} cy="8" r="6" class="fill-fg" />
  </svg>
  {#if duration}
    {#each pins as [end, seconds] (end)}
      {@const letter = end.toUpperCase()}
      <span
        role="slider"
        tabindex="-1"
        data-seek-pin={end}
        data-dragging={pinDrag?.end === end ? '' : undefined}
        aria-label="{letter} mark (drag to move)"
        aria-valuemin={0}
        aria-valuemax={valueMax}
        aria-valuenow={byFrame ? clamp(Math.round(seconds * fps), 0, maxFrame) : round2(seconds)}
        aria-valuetext={formatClock(seconds)}
        title="{letter} mark · drag to move, Esc cancels"
        style:left={pct(seconds)}
        onpointerdown={(e) => onPinDown(end, e)}
        onpointermove={onPinMove}
        onpointerup={onPinUp}
        onpointercancel={onPinCancel}
        onlostpointercapture={onPinCancel}
        onkeydown={onPinKey}
        onclick={(e) => e.stopPropagation()}
        class={[
          'group/pin absolute -top-[11px] z-[3] flex h-[27px] w-[14px] -translate-x-1/2 touch-none flex-col items-center outline-none',
          byFrame ? 'cursor-ew-resize' : 'cursor-default',
          end === 'b' && aTime !== null && Math.abs(seconds - aTime) < duration * 0.02 ? 'translate-x-[1px]' : '',
        ]}
      >
        <span
          class={[
            'inline-flex h-[11px] min-w-[11px] items-center justify-center rounded-[3px] bg-focus px-[2px] font-sans text-[8.5px]',
            'leading-none font-bold text-bg shadow-low transition-transform duration-100',
            'group-hover/pin:scale-110 group-focus-visible/pin:outline group-focus-visible/pin:outline-1 group-focus-visible/pin:outline-fg',
            pinDrag?.end === end ? 'scale-110' : '',
          ]}
        >{letter}</span>
        <span class="w-[2px] flex-1 bg-focus opacity-0 group-hover/pin:opacity-100" aria-hidden="true"></span>
      </span>
    {/each}
  {/if}
</div>
