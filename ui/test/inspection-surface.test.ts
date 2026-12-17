import { signal } from '@preact/signals-core';
import { describe, expect, it } from 'vitest';
import { InspectionSurface, type InspectionToolHosts } from '../../media/page';
import { PictureReads } from '../../media/ui';
import type { InspectionControls, InspectionView } from '../../media/session';

type Lent = { active(): boolean; changed(): void };

function make(view: Partial<InspectionView>) {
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
    canvasOf: () => null,
    clockId: () => null,
    win: window,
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
