import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { TimedOverlayTrack, type OverlayShape, type OverlayTrack } from '../src/lib/overlayTrack';
import StageHarness from './fixtures/StageHarness.svelte';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';

const BOX: OverlayShape = { u: 0.25, v: 0.5, w: 0.25, h: 0.25 };
const track = (space: OverlayTrack['space'] = 'stored', shape = BOX): OverlayTrack =>
  new TimedOverlayTrack([{ time: 1, shapes: [shape] }], space);

async function mount(options: FakeOptions = { tiles: 1 }, tracks: readonly OverlayTrack[] = [track()], height = 270) {
  const session = fakeSession(options);
  const ids = ['clip-0', 'clip-1'];
  const surfaces = fakeSurfaces(ids);
  const overlays = signal(new Map(ids.map((id) => [id, tracks] as const)));
  const screen = await render(StageHarness, { session, surfaces, overlays, width: 480, height });
  const layer = (id = 'clip-0') => screen.container.querySelector<HTMLCanvasElement>(`[data-overlay-layer="${id}"]`)!;
  const pictureOf = (id = 'clip-0') => surfaces.canvasOf(id)!.getBoundingClientRect();
  return { session, surfaces, overlays, screen, layer, pictureOf };
}

/** The outside edges of what is drawn on `canvas`, in screen pixels; null when it is bare. */
function inked(canvas: HTMLCanvasElement): { left: number; top: number; right: number; bottom: number } | null {
  const { width, height } = canvas;
  const px = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
  const at = { left: width, top: height, right: -1, bottom: -1 };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!px[(y * width + x) * 4 + 3]) continue;
      at.left = Math.min(at.left, x);
      at.top = Math.min(at.top, y);
      at.right = Math.max(at.right, x + 1);
      at.bottom = Math.max(at.bottom, y + 1);
    }
  }
  if (at.right < 0) return null;
  const box = canvas.getBoundingClientRect();
  const k = box.width / width;
  return {
    left: box.left + at.left * k,
    top: box.top + at.top * k,
    right: box.left + at.right * k,
    bottom: box.top + at.bottom * k,
  };
}

/** The line's half width and a rounded pixel: how far the ink may lie from the box's true edges. */
const ON = 3;

/** How far, in screen pixels, the worst edge of the ink lies from `area` of the picture; Infinity when bare. */
function missBy(
  canvas: HTMLCanvasElement,
  picture: { left: number; top: number; width: number; height: number },
  area: { u: number; v: number; w: number; h: number },
): number {
  const ink = inked(canvas);
  if (!ink) return Infinity;
  return Math.max(
    Math.abs(ink.left - (picture.left + area.u * picture.width)),
    Math.abs(ink.top - (picture.top + area.v * picture.height)),
    Math.abs(ink.right - (picture.left + (area.u + area.w) * picture.width)),
    Math.abs(ink.bottom - (picture.top + (area.v + area.h) * picture.height)),
  );
}

