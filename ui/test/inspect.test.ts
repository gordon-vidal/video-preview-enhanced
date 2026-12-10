import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import FolderRail from '../src/features/FolderRail.svelte';
import MediaInfoCard from '../src/features/inspect/MediaInfoCard.svelte';
import { unifyQuality } from '../src/lib/quality';
import type { TranscodeStatus } from '../src/lib/transcode';
import { fakeFolder } from './fixtures/fakeFolder';
import { REMOTE, fakeInspection, fakeMediaInfo, fakeQuality, fakeSourceActions } from './fixtures/fakeInspection';
import { clockAt, fakeSession } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';
import ChromeHarness from './fixtures/ChromeHarness.svelte';
import InspectHarness from './fixtures/InspectHarness.svelte';
import PlayerBarHarness from './fixtures/PlayerBarHarness.svelte';
import ShellHarness from './fixtures/ShellHarness.svelte';

const frames = (n = 2): Promise<void> =>
  new Promise((resolve) => {
    const step = (left: number): void => {
      if (left <= 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(n);
  });

const TC: TranscodeStatus = {
  active: true,
  height: 720,
  resolution: 0,
  defaultResolution: 0,
  sourceHeight: 1080,
  maxBitrateMbps: 0,
  pipeline: 'NVENC H.264',
};

describe('MediaInfoCard', () => {
  it('opens to the facts, copies them and offers Use original only while transcoding', async () => {
    const info = fakeMediaInfo({ transcoded: true });
    const screen = await render(MediaInfoCard, { info });
    const toggle = screen.getByRole('button', { name: /Media info/ });
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.container.querySelector('[data-media-row]')).toBeNull();
    await toggle.click();
    await expect.element(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.container.querySelector('[data-media-title]')?.textContent).toBe('a.mp4');
    expect(screen.container.querySelector('[data-media-row="Video"]')?.textContent).toBe('H.264 High');
    expect(screen.container.querySelector('[role="tablist"]')).toBeNull();
    await screen.getByRole('button', { name: 'Copy' }).click();
    await screen.getByRole('button', { name: 'Use original' }).click();
    expect(info.calls).toEqual([['copy'], ['useOriginal']]);
    await expect.poll(() => screen.getByRole('button', { name: 'Use original' }).query()).toBeNull();
  });

  it('shows one tab per video in Compare and follows the picked one', async () => {
    const info = fakeMediaInfo({ tabs: ['A', 'B'] });
    const screen = await render(MediaInfoCard, { info, expanded: true });
    const tabs = screen.getByRole('tablist', { name: 'Video' }).getByRole('tab');
    expect(tabs.elements().map((t) => t.textContent)).toEqual(['A', 'B']);
    await screen.getByRole('tab', { name: 'B' }).click();
    await expect.element(screen.getByRole('tab', { name: 'B' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.container.querySelector('[data-media-title]')?.textContent).toBe('b.mkv');
    expect(info.calls).toEqual([['select', 1]]);
  });
});

describe('Compare tile info button', () => {
  it("opens the sidebar on Media info at the tile's own tab", async () => {
    const session = fakeSession({ tiles: 2, layout: 'grid' });
    const mediaInfo = fakeMediaInfo({ tabs: ['A', 'B'] });
    const screen = await render(ShellHarness, { session, surfaces: fakeSurfaces(['clip-0', 'clip-1']), mediaInfo });
    expect(screen.getByRole('tabpanel', { name: 'Tools' }).query()).toBeNull();
    await screen.getByRole('button', { name: 'Media info for B' }).click();
    const tools = screen.getByRole('tabpanel', { name: 'Tools' });
    await expect.element(tools.getByRole('button', { name: /Media info/ })).toHaveAttribute('aria-expanded', 'true');
    await expect.element(tools.getByRole('tab', { name: 'B' })).toHaveAttribute('aria-selected', 'true');
    await screen.getByRole('button', { name: 'Media info for A' }).click();
    await expect.element(tools.getByRole('tab', { name: 'A' })).toHaveAttribute('aria-selected', 'true');
    expect(mediaInfo.calls).toEqual([
      ['select', 1],
      ['select', 0],
    ]);
  });
});

describe('InspectionOverlays', () => {
  async function mount(initial: Parameters<typeof fakeInspection>[0] = {}, clearBottom = 0) {
    const session = fakeSession({ tiles: 1 });
    const clockId = session.layout.value.clockId!;
    const surfaces = fakeSurfaces([clockId]);
    const inspection = fakeInspection(initial);
    const screen = await render(InspectHarness, { inspection, session, surfaces, clearBottom });
    const stage = screen.container.querySelector<HTMLElement>('main')!;
    const tile = screen.container.querySelector<HTMLElement>('[data-tile]')!;
    inspection.target = () => tile;
    return { session, surfaces, inspection, screen, stage, tile };
  }

  const move = (el: Element, x: number, y: number): void => {
    const box = el.getBoundingClientRect();
    el.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        pointerType: 'mouse',
        clientX: box.left + x,
        clientY: box.top + y,
      }),
    );
  };

  it('draws the scopes card top-left, ticks it every frame and closes it from ×', async () => {
    const { inspection, screen, stage } = await mount({ scopes: 'parade' });
    const card = screen.container.querySelector<HTMLElement>('[data-scopes-card]')!;
    expect(card.dataset['scopesCard']).toBe('parade');
    expect(screen.container.querySelector('[data-scopes-title]')?.textContent).toBe('RGB parade');
    const view = card.querySelector<HTMLCanvasElement>('[data-scopes-view]')!;
    expect([view.width, view.height]).toEqual([512, 288]);
    const c = card.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    expect([c.left - s.left, c.top - s.top]).toEqual([8, 8]);
    await expect.poll(() => inspection.counts.scopesTicks).toBeGreaterThan(1);
    expect(inspection.counts.scopesCreated).toBe(1);
    await screen.getByRole('button', { name: 'Close scopes' }).click();
    expect(inspection.calls).toContainEqual(['setScopes', null]);
    await expect.poll(() => screen.container.querySelector('[data-scopes-card]')).toBeNull();
    expect(inspection.counts.scopesDisposed).toBe(1);
    const ticks = inspection.counts.scopesTicks;
    await frames(3);
    expect(inspection.counts.scopesTicks).toBe(ticks);
  });

  it('keeps the stats card clear of the floating bar and shows the stats text', async () => {
    const { inspection, screen, stage } = await mount({ stats: true }, 60);
    inspection.text.value = 'frame 12\ndecoder WebCodecs';
    const card = await expect
      .poll(() => screen.container.querySelector<HTMLElement>('[data-stats-card]'))
      .not.toBeNull()
      .then(() => screen.container.querySelector<HTMLElement>('[data-stats-card]')!);
    await expect.poll(() => card.textContent).toContain('decoder WebCodecs');
    expect(Math.round(stage.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom)).toBe(68);
    expect(getComputedStyle(card.querySelector('pre')!).fontFamily).toMatch(/mono|Consolas|Menlo/i);
  });

  it('reads the pixel under the pointer into a loupe and a readout, grids a magnified picture and copies on click', async () => {
    const { inspection, screen, stage, tile } = await mount({ inspector: 'loupe' });
    move(stage, 105, 55);
    await expect.poll(() => screen.container.querySelector('[data-pixel-readout]')).not.toBeNull();
    const readout = screen.container.querySelector<HTMLElement>('[data-pixel-readout]')!;
    expect(readout.textContent).toContain('x 10  y 5');
    expect(readout.textContent).toContain('RGB 30 25 40');
    await expect.poll(() => readout.textContent).toContain('YUV');
    expect(screen.container.querySelector('[data-pixel-loupe]')).not.toBeNull();
    expect(screen.container.querySelector('[data-pixel-crosshair]')).not.toBeNull();
    expect(screen.container.querySelector('[data-pixel-grid]')).not.toBeNull();
    const r = readout.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    expect(r.right).toBeLessThanOrEqual(s.right);
    expect(r.bottom).toBeLessThanOrEqual(s.bottom);

    move(stage, 630, 350);
    await expect.poll(() => readout.textContent).toContain('x 63  y 35');
    const flipped = readout.getBoundingClientRect();
    expect(flipped.right).toBeLessThanOrEqual(s.right);
    expect(flipped.left).toBeLessThan(s.left + 630);

    let reached = false;
    stage.addEventListener(
      'click',
      () => {
        reached = true;
      },
      { once: true },
    );
    const box = tile.getBoundingClientRect();
    tile.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: box.left + 205, clientY: box.top + 105 }));
    expect(inspection.calls).toContainEqual(['pickAt', 20, 10]);
    expect(reached).toBe(false);

    inspection.view.value = { ...inspection.view.peek(), inspector: 'readout' };
    move(stage, 105, 55);
    await expect
      .poll(() => screen.container.querySelector('[data-pixel-overlay]')?.getAttribute('data-pixel-overlay'))
      .toBe('readout');
    await expect.poll(() => screen.container.querySelector('[data-pixel-loupe]')).toBeNull();
  });

  it('leaves no grid or pixel overlay in Compare', async () => {
    const { screen } = await mount({ inspector: 'loupe', multi: true });
    expect(screen.container.querySelector('[data-pixel-overlay]')).toBeNull();
  });

  it('stops reading pixels and ticking scopes once unmounted mid-hover', async () => {
    const { inspection, screen, stage, tile } = await mount({ inspector: 'loupe', scopes: 'waveform' });
    move(stage, 105, 55);
    await expect.poll(() => screen.container.querySelector('[data-pixel-readout]')).not.toBeNull();
    move(stage, 205, 105);
    screen.unmount();
    expect(inspection.counts.scopesDisposed).toBe(1);
    const probes = inspection.counts.probes;
    const ticks = inspection.counts.scopesTicks;
    await frames(3);
    move(stage, 305, 155);
    const box = tile.getBoundingClientRect();
    tile.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: box.left + 5, clientY: box.top + 5 }));
    await frames(3);
    expect(inspection.counts.probes).toBe(probes);
    expect(inspection.counts.scopesTicks).toBe(ticks);
    expect(inspection.calls.filter((c) => c[0] === 'pickAt')).toEqual([]);
  });
});

