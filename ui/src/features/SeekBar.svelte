<script lang="ts" module>
  /** Paints the picture at `seconds`, now or later (`shown` hears its frame); false when it has none. */
  export type SeekPreview = (target: HTMLCanvasElement, seconds: number, shown: (frame: number) => void) => boolean;
</script>

<script lang="ts">
  import type { ReadonlySignal } from '@preact/signals-core';
  import type { Attachment } from 'svelte/attachments';
  import { effectiveDuration, formatClock, type PlaybackClockSnapshot } from '../lib/clock';
  import { ARROW_KEYS, EDGE_KEYS, PAGE_KEYS, keepKeysLocal } from '../lib/keys';
  import type { ISessionController, SessionCommand } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import ContextMenu from '../primitives/ContextMenu.svelte';
  import MenuRow from '../primitives/MenuRow.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
    label?: string;
    preview?: SeekPreview;
    /** The preview closed (pointer out, a scrub, a menu, unmount): a paint still due must not land. */
    leavePreview?: (immediate: boolean) => void;
    /** Chapter starts (seconds) to tick on the track, with their titles in the hover preview; Codec X-ray shows them. */
    chapters?: readonly { readonly start: number; readonly title?: string }[];
  }

  type PinEnd = 'a' | 'b';
  interface TrackPoint {
    readonly seconds: number;
    readonly ratio: number;
    readonly width: number;
    readonly room: number;
    readonly clientX: number;
  }
  interface PinDrag {
    readonly end: PinEnd;
    readonly pointerId: number;
    readonly el: HTMLElement;
    readonly seconds: number;
  }

  let { session, clock, label = 'Seek', preview, leavePreview, chapters = [] }: Props = $props();

  const PAGE_SECONDS = 10;
  const THUMB_W = 228;
  const THUMB_H = 128;
  const THUMB_MIN_W = 64;
  const CARD_PAD_X = 12;
  const LIFT_AND_LABEL_Y = 52;
  const CHAPTER_Y = 21;
  const keepSeekKeys = keepKeysLocal([...ARROW_KEYS, ...EDGE_KEYS, ...PAGE_KEYS, ' ', 'Enter']);

  const now = $derived(fromSignal(clock));
  const transport = $derived(fromSignal(session.transport));

  let track = $state<HTMLElement>();
  let previewEl = $state<HTMLElement>();
  let pointerId = $state<number | null>(null);
  let dragTime = $state<number | null>(null);
  let hover = $state.raw<TrackPoint | null>(null);
  let pinDrag = $state.raw<PinDrag | null>(null);
  let menuOpen = $state(false);
  let seekMenu = $state<{ seconds: number; frame: number } | null>(null);

  function onOpenAt(event: MouseEvent): void {
    if (!track || !duration) return;
    const seconds = pointAt(event.clientX)?.seconds ?? 0;
    const frame = byFrame ? clamp(Math.round(seconds * fps), 0, maxFrame) : Math.round(seconds * 30);
    seekMenu = { seconds, frame };
  }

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
  const loading = $derived(transport.current.loading.length > 0);
  const aTime = $derived(pinDrag?.end === 'a' ? pinDrag.seconds : (ab.a?.time ?? null));
  const bTime = $derived(pinDrag?.end === 'b' ? pinDrag.seconds : (ab.b?.time ?? null));
  const pins = $derived(
    ([['a', aTime], ['b', bTime]] as const).filter((p): p is readonly [PinEnd, number] => p[1] !== null),
  );
  const hoverFrame = $derived(hover && byFrame ? clamp(Math.round(hover.seconds * fps), 0, maxFrame) : null);
  const ticks = $derived(duration ? chapters.filter((c) => c.start / duration > 0.001 && c.start < duration) : []);
  const hoverChapter = $derived.by(() => {
    if (!hover || !chapters.length) return null;
    let at: number | null = null;
    for (let i = 0; i < chapters.length; i++) if (chapters[i]!.start <= hover.seconds + 1e-3) at = i;
    return at === null ? null : chapters[at]!.title || `Chapter ${at + 1}`;
  });
  const labelW = $derived(clamp((hover?.width ?? THUMB_W) - CARD_PAD_X, THUMB_MIN_W, THUMB_W));
  const showChapter = $derived(!!hoverChapter && !!hover && hover.room >= LIFT_AND_LABEL_Y + CHAPTER_Y);
  const thumbFit = $derived.by(() => {
    if (!hover) return THUMB_W;
    const above = LIFT_AND_LABEL_Y + (showChapter ? CHAPTER_Y : 0);
    return Math.floor(Math.min(labelW, hover.width - CARD_PAD_X, ((hover.room - above) * THUMB_W) / THUMB_H));
  });
  const showThumb = $derived(!scrubbing && thumbFit >= THUMB_MIN_W);
  const thumbW = $derived(clamp(thumbFit, THUMB_MIN_W, THUMB_W));
  const thumbH = $derived(Math.floor((thumbW * THUMB_H) / THUMB_W));
  const hoverAt = $derived(hover?.seconds);
  $effect(() => {
    const el = track;
    if (!previewEl || !el) return;
    const view = el.ownerDocument.defaultView;
    const refit = (): void => {
      if (!hover || !duration) return;
      const at = pointAt(hover.clientX);
      if (!at || at.width !== hover.width || at.room !== hover.room || at.ratio !== hover.ratio || at.seconds !== hover.seconds) {
        hover = at;
      }
    };
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(refit);
    ro?.observe(el);
    view?.addEventListener('resize', refit);
    return () => { ro?.disconnect(); view?.removeEventListener('resize', refit); };
  });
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

  /** Measures the track: call it once per event, a second read can force another layout. */
  function pointAt(clientX: number): TrackPoint | null {
    if (!track || !duration) return null;
    const box = track.getBoundingClientRect();
    if (!box.width) return null;
    const ratio = clamp((clientX - box.left) / box.width, 0, 1);
    return { seconds: ratio * duration, ratio, width: box.width, room: box.top, clientX };
  }

  function capture(el: HTMLElement, id: number): void {
    try { el.setPointerCapture(id); } catch { /* synthetic pointer (the layer-3 probe) */ }
  }

  let seekFrame = 0;
  let soughtTime: number | null = null;

  function scrub(event: PointerEvent): void {
    hover = pointAt(event.clientX);
    if (hover) dragTime = hover.seconds;
  }

  function cancelSeekFrame(): void {
    if (seekFrame) cancelAnimationFrame(seekFrame);
    seekFrame = 0;
  }

  function seekNow(): void {
    cancelSeekFrame();
    if (dragTime === null || dragTime === soughtTime) return;
    soughtTime = dragTime;
    session.execute({ type: 'seekTime', seconds: dragTime });
  }

  function seekNextFrame(): void {
    seekFrame ||= requestAnimationFrame(() => { seekFrame = 0; seekNow(); });
  }

  $effect(() => cancelSeekFrame);

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || pointerId !== null || !duration || !track) return;
    event.preventDefault();
    pointerId = event.pointerId;
    track.focus({ preventScroll: true });
    capture(track, event.pointerId);
    soughtTime = null;
    scrub(event);
    seekNow();
  }

  function onPointerMove(event: PointerEvent): void {
    if (event.pointerId === pointerId) {
      scrub(event);
      seekNextFrame();
    } else if (pointerId === null && event.pointerType !== 'touch') hover = pointAt(event.clientX);
  }

  function onPointerLeave(): void {
    if (pointerId === null && !pinDrag) hover = null;
  }

  const frameSeconds = (seconds: number): number => clamp(Math.round(seconds * fps), 0, maxFrame) / fps;

  function onPinDown(end: PinEnd, event: PointerEvent): void {
    event.stopPropagation();
    if (event.button !== 0 || pinDrag || pointerId !== null || !duration || !byFrame) return;
    event.preventDefault();
    const at = pointAt(event.clientX);
    if (!at) return;
    const el = event.currentTarget as HTMLElement;
    el.focus({ preventScroll: true });
    capture(el, event.pointerId);
    pinDrag = { end, pointerId: event.pointerId, el, seconds: frameSeconds(at.seconds) };
    hover = at;
  }

  function onPinMove(event: PointerEvent): void {
    if (!pinDrag || event.pointerId !== pinDrag.pointerId) return;
    event.stopPropagation();
    hover = pointAt(event.clientX);
    if (hover) pinDrag = { ...pinDrag, seconds: frameSeconds(hover.seconds) };
  }

  function onPinUp(event: PointerEvent): void {
    event.stopPropagation();
    if (!pinDrag || event.pointerId !== pinDrag.pointerId) return;
    const { end } = pinDrag;
    const at = pointAt(event.clientX);
    const frame = Math.round((at ? frameSeconds(at.seconds) : pinDrag.seconds) * fps);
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

  let presented = $state<number | null>(null);
  let ask: object | null = null;

  // Re-runs on every hover move (the engine may paint later); each clip's painter gets its own canvas ({#key} below).
  const paintThumb: Attachment<HTMLCanvasElement> = (canvas) => {
    const at = hoverAt;
    const paint = preview;
    if (at === undefined || !paint) return;
    const mine = {};
    ask = mine;
    presented = null;
    paint(canvas, at, (frame) => {
      if (ask === mine) presented = frame;
    });
  };

  // Reads nothing reactive: it ends only with the canvas, never between two hover moves.
  const leaveThumb: Attachment<HTMLCanvasElement> = () => () => {
    ask = null;
    presented = null;
    leavePreview?.(false);
  };

  function endScrub(): void {
    cancelSeekFrame();
    pointerId = null;
    dragTime = null;
  }

  function onPointerUp(event: PointerEvent): void {
    if (event.pointerId !== pointerId) return;
    scrub(event);
    seekNow();
    endScrub();
  }

  function onPointerCancel(event: PointerEvent): void {
    if (event.pointerId === pointerId) endScrub();
  }

  // Also follows every pointerup and pointercancel, which ended the scrub already. Its clientX is no pointer position.
  function onLostCapture(event: PointerEvent): void {
    if (event.pointerId !== pointerId) return;
    seekNow();
    endScrub();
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
    // Modified arrow keys (Shift+Arrow jump, Ctrl+Arrow big jump) belong to global player hotkeys.
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    keepSeekKeys(event);
    const command = duration ? keyCommand(event.key) : null;
    if (!command) return;
    event.preventDefault();
    session.execute(command);
  }
</script>

<ContextMenu label="Seek bar menu" bind:open={menuOpen} disabled={!duration} {onOpenAt}>
  {#snippet menu()}
    {#if seekMenu}
      {@const atLabel = formatClock(shownTime)}
      <MenuRow label={`Set A mark (${atLabel})`} onSelect={() => session.execute({ type: 'setAbMark', end: 'a' })} />
      <MenuRow label={`Set B mark (${atLabel})`} onSelect={() => session.execute({ type: 'setAbMark', end: 'b' })} />
      {#if ab.a || ab.b}
        <div class="my-1 h-px bg-sep" role="separator"></div>
        <MenuRow label="Clear A–B range" onSelect={() => session.execute({ type: 'clearAb' })} />
      {/if}
    {/if}
  {/snippet}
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
    data-seek-loading={loading ? '' : undefined}
    onpointerdown={onPointerDown}
    onpointermove={onPointerMove}
    onpointerleave={onPointerLeave}
    onpointerup={onPointerUp}
    onpointercancel={onPointerCancel}
    onlostpointercapture={onLostCapture}
    onkeydown={onKeyDown}
    class={[
      'vpe-focus-ring relative box-border h-[16px] w-full shrink-0 touch-none rounded-btn select-none',
      duration ? 'cursor-pointer' : 'cursor-default opacity-40',
    ]}
  >
    {#if hover && duration && !menuOpen}
      <div
        bind:this={previewEl}
        data-seek-preview
        aria-hidden="true"
        style:left={previewLeft}
        class="vpe-card pointer-events-none absolute bottom-[22px] z-seek-preview flex -translate-x-1/2 flex-col items-center gap-1 p-1 shadow-low"
      >
        {#if showThumb}
          <div
            data-seek-thumb-card
            style:width="{thumbW}px"
            style:height="{thumbH}px"
            class="relative flex items-center justify-center overflow-hidden rounded-[4px] border border-bd-subtle bg-bg"
          >
            {#if preview}
              {#key preview}
              <canvas
                data-seek-thumbnail
                data-painted={presented === null ? undefined : ''}
                data-pending={presented === null ? '' : undefined}
                data-frame={presented ?? undefined}
                width={THUMB_W * 2}
                height={THUMB_H * 2}
                class={['absolute inset-0 block size-full! object-contain transition-opacity duration-150', presented === null && 'opacity-40']}
                {@attach paintThumb}
                {@attach leaveThumb}
              ></canvas>
              {/key}
            {:else}
              <span class="font-mono text-[9px] text-dim">preview</span>
            {/if}
          </div>
        {/if}
        <span data-seek-preview-label class="px-1 font-mono text-[11px] whitespace-nowrap text-fg tabular-nums">
          {formatClock(hover.seconds)}{hoverFrame !== null ? ` · f${hoverFrame}` : ''}
        </span>
        {#if showChapter}
          <span data-seek-chapter style:max-width="{showThumb ? thumbW : labelW}px" class="truncate px-1 font-sans text-[11px] text-dim">{hoverChapter}</span>
        {/if}
      </div>
    {/if}
    <svg class="pointer-events-none absolute inset-0 size-full overflow-visible" aria-hidden="true">
      <rect y="6" height="4" width="100%" rx="2" class="fill-bd-subtle" />
      <rect data-seek-buffered y="6" height="4" width={pct(usable(snap.bufferedEnd) ? snap.bufferedEnd : 0)} rx="2" class="fill-fg opacity-20" />
      {#if duration && aTime !== null && bTime !== null && bTime > aTime}
        <rect data-seek-ab y="5" height="6" x={pct(aTime)} width={pct(bTime - aTime)} class="fill-focus opacity-50" />
      {/if}
      <rect data-seek-played y="6" height="4" width={pct(shownTime)} rx="2" class="fill-fg" />
      {#each ticks as c, i (i)}
        <rect data-seek-chapter-tick y="4" height="8" width="2" x={pct(c.start)} transform="translate(-1 0)" class="fill-dim" />
      {/each}
      {#if duration && aTime !== null}
        <rect data-seek-a y="2" height="12" width="2" x={pct(aTime)} transform="translate(-1 0)" class="fill-focus" />
      {/if}
      {#if duration && bTime !== null}
        <rect data-seek-b y="2" height="12" width="2" x={pct(bTime)} transform="translate(-1 0)" class="fill-focus" />
      {/if}
      {#if loading}
        <circle data-seek-activity cx={pct(shownTime)} cy="8" r="10" class="animate-pulse fill-fg opacity-25 motion-reduce:animate-none" />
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
            'group/pin absolute -top-[11px] z-tile-chrome flex h-[27px] w-[14px] -translate-x-1/2 touch-none flex-col items-center outline-none',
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
</ContextMenu>
