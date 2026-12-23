import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import PlayerShell from '../src/features/PlayerShell.svelte';
import type { TranscodeControls, TranscodeStatus } from '../src/lib/transcode';
import StageHarness from './fixtures/StageHarness.svelte';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';

const IDS = ['clip-0', 'clip-1', 'clip-2', 'clip-3'];
const heights = (entries: Record<string, number>): ReadonlyMap<string, number> => new Map(Object.entries(entries));

async function mountStage(options: FakeOptions, live: Record<string, number>, width = 640, height = 360) {
  const transcodeHeights = signal(heights(live));
  const session = fakeSession(options);
  const screen = await render(StageHarness, { session, surfaces: fakeSurfaces(IDS), transcodeHeights, width, height });
  await tick();
  return { screen, transcodeHeights };
}

const pill = (root: ParentNode, id: string): HTMLElement =>
  root.querySelector<HTMLElement>(`[data-tile-pill="${id}"]`)!;
const resolution = (root: ParentNode, id: string): HTMLElement | null =>
  pill(root, id).querySelector<HTMLElement>('[data-tile-resolution]');
const titleOf = (root: ParentNode, id: string): string =>
  pill(root, id).querySelector<HTMLElement>('[data-tile-name]')!.title;

describe('Tile Live transcode readout', () => {
  it('shows each transcoded tile its own height inside the name pill, between name and frame', async () => {
    const { screen } = await mountStage({ tiles: 2, layout: 'grid' }, { 'clip-0': 1080, 'clip-1': 720 });
    expect(resolution(screen.container, 'clip-0')?.textContent).toBe('1080p');
    const readout = resolution(screen.container, 'clip-1')!;
    expect(readout.textContent).toBe('720p');
    expect(readout.closest('[data-tile-name]')).not.toBeNull();
    expect(readout.getAttribute('aria-label')).toBe('Live transcode 720p of B');
    expect(readout.nextElementSibling?.hasAttribute('data-tile-frame')).toBe(true);
    expect(titleOf(screen.container, 'clip-1')).toContain('Live transcode 720p');
  });

  it('leaves a tile playing its own pixels unmarked', async () => {
    const { screen } = await mountStage({ tiles: 2, layout: 'grid' }, { 'clip-1': 720 });
    expect(resolution(screen.container, 'clip-0')).toBeNull();
    expect(titleOf(screen.container, 'clip-0')).not.toContain('transcode');
    expect(resolution(screen.container, 'clip-1')).not.toBeNull();
  });

  it('follows the stream as its height changes and stops', async () => {
    const { screen, transcodeHeights } = await mountStage({ tiles: 2, layout: 'grid' }, { 'clip-0': 1080 });
    transcodeHeights.value = heights({ 'clip-0': 360 });
    await tick();
    expect(resolution(screen.container, 'clip-0')?.textContent).toBe('360p');
    expect(titleOf(screen.container, 'clip-0')).toContain('Live transcode 360p');
    transcodeHeights.value = heights({});
    await tick();
    expect(resolution(screen.container, 'clip-0')).toBeNull();
  });

  it('marks both Split Wipe pills', async () => {
    const { screen } = await mountStage({ tiles: 2, layout: 'split' }, { 'clip-0': 1080, 'clip-1': 360 });
    expect(resolution(screen.container, 'clip-0')?.textContent).toBe('1080p');
    expect(resolution(screen.container, 'clip-1')?.textContent).toBe('360p');
  });

  it.each([
    ['narrow', 240, 240],
    ['cramped', 440, 150],
  ])(
    'gives up its space on a %s tile before the frame number does, and stays in the title',
    async (_, width, height) => {
      const { screen } = await mountStage({ tiles: 4, layout: 'grid' }, { 'clip-0': 720 }, width, height);
      const readout = resolution(screen.container, 'clip-0')!;
      const frame = pill(screen.container, 'clip-0').querySelector<HTMLElement>('[data-tile-frame]')!;
      expect(readout.getBoundingClientRect().width).toBeLessThanOrEqual(1);
      expect(frame.getBoundingClientRect().width).toBeGreaterThan(1);
      expect(readout.textContent).toBe('720p');
      expect(titleOf(screen.container, 'clip-0')).toContain('Live transcode 720p');
    },
  );

  it('takes the heights the player is lent with its Live transcode controls', async () => {
    const state = signal<TranscodeStatus>({
      active: true,
      height: 720,
      resolution: 0,
      defaultResolution: 0,
      sourceHeight: 2160,
      maxBitrateMbps: 0,
    });
    const transcode: TranscodeControls = {
      state,
      tileHeights: signal(heights({ 'clip-1': 720 })),
      setResolution: () => {},
      saveDefaultResolution: () => {},
      setMaxBitrate: () => {},
      useOriginal: () => {},
    };
    const session = fakeSession({ tiles: 2, layout: 'grid', liveTranscode: true });
    const screen = await render(PlayerShell, { session, surfaces: fakeSurfaces(IDS), transcode });
    await tick();
    expect(resolution(screen.container, 'clip-1')?.textContent).toBe('720p');
    expect(resolution(screen.container, 'clip-0')).toBeNull();
  });
});
