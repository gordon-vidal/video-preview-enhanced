import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { InspectionSurface, type InspectionToolHosts } from '../../media/page';
import { PictureReads } from '../../media/ui';
import type { InspectionControls, InspectionView } from '../../media/session';
import { pixelUnder } from '../src/lib/inspect';
import StageHarness from './fixtures/StageHarness.svelte';
import { fakeSession } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';

type Lent = { active(): boolean; changed(): void };

function make(view: Partial<InspectionView>, canvasOf: () => HTMLCanvasElement | null = () => null) {
  let lent: Lent | null = null;
  const state = signal<InspectionView>({
    scopes: null,
    inspector: null,
    stats: false,
    xray: false,
    xrayAvailable: true,
    multi: false,
    ...view,
  });
  const controls = { state } as unknown as InspectionControls;
  const tools = {
    scopesHost: { useExternal: () => undefined, adopt: () => null },
    xrayHost: { useExternal: () => undefined, adopt: () => () => undefined },
    pixelHost: {
      useExternal: (o: Lent) => {
        lent = o;
      },
    },
    exactHost: { of: () => null, ctxOf: () => null },
    clockPlayer: () => null,
  } as unknown as InspectionToolHosts;
  const surface = new InspectionSurface({
    controls,
    tools,
    pictures: new PictureReads(() => null),
    engine: { hasPicture: () => false, pixelAt: () => null },
    inspect: null,
    doc: document,
    canvasOf,
    clockId: () => 'clip-0',
    mode: () => 'actual',
  });
  return { surface, state, host: () => lent! };
}

describe('InspectionSurface exact frames for the pixel inspector', () => {
  it('asks the host for the exact frame only while the pixel inspector is on for a single picture', () => {
    const { host, state } = make({});
    expect(host().active()).toBe(false);
    state.value = { ...state.value, inspector: 'loupe' };
    expect(host().active()).toBe(true);
    state.value = { ...state.value, multi: true };
    expect(host().active()).toBe(false);
  });

  it('counts each exact frame that lands, so the overlay reads again', () => {
    const { host, surface } = make({ inspector: 'loupe' });
    const before = surface.exactFrames.value;
    host().changed();
    host().changed();
    expect(surface.exactFrames.value).toBe(before + 2);
  });
});

describe('InspectionSurface.picture over the real Stage', () => {
  it.each([0.5, 1, 2, 4])('finds the pixel under the pointer in the 100 percent mode at zoom %f', async (zoom) => {
    const session = fakeSession({ tiles: 1, picture: 'actual' });
    const surfaces = fakeSurfaces(['clip-0']);
    const canvas = surfaces.canvasOf('clip-0')!;
    await render(StageHarness, { session, surfaces });
    session.apply({ type: 'setPictureView', view: { mode: 'actual', zoom, cx: 0.5, cy: 0.5 } });
    await tick();
    const { surface } = make({ inspector: 'loupe' }, () => canvas);
    const box = canvas.getBoundingClientRect();
    expect([box.width, box.height]).toEqual([64 * zoom, 36 * zoom]);
    const under = (x: number, y: number) =>
      pixelUnder(surface.picture(), box.left + (x + 0.5) * zoom, box.top + (y + 0.5) * zoom);
    expect([under(0, 0), under(10, 30), under(63, 35)]).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 30 },
      { x: 63, y: 35 },
    ]);
  });
});
