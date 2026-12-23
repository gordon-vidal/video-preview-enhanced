/// <reference lib="dom" />
import { signal } from '@preact/signals-core';
import { describe, expect, it } from 'vitest';
import { CompareCoordinator } from '../../media/session/CompareCoordinator';
import { PictureTransformController } from '../../media/session/PictureTransformController';
import { offsetFrames, offsetSeconds } from '../../media/playback/timeline';
import {
  ACTUAL_ZOOM_FLOOR,
  ZOOM_CEILING,
  baseSize,
  clampView,
  panBy,
  pictureRect,
  rectOf,
  storedToDisplay,
  zoomAt,
  zoomLimits,
  type FitMode,
  type PictureGeometry,
} from '../../media/playback/picture-geometry';

const wide = { w: 1920, h: 1080 };
const geo = (over: Partial<PictureGeometry> = {}): PictureGeometry => ({
  drawn: wide,
  source: wide,
  viewport: { w: 960, h: 960 },
  dpr: 1,
  ...over,
});
const view = (mode: FitMode, zoom = 1, cx = 0.5, cy = 0.5) => ({ mode, zoom, cx, cy });

describe('picture geometry', () => {
  it.each([
    ['fit', { w: 960, h: 540 }],
    ['fill', { w: 1920 * (960 / 1080), h: 960 }],
    ['stretch', { w: 960, h: 960 }],
    ['actual', { w: 1920, h: 1080 }],
  ] as const)('sizes %s', (mode, size) => {
    const got = baseSize(mode, geo());
    expect(got.w).toBeCloseTo(size.w, 9);
    expect(got.h).toBeCloseTo(size.h, 9);
  });

  it('divides the actual size by the device pixel ratio and follows the source when the canvas holds a smaller frame', () => {
    expect(baseSize('actual', geo({ dpr: 2 }))).toEqual({ w: 960, h: 540 });
    expect(baseSize('actual', geo({ drawn: { w: 960, h: 540 } }))).toEqual({ w: 1920, h: 1080 });
  });

  it('has no size for an empty picture or viewport', () => {
    expect(baseSize('fit', geo({ drawn: { w: 0, h: 0 } }))).toEqual({ w: 0, h: 0 });
    expect(baseSize('fit', geo({ viewport: { w: 0, h: 10 } }))).toEqual({ w: 0, h: 0 });
  });

  it('limits zoom per mode', () => {
    expect(zoomLimits('fit', { w: 960, h: 540 }, wide, 1)).toEqual({ min: 1, max: (ZOOM_CEILING * 1920) / 960 });
    expect(zoomLimits('actual', { w: 1920, h: 1080 }, wide, 1).min).toBe(ACTUAL_ZOOM_FLOOR);
    expect(zoomLimits('fit', { w: 0, h: 0 }, wide, 1).max).toBe(ZOOM_CEILING);
  });

  it('centres a fitting picture and clamps a zoomed pan to the edges', () => {
    expect(rectOf(view('fit'), geo())).toEqual({ x: 0, y: 210, w: 960, h: 540 });
    const r = rectOf(view('fit', 2, 0, 0), geo());
    expect(r.x).toBe(0);
    expect(clampView(view('fit', 500, 0.5, 0.5), geo()).zoom).toBe(zoomLimits('fit', { w: 960, h: 540 }, wide, 1).max);
  });

  it('keeps the picture point under the pointer while zooming and ignores an empty picture', () => {
    const g = geo();
    const before = rectOf(view('fit'), g);
    const next = zoomAt(view('fit'), 2, 480, 480, g);
    const after = rectOf(next, g);
    expect((480 - before.x) / before.w).toBeCloseTo((480 - after.x) / after.w, 9);
    expect(zoomAt(view('fit'), 2, 0, 0, geo({ drawn: { w: 0, h: 0 } }))).toEqual(view('fit'));
  });

  it('pans by the picture fraction and does not move a picture that fits', () => {
    const g = geo();
    expect(panBy(view('fit'), 40, 40, g)).toEqual(view('fit'));
    const zoomed = panBy(view('fit', 2), 96, 0, g);
    expect(zoomed.cx).toBeCloseTo(0.5 - 96 / 1920, 9);
  });
});

