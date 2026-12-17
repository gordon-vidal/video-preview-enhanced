<script lang="ts">
  import Minus from '@lucide/svelte/icons/minus';
  import Plus from '@lucide/svelte/icons/plus';
  import type { ReadonlySignal } from '@preact/signals-core';
  import type { Attachment } from 'svelte/attachments';
  import { formatClock, type PlaybackClockSnapshot } from '../lib/clock';
  import * as R from '../lib/detailRuler';
  import * as N from '../lib/precisionNav';
  import type { ISessionController } from '../lib/session';
  import { fromSignal } from '../lib/signal.svelte';
  import IconButton from '../primitives/IconButton.svelte';
  import SegmentedControl from '../primitives/SegmentedControl.svelte';
  import PrecisionNav from './PrecisionNav.svelte';

  interface Props {
    session: ISessionController;
    clock: ReadonlySignal<PlaybackClockSnapshot>;
  }

  interface Hold {
    readonly pointerId: number;
    readonly el: HTMLElement;
  }
  type Drag = Hold & { readonly anchor: R.DragAnchor; readonly px: number; readonly moved: boolean; readonly position: number; readonly sent: number };
  type Resize = Hold & { readonly y: number; readonly height: number };

  let { session, clock }: Props = $props();

  const UNITS = [{ value: 'time', label: 'Time' }, { value: 'frames', label: 'Frames' }] as const;
  const MARKER_LANE = 7;

  const transport = $derived(fromSignal(session.transport));
  const now = $derived(fromSignal(clock));
  const t = $derived(transport.current);
  const timing = $derived<R.RulerTiming>({ fps: t.fps, maxFrame: t.maxFrame });
  const known = $derived(t.clockId !== null && R.knownTiming(timing));
  const clipKey = $derived(`${t.clockId}|${t.fps}|${t.maxFrame}`);

  let unit = $state<R.RulerUnit>('time');
  let height = $state<number>(R.HEIGHT.start);
  let width = $state(0);
  let zoom = $state.raw<{ readonly px: number; readonly clip: string } | null>(null);
  let drag = $state.raw<Drag | null>(null);
  let resize = $state.raw<Resize | null>(null);
  let hoverX = $state<number | null>(null);
  let trackH = $state(0);
  let jump = $state<N.JumpSize>(N.DEFAULT_JUMP);
  let history = $state.raw<N.SeekHistory>(N.EMPTY_HISTORY);

  const bounds = $derived(R.scaleBounds(timing, width));
  const px = $derived(zoom?.clip === clipKey ? R.zoomScale(zoom.px, 1, bounds) : R.startScale(timing, width));
  const position = $derived.by(() => {
    if (drag?.moved) return drag.position;
    const time = now.current.time;
    if (t.playing && Number.isFinite(time)) return Math.min(t.maxFrame, Math.max(0, time * t.fps));
    return t.frame;
  });
  const shownFrame = $derived(R.nearestFrame(position, t.maxFrame));
  const font = $derived(R.labelPx(height));
  const labelLane = $derived(Math.round(font * 1.6));
  const tickBase = $derived(trackH - MARKER_LANE);
  const lane = $derived(tickBase - labelLane);
  const layout = $derived(
    known ? R.rulerLayout({ position, pxPerFrame: px, width, timing, unit, charPx: font * 0.62 }) : null,
  );
  const hoverFrame = $derived(
    hoverX === null || drag || !known ? null : R.frameAt({ position, pxPerFrame: px, width }, hoverX, t.maxFrame),
  );

  function setZoom(factor: number): void {
    if (!known || drag) return;
    zoom = { px: R.zoomScale(px, factor, bounds), clip: clipKey };
  }

  function seek(frame: number): void {
    session.execute({ type: 'seekFrame', frame });
  }

  function remember(from: number, to: number): void {
    if (t.clockId !== null) history = N.recordSeek(history, t.clockId, from, to);
  }

  function deliberateSeek(frame: number): void {
    remember(shownFrame, frame);
    seek(frame);
  }

  function undoSeek(): void {
    if (t.clockId === null) return;
    const undone = N.undoSeek(history, t.clockId);
    history = undone.history;
    if (undone.frame !== null) seek(undone.frame);
  }

  function hold(event: PointerEvent): Hold {
    event.preventDefault();
    const el = event.currentTarget as HTMLElement;
    el.focus({ preventScroll: true });
    try { el.setPointerCapture(event.pointerId); } catch { /* a synthetic pointer */ }
    return { pointerId: event.pointerId, el };
  }

  function letGo(h: Hold | null): void {
    try { if (h?.el.hasPointerCapture(h.pointerId)) h.el.releasePointerCapture(h.pointerId); } catch { /* released */ }
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || drag || !known) return;
    const frame = t.playing ? position : t.frame;
    drag = { ...hold(event), anchor: { frame, clientX: event.clientX }, px, moved: false, position: frame, sent: shownFrame };
  }

  function onPointerMove(event: PointerEvent): void {
    const d = drag;
    if (!d) {
      hoverX = event.pointerType === 'touch' ? null : event.offsetX;
      return;
    }
    if (event.pointerId !== d.pointerId || (!d.moved && !R.isDrag(d.anchor, event.clientX))) return;
    const next = R.dragPosition(d.anchor, event.clientX, d.px, t.maxFrame);
    const frame = R.nearestFrame(next, t.maxFrame);
    if (frame !== d.sent) seek(frame);
    drag = { ...d, moved: true, position: next, sent: frame };
  }

  function onPointerUp(event: PointerEvent): void {
    const d = drag;
    if (!d || event.pointerId !== d.pointerId) return;
    const frame = d.moved
      ? R.nearestFrame(R.dragPosition(d.anchor, event.clientX, d.px, t.maxFrame), t.maxFrame)
      : R.frameAt({ position: d.anchor.frame, pxPerFrame: d.px, width }, event.offsetX, t.maxFrame);
    endDrag();
    remember(R.nearestFrame(d.anchor.frame, t.maxFrame), frame);
    if (frame !== d.sent || !d.moved) seek(frame);
  }

  function endDrag(event?: PointerEvent): void {
    if (event && event.pointerId !== drag?.pointerId) return;
    letGo(drag);
    drag = null;
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey || !known) return;
    const action = R.rulerKey(event.key, event.shiftKey, {
      frame: t.frame,
      maxFrame: t.maxFrame,
      jump: N.jumpFrames(jump, timing) ?? R.SHIFT_FRAMES,
    });
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (action.kind === 'seek') deliberateSeek(action.frame);
    else if (action.kind === 'step') session.execute({ type: 'step', frames: action.by });
    else setZoom(action.factor);
  }

  // Not passive, so the page never scrolls under it; Ctrl/Cmd+wheel stays the browser's zoom.
  const wheelZoom: Attachment<HTMLElement> = (el) => {
    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      setZoom(R.wheelFactor(event.deltaY, event.deltaMode));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  };

  function onResizeDown(event: PointerEvent): void {
    if (event.button !== 0 || resize) return;
    resize = { ...hold(event), y: event.clientY, height };
  }

  function onResizeMove(event: PointerEvent): void {
    if (resize && event.pointerId === resize.pointerId) height = R.clampHeight(resize.height + resize.y - event.clientY);
  }

  function endResize(event?: PointerEvent): void {
    if (event && event.pointerId !== resize?.pointerId) return;
    letGo(resize);
    resize = null;
  }

  function onResizeKey(event: KeyboardEvent): void {
    const next = R.heightKey(event.key, height);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    height = next;
  }

  $effect(() => () => {
    endDrag();
    endResize();
  });

  const valueText = $derived(`${unit === 'time' ? `${formatClock(shownFrame / t.fps)}, f` : 'F'}rame ${shownFrame} of ${t.maxFrame}`);
