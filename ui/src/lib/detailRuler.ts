import { formatClock } from './clock';

export type RulerUnit = 'time' | 'frames';

export interface RulerTiming {
  readonly fps: number;
  readonly maxFrame: number;
}

export interface ScaleBounds {
  readonly min: number;
  readonly max: number;
}

export interface RulerMark {
  readonly frame: number;
  readonly x: number;
}

export interface RulerTick extends RulerMark {
  readonly major: boolean;
}

export interface RulerLabel extends RulerMark {
  readonly text: string;
}

export interface RulerLayout {
  readonly ticks: readonly RulerTick[];
  readonly labels: readonly RulerLabel[];
  /** Frames between labels: it depends on the scale only, so labels slide with a drag and never re-space. */
  readonly labelStep: number;
}

export interface RulerView {
  /** The frame under the playhead, fractional while dragging or playing. */
  readonly position: number;
  readonly pxPerFrame: number;
  readonly width: number;
}

export interface LayoutInput extends RulerView {
  readonly timing: RulerTiming;
  readonly unit: RulerUnit;
  readonly charPx: number;
}

export interface DragAnchor {
  readonly frame: number;
  readonly clientX: number;
}

export type RulerKeyAction =
  | { readonly kind: 'seek'; readonly frame: number }
  | { readonly kind: 'step'; readonly by: -1 | 1 }
  | { readonly kind: 'zoom'; readonly factor: number };

export const START_PX_PER_FRAME = 10;
export const MAX_PX_PER_FRAME = 64;
export const ZOOM_STEP = 1.25;
export const DRAG_SLOP_PX = 3;
export const SHIFT_FRAMES = 10;
export const MIN_TICK_PX = 4;
export const LABEL_GAP_PX = 14;
export const HEIGHT = { min: 44, start: 56, max: 160, step: 8 } as const;

const WHEEL_RATE = 0.0015;
const LINE_PX = 16;
const SECOND_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export const knownTiming = (t: RulerTiming): boolean =>
  Number.isFinite(t.fps) && t.fps > 0 && Number.isFinite(t.maxFrame) && t.maxFrame >= 0;

/** Out to the whole clip across the width, in to MAX_PX_PER_FRAME (or the fit, for a clip shorter than that). */
export function scaleBounds(t: RulerTiming, width: number): ScaleBounds {
  const fit = Math.max(1, width) / (Math.floor(t.maxFrame) + 1);
  return { min: fit, max: Math.max(fit, MAX_PX_PER_FRAME) };
}

export function zoomScale(px: number, factor: number, b: ScaleBounds): number {
  return clamp(px * factor, b.min, b.max);
}

export const startScale = (t: RulerTiming, width: number): number =>
  zoomScale(START_PX_PER_FRAME, 1, scaleBounds(t, width));

/** The zoom a wheel turn asks for: up (negative deltaY) zooms in; `deltaMode` 1 counts lines. */
export function wheelFactor(deltaY: number, deltaMode: number): number {
  return Math.exp(-(deltaMode === 1 ? deltaY * LINE_PX : deltaY) * WHEEL_RATE);
}

/** Label steps in frames, finest first: frame counts, or for time whole fractions of a second, then seconds. */
function labelSteps(t: RulerTiming, unit: RulerUnit): number[] {
  if (unit === 'frames') {
    const out: number[] = [];
    for (let m = 1; m <= 1e7; m *= 10) out.push(m, 2 * m, 5 * m);
    return out;
  }
  const whole = Math.max(1, Math.round(t.fps));
  const parts: number[] = [];
  for (let d = 1; d < whole; d++) if (whole % d === 0) parts.push((d / whole) * t.fps);
  return [...parts, ...SECOND_STEPS.map((s) => s * t.fps)];
}

function pick(steps: readonly number[], fits: (step: number) => boolean): number {
  return steps.find(fits) ?? steps[steps.length - 1]!;
}

function multiples(step: number, lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + 1e-9; k++) {
    const f = Math.round(k * step);
    if (f >= lo && f <= hi && out[out.length - 1] !== f) out.push(f);
  }
  return out;
}

export function labelText(frame: number, t: RulerTiming, unit: RulerUnit): string {
  return unit === 'frames' ? String(frame) : formatClock(frame / t.fps);
}

