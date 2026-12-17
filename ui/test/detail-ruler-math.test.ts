import { describe, expect, it } from 'vitest';
import {
  clampHeight,
  dragPosition,
  frameAt,
  HEIGHT,
  heightKey,
  isDrag,
  labelPx,
  labelWidth,
  MAX_PX_PER_FRAME,
  nearestFrame,
  rulerKey,
  rulerLayout,
  scaleBounds,
  startScale,
  wheelFactor,
  ZOOM_STEP,
  zoomScale,
  type LayoutInput,
  type RulerTiming,
} from '../src/lib/detailRuler';

const LONG: RulerTiming = { fps: 30, maxFrame: 3599 };
const SHORT: RulerTiming = { fps: 30, maxFrame: 59 };
const NTSC: RulerTiming = { fps: 30000 / 1001, maxFrame: 8999 };

const layout = (o: Partial<LayoutInput>) =>
  rulerLayout({ position: 300, pxPerFrame: 10, width: 800, timing: LONG, unit: 'time', charPx: 6.5, ...o });

/** No two labels' boxes (centred on their frame, as wide as the widest label) touch. */
function overlaps(o: Partial<LayoutInput>): number {
  const input = { timing: LONG, unit: 'time' as const, charPx: 6.5, ...o };
  const w = labelWidth(input.timing, input.unit, input.charPx);
  const xs = layout(o).labels.map((l) => l.x);
  return xs.slice(1).filter((x, i) => x - xs[i]! < w).length;
}

describe('scale', () => {
  it('starts near 10 px a frame and fits a clip shorter than the width', () => {
    expect(startScale(LONG, 800)).toBe(10);
    expect(startScale(SHORT, 800)).toBeCloseTo(800 / 60);
  });

  it('zooms between the whole clip and the closest scale, and stays there', () => {
    const b = scaleBounds(LONG, 800);
    expect(b).toEqual({ min: 800 / 3600, max: MAX_PX_PER_FRAME });
    expect(zoomScale(10, ZOOM_STEP, b)).toBeCloseTo(12.5);
    expect(zoomScale(60, ZOOM_STEP, b)).toBe(MAX_PX_PER_FRAME);
    expect(zoomScale(0.25, 1 / ZOOM_STEP, b)).toBe(b.min);
  });

  it('a wheel turned up zooms in, down zooms out, by lines and pixels alike', () => {
    expect(wheelFactor(-100, 0)).toBeGreaterThan(1);
    expect(wheelFactor(100, 0)).toBeLessThan(1);
    expect(wheelFactor(3, 1)).toBeCloseTo(wheelFactor(48, 0));
    expect(wheelFactor(100, 0) * wheelFactor(-100, 0)).toBeCloseTo(1);
  });
});

describe('ticks and labels', () => {
  it('ticks every frame at the start scale, with time labels on whole fractions of a second', () => {
    const l = layout({});
    const frames = l.ticks.map((t) => t.frame);
    expect(frames.slice(0, 3)).toEqual([259, 260, 261]);
    expect(frames.every((f, i) => i === 0 || f === frames[i - 1]! + 1)).toBe(true);
    expect(l.labels.length).toBeGreaterThan(1);
    expect(30 % l.labelStep).toBe(0);
    expect(l.labels.map((x) => x.text)).toContain('0:10.00');
    expect(l.ticks.find((t) => t.frame === 300)).toMatchObject({ x: 400, major: true });
  });

  it('labels count frames in Frames mode, on round numbers', () => {
    const l = layout({ unit: 'frames' });
    expect(l.labels.every((x) => x.text === String(x.frame) && x.frame % l.labelStep === 0)).toBe(true);
    expect([1, 2, 5, 10, 20, 50]).toContain(l.labelStep);
  });

  it.each(['time', 'frames'] as const)(
    '%s labels never overlap at any scale and thin out as the scale shrinks',
    (unit) => {
      let last = 0;
      for (let px = MAX_PX_PER_FRAME; px > 0.2; px /= 1.1) {
        expect(overlaps({ pxPerFrame: px, unit })).toBe(0);
        const step = layout({ pxPerFrame: px, unit }).labelStep;
        expect(step).toBeGreaterThanOrEqual(last);
        last = step;
      }
    },
  );

  it('a label keeps its spacing while the scale slides: it moves with the frames, never re-spaced', () => {
    const a = layout({ position: 300 });
    const b = layout({ position: 300.4 });
    expect(b.labelStep).toBe(a.labelStep);
    const at = (l: typeof a) => l.labels.find((x) => x.frame === 300)!.x;
    expect(at(a) - at(b)).toBeCloseTo(4);
  });

  it('thins frame ticks where single frames would crowd, keeping labelled ones', () => {
    const l = layout({ pxPerFrame: 1 });
    const gaps = l.ticks.slice(1).map((t, i) => t.frame - l.ticks[i]!.frame);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(4);
    for (const label of l.labels) expect(l.ticks.find((t) => t.frame === label.frame)?.major).toBe(true);
  });

  it('stops at the clip ends', () => {
    const start = layout({ position: 0 });
    expect(start.ticks[0]!.frame).toBe(0);
    expect(start.ticks[0]!.x).toBe(400);
    const end = layout({ position: 3599 });
    expect(end.ticks.at(-1)!.frame).toBe(3599);
  });

  it('places non-integer rates on their nearest frames without overlap', () => {
    expect(overlaps({ timing: NTSC, pxPerFrame: 0.5 })).toBe(0);
    const l = rulerLayout({ position: 900, pxPerFrame: 2, width: 800, timing: NTSC, unit: 'time', charPx: 6.5 });
    expect(l.labels.every((x) => Number.isInteger(x.frame))).toBe(true);
  });

  it('shows nothing without known timing', () => {
    expect(layout({ timing: { fps: 0, maxFrame: 10 } })).toEqual({ ticks: [], labels: [], labelStep: 0 });
  });
});