describe('XrayStrip in the player bar', () => {
  beforeEach(async () => {
    await page.viewport(1200, 600);
  });
  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  it.each([
    ['dock', false],
    ['float', true],
  ] as const)('sits 28px tall right above the seek track (%s bar)', async (_, floating) => {
    const session = fakeSession({ tiles: 1 });
    const inspection = fakeInspection({ xray: true });
    const screen = await render(PlayerBarHarness, {
      session,
      clock: signal(clockAt(2.5)),
      width: 720,
      inspection,
      floating,
    });
    const strip = await expect
      .poll(() => screen.container.querySelector<HTMLElement>('[data-xray-strip]'))
      .not.toBeNull()
      .then(() => screen.container.querySelector<HTMLElement>('[data-xray-strip]')!);
    expect(strip.getBoundingClientRect().height).toBe(28);
    const track = screen.container.querySelector<HTMLElement>('[data-seek-bar], [role="slider"]')!;
    const gap = track.getBoundingClientRect().top - strip.getBoundingClientRect().bottom;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(12);
    expect(Math.abs(strip.getBoundingClientRect().width - track.getBoundingClientRect().width)).toBeLessThanOrEqual(24);
    expect(inspection.counts.xrayCreated).toBe(1);
    expect(inspection.xrayParts?.hoverTarget).toBe(strip);
    const canvas = strip.querySelector('canvas')!;
    await expect.poll(() => canvas.width).toBe(Math.round(strip.clientWidth * devicePixelRatio));
    expect(strip.querySelector('[data-xray-legend]')?.textContent).toBe('I P B · H.264');
    await expect.poll(() => screen.container.querySelectorAll('[data-seek-chapter-tick]').length).toBe(1);

    inspection.view.value = { ...inspection.view.peek(), xray: false };
    await expect.poll(() => screen.container.querySelector('[data-xray-strip]')).toBeNull();
    expect(inspection.counts.xrayDisposed).toBe(1);
    expect(screen.container.querySelectorAll('[data-seek-chapter-tick]')).toHaveLength(0);
  });
});