</script>

{#if known}
  <div
    data-detail-ruler data-unit={unit} style:height="{height}px"
    class="relative box-border flex w-full shrink-0 items-center gap-1 border-t border-divider bg-bg px-2 pt-[6px] pb-[4px] font-sans text-fg select-none"
  >
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      role="separator" tabindex="0" aria-label="Resize detail ruler" aria-orientation="horizontal"
      aria-valuemin={R.HEIGHT.min} aria-valuemax={R.HEIGHT.max} aria-valuenow={height}
      title="Drag to resize · double-click resets" data-ruler-resize
      onpointerdown={onResizeDown} onpointermove={onResizeMove} onkeydown={onResizeKey}
      onpointerup={endResize} onpointercancel={endResize} onlostpointercapture={endResize}
      ondblclick={() => { height = R.HEIGHT.start; }}
      class="vpe-focus-ring absolute inset-x-0 top-0 h-[6px] cursor-ns-resize touch-none hover:bg-hover"
    ></div>
    <SegmentedControl label="Ruler labels" value={unit} options={UNITS} onChange={(u) => { unit = u; }} />
    <div
      role="slider" tabindex="0" aria-label="Detail ruler" aria-valuetext={valueText}
      aria-valuemin={0} aria-valuemax={t.maxFrame} aria-valuenow={shownFrame}
      data-ruler-track data-px-per-frame={px} data-dragging={drag?.moved ? '' : undefined}
      bind:clientWidth={width} bind:clientHeight={trackH} {@attach wheelZoom}
      onpointerdown={onPointerDown} onpointermove={onPointerMove} onpointerleave={() => { hoverX = null; }}
      onpointerup={onPointerUp} onpointercancel={endDrag} onlostpointercapture={endDrag} onkeydown={onKeyDown}
      class={[
        'vpe-focus-ring relative h-full min-w-0 flex-1 touch-none overflow-hidden rounded-btn',
        drag?.moved ? 'cursor-grabbing' : 'cursor-default',
      ]}
    >
      {#if layout && lane > 0}
        <svg class="pointer-events-none absolute inset-0 size-full" aria-hidden="true">
          {#each layout.ticks as tick (tick.frame)}
            {@const h = lane * (tick.major ? 0.75 : 0.35)}
            <rect data-ruler-tick={tick.major ? 'major' : 'minor'} x={tick.x - 0.5} y={tickBase - h} width="1" height={h} class={tick.major ? 'fill-fg' : 'fill-dim'} />
          {/each}
          {#each layout.labels as label (label.frame)}
            <text data-ruler-label x={label.x} y={labelLane - 4} font-size={font} text-anchor="middle" class="fill-fg font-mono">{label.text}</text>
          {/each}
          {#if hoverFrame !== null}
            <rect data-ruler-hover x={width / 2 + (hoverFrame - position) * px - 0.5} y={labelLane} width="1" height={lane} class="fill-dim" />
          {/if}
          <rect data-ruler-playhead x={width / 2 - 1} y={labelLane} width="2" height={trackH - labelLane} class="fill-focus" />
          <path d="M{width / 2} {tickBase} l {MARKER_LANE * 0.8} {MARKER_LANE} h {-MARKER_LANE * 1.6} z" class="fill-focus" />
        </svg>
      {/if}
    </div>
    <IconButton size="sm" label="Zoom ruler out" disabled={px <= bounds.min} onclick={() => setZoom(1 / R.ZOOM_STEP)}>
      <Minus />
    </IconButton>
    <IconButton size="sm" label="Zoom ruler in" disabled={px >= bounds.max} onclick={() => setZoom(R.ZOOM_STEP)}>
      <Plus />
    </IconButton>
  </div>
{/if}
{#if t.clockId !== null}
  <PrecisionNav
    {timing} frame={shownFrame} {unit} {jump} canUndo={N.canUndoSeek(history, t.clockId)}
    onJump={(size) => { jump = size; }} onSeek={deliberateSeek} onUndo={undoSeek}
  />
{/if}