/** Every label is as wide as the widest the clip can show, so spacing is chosen once per scale. */
export function labelWidth(t: RulerTiming, unit: RulerUnit, charPx: number): number {
  return labelText(Math.floor(t.maxFrame), t, unit).length * charPx;
}

/** Ticks on every frame where they fit, labels thinned so none overlaps the next. */
export function rulerLayout(i: LayoutInput): RulerLayout {
  const { position, pxPerFrame: px, width, timing: t, unit } = i;
  if (!knownTiming(t) || !(px > 0) || !(width > 0)) return { ticks: [], labels: [], labelStep: 0 };
  const steps = labelSteps(t, unit);
  const room = labelWidth(t, unit, i.charPx) + LABEL_GAP_PX;
  // A rounded label frame can sit one frame early or late: the spacing keeps that frame's width spare.
  const labelStep = pick(steps, (s) => (s - (Number.isInteger(s) ? 0 : 1)) * px >= room);
  const tickStep = px >= MIN_TICK_PX ? 1 : pick(steps, (s) => s * px >= MIN_TICK_PX);
  const half = width / 2 / px + 1;
  const lo = Math.max(0, Math.floor(position - half));
  const hi = Math.min(Math.floor(t.maxFrame), Math.ceil(position + half));
  const xOf = (f: number): number => width / 2 + (f - position) * px;
  const labelled = multiples(labelStep, lo, hi);
  const majors = new Set(labelled);
  const tickFrames = new Set([...multiples(tickStep, lo, hi), ...labelled]);
  const ticks = [...tickFrames].sort((a, b) => a - b).map((f) => ({ frame: f, x: xOf(f), major: majors.has(f) }));
  const labels = labelled.map((f) => ({ frame: f, x: xOf(f), text: labelText(f, t, unit) }));
  return { ticks, labels, labelStep };
}

/** Grabbed at `anchor`, the scale slides under the playhead: left shows later frames, right earlier ones. */
export function dragPosition(anchor: DragAnchor, clientX: number, px: number, maxFrame: number): number {
  return clamp(anchor.frame + (anchor.clientX - clientX) / px, 0, Math.max(0, maxFrame));
}

export function isDrag(anchor: DragAnchor, clientX: number): boolean {
  return Math.abs(clientX - anchor.clientX) >= DRAG_SLOP_PX;
}

export function nearestFrame(position: number, maxFrame: number): number {
  return clamp(Math.round(position), 0, Math.max(0, Math.floor(maxFrame)));
}

export function frameAt(view: RulerView, offsetX: number, maxFrame: number): number {
  return nearestFrame(view.position + (offsetX - view.width / 2) / view.pxPerFrame, maxFrame);
}

export interface KeyPosition {
  readonly frame: number;
  readonly maxFrame: number;
  readonly jump?: number;
}

/** Home, End and Shift+arrows are deliberate seeks; a plain arrow steps one picture, as Next and Previous frame do. */
export function rulerKey(key: string, shift: boolean, at: KeyPosition): RulerKeyAction | null {
  const { frame, maxFrame, jump = SHIFT_FRAMES } = at;
  if (key === '+' || key === '=') return { kind: 'zoom', factor: ZOOM_STEP };
  if (key === '-' || key === '_') return { kind: 'zoom', factor: 1 / ZOOM_STEP };
  const dir = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0;
  if (dir !== 0 && !shift) return { kind: 'step', by: dir };
  const to = dir !== 0 ? frame + dir * jump : key === 'Home' ? 0 : key === 'End' ? maxFrame : null;
  return to === null ? null : { kind: 'seek', frame: nearestFrame(to, maxFrame) };
}

export const clampHeight = (h: number): number => clamp(Math.round(h), HEIGHT.min, HEIGHT.max);

export function heightKey(key: string, h: number): number | null {
  const keys: Partial<Record<string, number>> = {
    ArrowUp: h + HEIGHT.step,
    ArrowDown: h - HEIGHT.step,
    End: HEIGHT.max,
  };
  if (key === 'Home') return HEIGHT.start;
  const to = keys[key];
  return to === undefined ? null : clampHeight(to);
}

export function labelPx(h: number): number {
  return Math.round(10 + ((clampHeight(h) - HEIGHT.min) / (HEIGHT.max - HEIGHT.min)) * 6);
}