describe('unifyQuality', () => {
  it('prefers a remote stream with several variants, keeping a Live transcode cap when one runs', () => {
    const q = unifyQuality(REMOTE, TC, 'auto');
    expect(q.kind).toBe('remote');
    expect(q.label).toBe('Auto (1080p)');
    expect(q.chip).toBe('1080p');
    expect(q.rows.map((r) => r.label)).toEqual(['Auto', '1080p', '720p', '360p']);
    expect(q.transcodeCap).toBe(true);
    expect(unifyQuality(REMOTE, { ...TC, active: false }, 'auto').transcodeCap).toBe(false);
    expect(unifyQuality(REMOTE, TC, 'off').transcodeCap).toBe(false);
  });

  it('falls back to the Live transcode resolution, then to nothing', () => {
    const single = { ...REMOTE, variants: REMOTE.variants.slice(0, 1) };
    expect(unifyQuality(single, TC, 'auto')).toMatchObject({ kind: 'transcode', label: 'Auto (720p)', chip: '720p' });
    expect(unifyQuality(null, { ...TC, resolution: 480, height: 480 }, 'always')).toMatchObject({
      label: '480p',
      chip: '480p',
    });
    expect(unifyQuality(null, { ...TC, active: false }, 'auto')).toMatchObject({ kind: 'transcode', chip: null });
    expect(unifyQuality(null, TC, 'off').kind).toBe('none');
    expect(unifyQuality(null, null, 'auto').kind).toBe('none');
  });
});