describe('session picture controller on the shared geometry', () => {
  const rig = () => {
    const c = new PictureTransformController('fit', signal(wide));
    c.setViewport({ w: 960, h: 960 }, 1);
    return c;
  };

  it('zooms and pans like the page script geometry', () => {
    const c = rig();
    expect(c.zoomBy(2, { x: 700, y: 400 })).toBe(true);
    const expected = zoomAt(view('fit'), 2, 700, 400, geo());
    expect(c.view.value).toMatchObject({ mode: 'fit', zoom: expected.zoom, cx: expected.cx, cy: expected.cy });
    expect(c.panBy(30, 0)).toBe(true);
    expect(c.view.value.cx).toBeCloseTo(panBy(expected, 30, 0, geo()).cx, 9);
  });

  it('refuses a zoom with no factor and a pan of a fitting picture', () => {
    const c = rig();
    expect(c.zoomBy(0)).toBe(false);
    expect(c.panBy(10, 10)).toBe(false);
  });
});

describe('pictureRect: the picture inside its measured canvas box', () => {
  const box = { left: 10, top: 20, width: 400, height: 200 };
  const square = { w: 100, h: 100 };

  it.each([
    ['fit', { left: 110, top: 20, width: 200, height: 200 }],
    ['fill', { left: 10, top: -80, width: 400, height: 400 }],
    ['stretch', box],
    ['actual', box],
  ] as const)('lands a square picture under %s', (mode, rect) => {
    expect(pictureRect(mode, box, square)).toEqual(rect);
  });

  it.each(['fit', 'fill', 'stretch', 'actual'] as const)('follows a box zoomed and panned on screen in %s', (mode) => {
    const at = pictureRect(mode, box, square)!;
    const zoomed = { left: -300, top: 55, width: box.width * 8, height: box.height * 8 };
    const rect = pictureRect(mode, zoomed, square)!;
    expect(rect.width).toBeCloseTo(at.width * 8, 9);
    expect(rect.height).toBeCloseTo(at.height * 8, 9);
    expect(rect.left - zoomed.left).toBeCloseTo((at.left - box.left) * 8, 9);
    expect(rect.top - zoomed.top).toBeCloseTo((at.top - box.top) * 8, 9);
  });

  it('has no rect for an empty box or picture', () => {
    expect(pictureRect('fit', { ...box, width: 0 }, square)).toBeNull();
    expect(pictureRect('actual', box, { w: 0, h: 100 })).toBeNull();
  });
});

describe('storedToDisplay', () => {
  it.each([
    [0, [0.1, 0.3]],
    [90, [0.7, 0.1]],
    [180, [0.9, 0.7]],
    [270, [0.3, 0.9]],
  ])('moves a point near the stored top-left corner with a turn of %i degrees', (deg, [x = 0, y = 0]) => {
    const [u, v] = storedToDisplay(0.1, 0.3, deg);
    expect(u).toBeCloseTo(x, 9);
    expect(v).toBeCloseTo(y, 9);
  });
});

describe('offset conversion through the playback timeline', () => {
  it.each([
    [{ unit: 'ms', v: 250 }, 24, 6, 0.25],
    [{ unit: 'frames', v: 12 }, 24, 12, 0.5],
    [6, 24, 6, 0.25],
    [null, 24, 0, 0],
    [{ unit: 'frames', v: Number.NaN }, 24, 0, 0],
  ] as const)('%j at %d fps', (offset, fps, frames, seconds) => {
    expect(offsetFrames(offset, fps)).toBeCloseTo(frames, 9);
    expect(offsetSeconds(offset, fps)).toBeCloseTo(seconds, 9);
  });
});