describe('drag', () => {
  const anchor = { frame: 40, clientX: 500 };

  it('slides from where it was grabbed: left later, right earlier, back on reversal, held at the ends', () => {
    const xs = [475, 530, 400, 500, 500, 2000, -2000];
    expect(xs.map((x) => dragPosition(anchor, x, 10, 119))).toEqual([42.5, 37, 50, 40, 40, 0, 119]);
  });

  it('selects the nearest frame, tells a click from a drag, and a click lands under the pointer', () => {
    expect([nearestFrame(42.5, 119), nearestFrame(42.4, 119)]).toEqual([43, 42]);
    expect([isDrag(anchor, 502), isDrag(anchor, 497)]).toEqual([false, true]);
    const view = { position: 40, pxPerFrame: 10, width: 800 };
    expect([frameAt(view, 400, 119), frameAt(view, 436, 119), frameAt(view, 0, 119)]).toEqual([40, 44, 0]);
  });
});

describe('keys', () => {
  it('steps a picture, seeks ten frames with Shift, to the ends with Home and End, and zooms with + and -', () => {
    const at = (key: string, shift: boolean, frame: number) => rulerKey(key, shift, { frame, maxFrame: 119 });
    expect([at('ArrowRight', false, 40), at('ArrowLeft', false, 40)]).toEqual([
      { kind: 'step', by: 1 },
      { kind: 'step', by: -1 },
    ]);
    const seeks = [at('ArrowLeft', true, 40), at('ArrowLeft', true, 4)];
    seeks.push(at('ArrowRight', true, 115), at('Home', false, 40), at('End', false, 40));
    expect(seeks.map((a) => (a?.kind === 'seek' ? a.frame : null))).toEqual([30, 0, 119, 0, 119]);
    expect([at('+', false, 1), at('-', false, 1), at('a', false, 1)]).toEqual([
      { kind: 'zoom', factor: ZOOM_STEP },
      { kind: 'zoom', factor: 1 / ZOOM_STEP },
      null,
    ]);
  });
});

describe('height', () => {
  it('resizes by steps within its bounds and resets with Home', () => {
    expect(heightKey('ArrowUp', HEIGHT.start)).toBe(HEIGHT.start + HEIGHT.step);
    expect(heightKey('ArrowDown', HEIGHT.min)).toBe(HEIGHT.min);
    expect(heightKey('End', HEIGHT.start)).toBe(HEIGHT.max);
    expect(heightKey('Home', 120)).toBe(HEIGHT.start);
    expect(heightKey('x', 120)).toBeNull();
    expect(clampHeight(1000)).toBe(HEIGHT.max);
  });

  it('labels grow with the height', () => {
    expect(labelPx(HEIGHT.min)).toBe(10);
    expect(labelPx(HEIGHT.max)).toBe(16);
    expect(labelPx(100)).toBeGreaterThan(labelPx(HEIGHT.start));
  });
});