describe('Quality picker', () => {
  it('lists a remote stream’s variants under one Quality row and picks one', async () => {
    const session = fakeSession({ panel: 'settings' });
    const quality = fakeQuality();
    await render(ChromeHarness, { session, quality });
    const row = page.getByRole('button', { name: 'Quality: Auto (1080p)' });
    await expect.element(row).toBeVisible();
    expect(row.element().hasAttribute('data-transcode-resolution')).toBe(false);
    await row.click();
    const radios = page.getByRole('radiogroup', { name: 'Stream quality' }).getByRole('radio');
    expect(radios.elements().map((r) => r.querySelector('span')?.textContent)).toEqual([
      'Auto',
      '1080p',
      '720p',
      '360p',
    ]);
    expect(page.getByRole('radiogroup', { name: 'Transcode resolution' }).query()).toBeNull();
    await page.getByRole('radio', { name: /^720p/ }).click();
    expect(quality.calls).toEqual([['pick', 1]]);
    await expect.element(page.getByRole('button', { name: 'Quality: 720p' })).toBeVisible();
  });

  it('hides the row for a single-variant file without transcoding', async () => {
    const session = fakeSession({ panel: 'settings' });
    await render(ChromeHarness, { session, quality: fakeQuality(null) });
    await expect.element(page.getByRole('dialog', { name: 'Player settings' })).toBeVisible();
    expect(page.getByRole('button', { name: /^Quality:/ }).query()).toBeNull();
  });
});

describe('FolderRail Tools: Media info, Inspect and Source', () => {
  async function mountTools(initial: Parameters<typeof fakeInspection>[0] = {}, canExternal = true) {
    const session = fakeSession({ folderRail: true });
    const inspection = fakeInspection(initial);
    const mediaInfo = fakeMediaInfo();
    const sourceActions = fakeSourceActions(canExternal);
    const screen = await render(FolderRail, {
      session,
      folder: fakeFolder(),
      showTools: true,
      inspection,
      mediaInfo,
      sourceActions,
      openSection: { tab: 'tools', tool: 'info', seq: 1 },
    });
    await tick();
    return { session, inspection, mediaInfo, sourceActions, screen };
  }

  it('opens on Media info expanded, then switches each inspect tool and runs the source actions', async () => {
    const { inspection, sourceActions, screen } = await mountTools();
    const tools = screen.getByRole('tabpanel', { name: 'Tools' });
    await expect.element(tools).toBeVisible();
    await expect.element(tools.getByRole('button', { name: /Media info/ })).toHaveAttribute('aria-expanded', 'true');
    await tools.getByRole('switch', { name: 'Scopes' }).click();
    await tools.getByRole('radio', { name: 'Vector' }).click();
    await tools.getByRole('switch', { name: 'Scopes' }).click();
    await tools.getByRole('switch', { name: 'Scopes' }).click();
    await tools.getByRole('switch', { name: 'Pixel inspector' }).click();
    await tools.getByRole('switch', { name: 'Stats' }).click();
    await tools.getByRole('switch', { name: 'Codec X-ray' }).click();
    expect(inspection.calls).toEqual([
      ['setScopes', 'waveform'],
      ['setScopes', 'vector'],
      ['setScopes', null],
      ['setScopes', 'vector'],
      ['setInspector', 'loupe'],
      ['toggleStats'],
      ['toggleXray'],
    ]);
    await tools.getByRole('button', { name: 'Open video URL…' }).click();
    await tools.getByRole('button', { name: 'Open in system player' }).click();
    expect(sourceActions.calls).toEqual(['openUrl', 'openExternal']);
  });

  it('hides the pixel inspector in Compare, disables X-ray with a reason, and drops the system player for URLs', async () => {
    const { screen } = await mountTools({ multi: true, xrayAvailable: false }, false);
    const tools = screen.getByRole('tabpanel', { name: 'Tools' });
    await expect.element(tools).toBeVisible();
    expect(tools.getByRole('switch', { name: 'Pixel inspector' }).query()).toBeNull();
    await expect.element(tools.getByRole('switch', { name: 'Codec X-ray' })).toBeDisabled();
    expect(screen.container.querySelector('[data-inspect-row="xray"]')?.getAttribute('title')).toMatch(
      /built-in decoder/,
    );
    expect(tools.getByRole('button', { name: 'Open in system player' }).query()).toBeNull();
    await expect.element(tools.getByRole('button', { name: 'Open video URL…' })).toBeVisible();
  });
});