describe('OverlayLayer', () => {
  it('draws in the turn a picture is presented, and leaves a picture without an entry bare', async () => {
    const { surfaces, layer, pictureOf } = await mount();
    expect(inked(layer())).toBeNull();
    surfaces.present('clip-0', { sourceTime: 1 });
    expect(missBy(layer(), pictureOf(), BOX)).toBeLessThanOrEqual(ON);
    surfaces.present('clip-0', { sourceTime: 1.04 });
    expect(inked(layer())).toBeNull();
  });

  it.each(['fit', 'fill', 'stretch'] as const)('lies on the picture in %s, bars and crop included', async (picture) => {
    const { surfaces, layer, pictureOf } = await mount({ tiles: 1, picture }, [track()], 400);
    surfaces.present('clip-0', { sourceTime: 1 });
    const box = pictureOf();
    expect([box.width, box.height]).toEqual([480, 400]);
    const width = picture === 'fill' ? (400 * 64) / 36 : 480;
    const height = picture === 'fit' ? (480 * 36) / 64 : 400;
    const at = { left: box.left + (480 - width) / 2, top: box.top + (400 - height) / 2, width, height };
    expect(missBy(layer(), at, BOX)).toBeLessThanOrEqual(ON);
  });

  it.each([
    ['fit', 2, 0.4, 0.6],
    ['actual', 1, 0.5, 0.5],
    ['actual', 6, 0.4, 0.6],
  ] as const)('follows the zoom and pan of %s at %f with no new picture', async (mode, zoom, cx, cy) => {
    const { session, surfaces, layer, pictureOf } = await mount({ tiles: 1, picture: mode });
    surfaces.present('clip-0', { sourceTime: 1 });
    session.apply({ type: 'setPictureView', view: { mode, zoom, cx, cy } });
    await tick();
    expect(missBy(layer(), pictureOf(), BOX)).toBeLessThanOrEqual(ON);
  });

  it('keeps its line as thin at zoom 40 as at 1', async () => {
    const edge: OverlayShape = { u: 0.5, v: -1, w: 5, h: 5 };
    const { session, surfaces, layer } = await mount({ tiles: 1 }, [track('stored', edge)]);
    surfaces.present('clip-0', { sourceTime: 1 });
    const lineWidth = (): number => {
      const { width, height } = layer();
      const row = layer()
        .getContext('2d')!
        .getImageData(0, height >> 1, width, 1).data;
      return Array.from({ length: width }, (_, x) => row[x * 4 + 3]).filter((alpha) => alpha === 255).length;
    };
    const before = lineWidth();
    expect(before).toBeGreaterThan(0);
    session.apply({ type: 'setPictureView', view: { mode: 'fit', zoom: 40, cx: 0.5, cy: 0.5 } });
    await tick();
    expect(lineWidth()).toBe(before);
  });

  it.each([
    [90, { u: 0.25, v: 0.25, w: 0.25, h: 0.25 }],
    [180, { u: 0.5, v: 0.25, w: 0.25, h: 0.25 }],
    [270, { u: 0.5, v: 0.5, w: 0.25, h: 0.25 }],
  ])('turns stored boxes with a picture shown turned %i degrees, never display ones', async (rotation, turned) => {
    for (const space of ['stored', 'display'] as const) {
      const { surfaces, layer, pictureOf, screen } = await mount({ tiles: 1, picture: 'stretch' }, [track(space)]);
      surfaces.present('clip-0', { sourceTime: 1, rotation });
      expect(missBy(layer(), pictureOf(), space === 'stored' ? turned : BOX)).toBeLessThanOrEqual(ON);
      screen.unmount();
    }
  });

  it('is wiped with its tile in Split Wipe and lets the pointer through to the stage', async () => {
    const { session, surfaces, layer } = await mount({ tiles: 2, layout: 'split' });
    surfaces.present('clip-1', { sourceTime: 1 });
    expect(inked(layer('clip-1'))).not.toBeNull();
    const tile = layer('clip-1').closest<HTMLElement>('[data-tile]')!;
    session.apply({ type: 'setSplit', ratio: 0.6 });
    await tick();
    const box = tile.getBoundingClientRect();
    const tileUnder = (at: number) => {
      const under = document.elementsFromPoint(box.left + at * box.width, box.top + box.height / 2);
      expect(under.some((el) => el.matches('[data-overlay-layer]'))).toBe(false);
      return under.find((el) => el.matches('[data-tile]'))?.getAttribute('data-tile');
    };
    expect([tileUnder(0.5), tileUnder(0.7)]).toEqual(['clip-0', 'clip-1']);
  });

  it('stays on the picture while its tile is dragged', async () => {
    const { surfaces, layer, pictureOf, screen } = await mount({ tiles: 2, layout: 'grid' });
    const slot = layer().parentElement!.querySelector('[data-canvas-slot]')!;
    const box = slot.getBoundingClientRect();
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    const fire = (el: Element, type: string, dx: number): void => {
      const init = { clientX: x + dx, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1 };
      el.dispatchEvent(
        new PointerEvent(type, { ...init, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true }),
      );
    };
    const stage = screen.container.querySelector('[data-stage]')!;
    fire(slot, 'pointerdown', 0);
    fire(stage, 'pointermove', 40);
    await tick();
    expect(stage.querySelector('[data-lifted]')).not.toBeNull();
    surfaces.present('clip-0', { sourceTime: 1 });
    const moved = pictureOf();
    const height = (moved.width * 36) / 64;
    const at = { left: moved.left, top: moved.top + (moved.height - height) / 2, width: moved.width, height };
    expect(missBy(layer(), at, BOX)).toBeLessThanOrEqual(ON);
    fire(stage, 'pointerup', 40);
  });

  it('says so only while the shown picture has resampled timing', async () => {
    const { surfaces, screen } = await mount();
    const badge = () => screen.container.querySelector('[data-overlay-approximate]')?.textContent;
    surfaces.present('clip-0', { sourceTime: 1, timing: 'resampled' });
    await tick();
    expect(badge()).toBe('≈ Approximate timing');
    surfaces.present('clip-0', { sourceTime: 1 });
    await tick();
    expect(badge()).toBeUndefined();
  });

  it('draws new tracks at once, and lets go of the clip when its tracks or the stage go', async () => {
    const { surfaces, overlays, layer, pictureOf, screen } = await mount({ tiles: 2, layout: 'split' }, []);
    surfaces.present('clip-0', { sourceTime: 1 });
    expect(inked(layer())).toBeNull();
    overlays.value = new Map([['clip-0', [track()]]]);
    await tick();
    const box = pictureOf();
    expect(missBy(layer(), box, BOX)).toBeLessThanOrEqual(ON);
    expect([surfaces.watchers('clip-0'), surfaces.watchers('clip-1')]).toEqual([1, 0]);
    screen.unmount();
    expect(surfaces.watchers('clip-0')).toBe(0);
  });
});
