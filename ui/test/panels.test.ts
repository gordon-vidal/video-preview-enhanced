import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { AutoplayControls } from '../src/lib/host';
import type { TranscodeControls, TranscodeStatus } from '../src/lib/transcode';
import ChromeHarness from './fixtures/ChromeHarness.svelte';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

type Bounds = { left: number; right: number; top: number; bottom: number };
const bounds = (el: Element): Bounds => {
  const { left, right, top, bottom } = el.getBoundingClientRect();
  return { left, right, top, bottom };
};
const inside = (inner: Bounds, outer: Bounds): boolean =>
  inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;

function fakeTranscode(extra: Partial<TranscodeStatus> = {}) {
  const state = signal<TranscodeStatus>({
    active: true,
    height: 1080,
    resolution: 0,
    defaultResolution: 0,
    sourceHeight: 2160,
    maxBitrateMbps: 0,
    pipeline: 'NVENC H.264 · 1080p · 8.2 Mb/s',
    ...extra,
  });
  const calls: unknown[][] = [];
  const controls: TranscodeControls = {
    state,
    setResolution(height) {
      calls.push(['setResolution', height]);
      state.value = { ...state.value, resolution: height };
    },
    saveDefaultResolution(height) {
      calls.push(['saveDefaultResolution', height]);
      state.value = { ...state.value, defaultResolution: height };
    },
    setMaxBitrate(mbps) {
      calls.push(['setMaxBitrate', mbps]);
      state.value = { ...state.value, maxBitrateMbps: mbps };
    },
    useOriginal() {
      calls.push(['useOriginal']);
    },
  };
  return { controls, calls, state };
}

async function mount(
  options: FakeOptions,
  theme?: string,
  height?: 300 | 180,
  withPopover?: boolean,
  transcode?: TranscodeControls,
  autoplay?: AutoplayControls,
) {
  const session = fakeSession(options);
  const screen = await render(ChromeHarness, { session, theme, height, withPopover, transcode, autoplay });
  return { session, screen };
}

const PANELS = [
  ['Player settings', { panel: 'settings', liveTranscode: true }],
  ['Compare', { panel: 'compare', tiles: 6, maxVideos: 8, capture: true }],
] as const;

const player = (): Bounds => bounds(document.querySelector('[data-testid="player"]')!);

describe('panels in a 480×300 player', () => {
  let keys: KeyRouting;
  let session: ReturnType<typeof fakeSession>;

  beforeEach(() => {
    keys = bindPlayerKeys((action) => {
      if (action === 'escape' && session.chrome.value.capture) session.execute({ type: 'toggleCapture' });
    });
  });
  afterEach(() => keys.dispose());

  it.each(PANELS)('%s stays inside all four edges of a 480×300 player', async (name, options) => {
    const mounted = await mount(options);
    session = mounted.session;
    const panel = page.getByRole('dialog', { name });
    await expect.element(panel).toBeVisible();
    const el = panel.element() as HTMLElement;
    expect(inside(bounds(el), player())).toBe(true);
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
  });

  it.each(PANELS)('%s scrolls inside the player when its rows are taller than the player', async (name, options) => {
    const mounted = await mount(
      options,
      undefined,
      options.panel === 'compare' ? 300 : 180,
      false,
      options.panel === 'settings' ? fakeTranscode().controls : undefined,
    );
    session = mounted.session;
    const panel = page.getByRole('dialog', { name });
    await expect.element(panel).toBeVisible();
    const el = panel.element() as HTMLElement;
    expect(inside(bounds(el), player())).toBe(true);
    expect(getComputedStyle(el).overflowY).toBe('auto');
    expect(el.scrollHeight).toBeGreaterThan(el.clientHeight);
    el.scrollTop = 40;
    expect(el.scrollTop).toBeGreaterThan(0);
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
  });

  it.each(PANELS)(
    '%s closes on one Escape without the player hearing it, so Adding stays on',
    async (name, options) => {
      const mounted = await mount({ ...options, capture: true, tiles: options.panel === 'compare' ? 3 : 1 });
      session = mounted.session;
      await expect.element(page.getByRole('dialog', { name })).toBeVisible();
      (mounted.screen.getByTestId('play').element() as HTMLElement).focus();
      await userEvent.keyboard('{Escape}');
      expect(session.commands).toEqual([{ type: 'closePanel' }]);
      await expect.element(page.getByRole('dialog', { name })).not.toBeInTheDocument();
      expect(keys.dispatched).toEqual([]);
      expect(session.chrome.value.capture).toBe(true);
    },
  );

  it.each(PANELS)('%s gives focus back when it closes from inside', async (name, options) => {
    const mounted = await mount({ ...options, panel: null });
    session = mounted.session;
    const play = mounted.screen.getByTestId('play');
    (play.element() as HTMLElement).focus();
    session.execute({ type: 'openPanel', panel: options.panel });
    const panel = page.getByRole('dialog', { name });
    await expect.element(panel).toHaveFocus();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect.element(panel).not.toBeInTheDocument();
    await expect.element(play).toHaveFocus();
  });

  it.each(PANELS)('%s stops claiming Escape when it unmounts while open', async (name, options) => {
    const mounted = await mount(options);
    session = mounted.session;
    await expect.element(page.getByRole('dialog', { name })).toBeVisible();
    await mounted.screen.unmount();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(escape);
    expect(keys.dispatched).toEqual(['escape']);
  });

  it('settings controls keep their keys while m still mutes', async () => {
    const mounted = await mount({ panel: 'settings', liveTranscode: true });
    session = mounted.session;
    const fit = page.getByRole('radio', { name: 'Fit' });
    (fit.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}{Space}{ArrowLeft}{Enter}{ArrowUp}{ArrowDown}');
    (page.getByRole('button', { name: 'Close' }).element() as HTMLElement).focus();
    keys.reachedDocument.length = 0;
    await userEvent.keyboard('{ArrowLeft}{Space}');
    expect(session.commands.filter((c) => c.type !== 'closePanel').map((c) => c.type)).toEqual([
      'setPicture',
      'setPicture',
    ]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual(['mute']);
  });

  it('compare controls keep their keys while m still mutes', async () => {
    const mounted = await mount({ panel: 'compare', tiles: 2 });
    session = mounted.session;
    (page.getByRole('radio', { name: 'Split' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}{Space}');
    (page.getByRole('switch', { name: 'Edit sync offsets' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Space}');
    (page.getByRole('button', { name: /Swap/ }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}{ArrowDown}');
    (page.getByRole('button', { name: 'Spotlight B' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    expect(session.commands).toEqual([
      { type: 'setLayout', layout: 'grid' },
      { type: 'toggleSyncMode' },
      { type: 'swapSides' },
      { type: 'toggleEnlarge', clipId: 'clip-0' },
    ]);
    expect(keys.dispatched).toEqual([]);
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual(['mute']);
  });
});

describe('SettingsPanel commands', () => {
  it('is closed until the session opens the settings panel', async () => {
    const { session } = await mount({});
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    session.execute({ type: 'openPanel', panel: 'settings' });
    await expect.element(page.getByRole('dialog', { name: 'Player settings' })).toBeVisible();
  });

  it('sets on end, picture and live transcode', async () => {
    const { session } = await mount({ panel: 'settings', liveTranscode: true, nextInFolder: true });
    await page.getByRole('radio', { name: 'Loop' }).click();
    await page.getByRole('radio', { name: 'Next' }).click();
    await page.getByRole('radio', { name: 'Stretch' }).click();
    await page.getByRole('radio', { name: 'Actual' }).click();
    await page.getByRole('radio', { name: 'Always' }).click();
    expect(session.commands).toEqual([
      { type: 'setOnEnd', mode: 'loop' },
      { type: 'setOnEnd', mode: 'next' },
      { type: 'setPicture', mode: 'stretch' },
      { type: 'setPicture', mode: 'actual' },
      { type: 'setTranscodeMode', mode: 'always' },
    ]);
    await expect.element(page.getByRole('radio', { name: 'Always' })).toHaveAttribute('aria-checked', 'true');
    await expect.element(page.getByRole('radio', { name: 'Actual' })).toHaveAttribute('aria-checked', 'true');
  });

  it('zooms the picture in and out and resets it from the Zoom row', async () => {
    const { session } = await mount({ panel: 'settings' });
    await page.getByRole('button', { name: 'Zoom in' }).click();
    await page.getByRole('button', { name: 'Zoom out' }).click();
    await expect.element(page.getByRole('button', { name: 'Reset', exact: true })).toBeDisabled();
    expect(session.commands).toEqual([
      { type: 'zoomBy', factor: 1.25 },
      { type: 'zoomBy', factor: 1 / 1.25 },
    ]);
  });

  it('shows Play when opened only when the page lends the setting, and writes the choice back', async () => {
    await mount({ panel: 'settings' });
    expect(page.getByRole('switch', { name: 'Play when opened' }).query()).toBeNull();
  });

  it('flips Play when opened through the lent setting', async () => {
    const state = signal(true);
    const calls: boolean[] = [];
    await mount({ panel: 'settings' }, undefined, undefined, undefined, undefined, {
      state,
      set(on) {
        calls.push(on);
        state.value = on;
      },
    });
    const sw = page.getByRole('switch', { name: 'Play when opened' });
    await expect.element(sw).toHaveAttribute('aria-checked', 'true');
    await sw.click();
    expect(calls).toEqual([false]);
    await expect.element(sw).toHaveAttribute('aria-checked', 'false');
  });

  it('offers Next only with a folder, and hides live transcode without the capability', async () => {
    const { session } = await mount({ panel: 'settings' });
    const next = page.getByRole('radio', { name: 'Next' });
    await expect.element(next).toBeDisabled();
    await next.click({ force: true });
    expect(session.commands).toEqual([]);
    expect(page.getByRole('group', { name: 'Live transcode' }).query()).toBeNull();
  });

  it('leaves Speed and the subtitle look to the bar menus', async () => {
    await mount({ panel: 'settings', liveTranscode: true });
    await expect.element(page.getByRole('group', { name: 'Picture' })).toBeVisible();
    expect(page.getByRole('group', { name: 'Speed' }).query()).toBeNull();
    expect(page.getByRole('group', { name: 'Subtitle size' }).query()).toBeNull();
    expect(page.getByRole('group', { name: 'Subtitle background' }).query()).toBeNull();
    expect(document.querySelector('[data-subtitle-size]')).toBeNull();
  });

  it.each([
    ['vpe-theme-vscode-dark', 'rgb(204, 204, 204)'],
    ['vpe-theme-vscode-light', 'rgb(59, 59, 59)'],
    ['vpe-theme-web-dark', 'rgb(230, 230, 230)'],
    ['vpe-theme-web-light', 'rgb(31, 31, 35)'],
  ])('%s themes the panels through --vpe-* tokens', async (theme, fg) => {
    await mount({ panel: 'settings' }, theme);
    const panel = page.getByRole('dialog', { name: 'Player settings' }).element();
    expect(getComputedStyle(panel).color).toBe(fg);
    expect(getComputedStyle(panel).borderTopLeftRadius).toBe('8px');
    expect(getComputedStyle(panel).boxShadow).toContain('30px');
  });
});

describe('SettingsPanel live transcode', () => {
  const rowOf = (el: Element): HTMLElement => el.closest<HTMLElement>(`.${CSS.escape('min-h-[30px]')}`)!;
  const labelOf = (row: HTMLElement): HTMLElement => row.firstElementChild as HTMLElement;

  it('lays Quality, Max bitrate and the active stream out in the same rows as On end and Picture', async () => {
    const { controls } = fakeTranscode();
    await mount({ panel: 'settings', liveTranscode: true }, undefined, 300, false, controls);
    const pictureGroup = page.getByRole('group', { name: 'Picture' }).element();
    const pictureRow = rowOf(pictureGroup);
    const resButton = page.getByRole('button', { name: /^Quality:/ }).element();
    const bitrateGroup = page.getByRole('group', { name: 'Max bitrate' }).element();
    const active = document.querySelector<HTMLElement>('[data-transcode-active]')!;
    for (const row of [rowOf(resButton), rowOf(bitrateGroup), active]) {
      expect(row.getBoundingClientRect().height).toBeGreaterThanOrEqual(30);
    }
    for (const row of [rowOf(resButton), rowOf(bitrateGroup)]) {
      const label = getComputedStyle(labelOf(row));
      const reference = getComputedStyle(labelOf(pictureRow));
      expect([label.color, label.fontSize, label.fontWeight, label.fontFamily]).toEqual([
        reference.color,
        reference.fontSize,
        reference.fontWeight,
        reference.fontFamily,
      ]);
    }
    const seg = getComputedStyle(pictureGroup);
    for (const control of [resButton, bitrateGroup]) {
      const style = getComputedStyle(control);
      expect(control.getBoundingClientRect().height).toBe(pictureGroup.getBoundingClientRect().height);
      expect([style.borderTopColor, style.borderRadius, style.fontSize]).toEqual([
        seg.borderTopColor,
        seg.borderRadius,
        seg.fontSize,
      ]);
    }
    const useOriginal = page.getByRole('button', { name: 'Use original' }).element();
    expect(useOriginal.getBoundingClientRect().height).toBe(28);
    expect(active.textContent).toContain('NVENC H.264');
  });

  it('keeps Auto, the slider, the free number and Use original working', async () => {
    const { controls, calls } = fakeTranscode();
    await mount({ panel: 'settings', liveTranscode: true }, undefined, 300, false, controls);
    const auto = page.getByRole('button', { name: 'Auto', exact: true });
    await expect.element(auto).toHaveAttribute('aria-pressed', 'true');
    await auto.click();
    await expect.element(auto).toHaveAttribute('aria-pressed', 'false');
    const input = page.getByRole('spinbutton', { name: 'Max bitrate value' });
    await input.fill('80');
    await page.getByRole('slider', { name: 'Max bitrate Mb/s' }).element().focus();
    await userEvent.keyboard('{Home}');
    await page.getByRole('button', { name: 'Use original' }).click();
    expect(calls).toEqual([['setMaxBitrate', 12], ['setMaxBitrate', 80], ['setMaxBitrate', 1], ['useOriginal']]);
  });

  it('rewrites the bitrate input to the value it committed, so no stale text stays', async () => {
    const { controls, calls } = fakeTranscode();
    await mount({ panel: 'settings', liveTranscode: true }, undefined, 300, false, controls);
    const input = page.getByRole('spinbutton', { name: 'Max bitrate value' });
    const el = input.element() as HTMLInputElement;
    await input.fill('-5');
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(el.value).toBe('');
    await input.fill('12.6');
    el.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(el.value).toBe('13');
    expect(calls.filter((c) => c[0] === 'setMaxBitrate').map((c) => c[1])).toEqual([0, 13]);
  });

  it('drills into Quality and saves a Global default when that scope is picked', async () => {
    const { controls, calls } = fakeTranscode({ sourceHeight: 1080 });
    await mount({ panel: 'settings', liveTranscode: true }, undefined, 300, false, controls);
    await page.getByRole('button', { name: 'Quality: Auto (1080p)' }).click();
    const radios = page.getByRole('radiogroup', { name: 'Transcode resolution' }).getByRole('radio');
    expect(radios.elements().map((r) => r.textContent?.trim())).toEqual([
      'Auto',
      '1080p',
      '720p',
      '480p',
      '360p',
      '240p',
      '144p',
    ]);
    for (const r of radios.elements()) expect(r.getBoundingClientRect().height).toBe(28);
    await page.getByRole('radio', { name: 'Global' }).click();
    await page.getByRole('radio', { name: '720p' }).click();
    expect(calls).toEqual([
      ['setResolution', 720],
      ['saveDefaultResolution', 720],
    ]);
    await expect.element(page.getByRole('button', { name: /^Quality: 720p/ })).toBeVisible();
  });
});

describe('ComparePanel commands', () => {
  it('runs layout, swap, sync, spotlight, add and exit through the session', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 2 });
    await page.getByRole('radio', { name: 'Spotlight' }).click();
    await page.getByRole('button', { name: /Swap/ }).click();
    await page.getByRole('switch', { name: 'Edit sync offsets' }).click();
    await page.getByRole('button', { name: 'Spotlight A' }).click();
    await expect.element(page.getByRole('button', { name: 'Spotlight A' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: /Add videos/ }).click();
    await expect.element(page.getByRole('button', { name: /Add videos/ })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Exit compare' }).click();
    expect(session.commands).toEqual([
      { type: 'setLayout', layout: 'spotlight' },
      { type: 'swapSides' },
      { type: 'toggleSyncMode' },
      { type: 'toggleEnlarge', clipId: 'clip-1' },
      { type: 'toggleCapture' },
      { type: 'leaveCompare' },
      { type: 'closePanel' },
    ]);
  });

  it('removes a clip through the session', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 3 });
    await page.getByRole('button', { name: 'Remove A' }).click();
    expect(session.commands).toEqual([{ type: 'removeClip', clipId: 'clip-0' }]);
  });

  it('disables Split and Swap at three clips and sends nothing for them', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 3 });
    const split = page.getByRole('radio', { name: 'Split' });
    const swap = page.getByRole('button', { name: /Swap/ });
    await expect.element(split).toBeDisabled();
    await expect.element(swap).toBeDisabled();
    await split.click({ force: true });
    await swap.click({ force: true });
    expect(session.commands).toEqual([]);
    expect(page.getByRole('listitem').elements()).toHaveLength(3);
  });

  it('stays hidden over a single video and closes the session panel once', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 2 });
    session.setTiles(1);
    await expect.poll(() => session.chrome.value.panel).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(session.commands).toEqual([{ type: 'closePanel' }]);
  });

  it('sets the clock and sound tile and steps sync offsets through the session', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 2 });
    await expect.element(page.getByRole('button', { name: 'Clock A' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Clock B' }).click();
    await page.getByRole('button', { name: 'Sound B' }).click();
    await expect.element(page.getByRole('button', { name: 'Sound B' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: 'Earlier B' }).click();
    await expect.element(page.getByRole('group', { name: 'Offset B' })).toHaveTextContent('−1f');
    await page.getByRole('switch', { name: 'Edit sync offsets' }).click();
    await expect.element(page.getByRole('group', { name: 'Offset B' })).not.toBeInTheDocument();
    expect(session.commands).toEqual([
      { type: 'setClock', clipId: 'clip-1' },
      { type: 'setSound', clipId: 'clip-1' },
      { type: 'nudgeOffset', clipId: 'clip-1', direction: -1 },
      { type: 'toggleSyncMode' },
    ]);
  });

  it('marks the spotlight tile', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 3 });
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-2' });
    await expect.element(page.getByRole('button', { name: 'Spotlight C' })).toHaveAttribute('aria-pressed', 'true');
    expect(document.querySelector('[data-tile="clip-2"] [data-spotlight-mark]')).not.toBeNull();
    expect(document.querySelector('[data-tile="clip-0"] [data-spotlight-mark]')).toBeNull();
  });
});

describe('panel review fixes', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  it('closes the Compare panel when Exit compare ends Compare', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 2 });
    await page.getByRole('button', { name: 'Exit compare' }).click();
    await expect.element(page.getByRole('dialog', { name: 'Compare' })).not.toBeInTheDocument();
    expect(session.commands).toEqual([{ type: 'leaveCompare' }, { type: 'closePanel' }]);
    expect(session.chrome.value.panel).toBeNull();
  });

  it('closes the Compare panel when removing one of the last two clips', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 2 });
    await page.getByRole('button', { name: 'Remove B' }).click();
    await expect.element(page.getByRole('dialog', { name: 'Compare' })).not.toBeInTheDocument();
    expect(session.commands).toEqual([{ type: 'removeClip', clipId: 'clip-1' }, { type: 'closePanel' }]);
  });

  it('keeps the Compare panel open while removing leaves two clips', async () => {
    const { session } = await mount({ panel: 'compare', tiles: 3 });
    await page.getByRole('button', { name: 'Remove C' }).click();
    await expect.element(page.getByRole('listitem')).toHaveLength(2);
    await expect.element(page.getByRole('dialog', { name: 'Compare' })).toBeVisible();
    expect(session.commands).toEqual([{ type: 'removeClip', clipId: 'clip-2' }]);
  });

  it('scrolls an overflowing panel with the wheel without the stage hearing it', async () => {
    const mounted = await mount({ panel: 'compare', tiles: 6, maxVideos: 8 });
    const stage = vi.fn();
    const playerEl = mounted.screen.getByTestId('player').element();
    playerEl.addEventListener('wheel', stage);
    const panel = page.getByRole('dialog', { name: 'Compare' });
    const el = panel.element() as HTMLElement;
    expect(el.scrollHeight).toBeGreaterThan(el.clientHeight);
    await userEvent.wheel(panel, { delta: { y: 120 } });
    await expect.poll(() => el.scrollTop).toBeGreaterThan(0);
    expect(stage).not.toHaveBeenCalled();
    playerEl.removeEventListener('wheel', stage);
  });

  it('one Escape closes only a popover opened over Settings, the next closes Settings', async () => {
    const { session } = await mount({ panel: 'settings' }, undefined, undefined, true);
    const settings = page.getByRole('dialog', { name: 'Player settings' });
    await page.getByRole('button', { name: 'Volume' }).click();
    const volume = page.getByRole('dialog', { name: 'Volume' });
    await expect.element(volume).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(volume).not.toBeInTheDocument();
    await expect.element(settings).toBeVisible();
    expect(session.commands).toEqual([]);
    expect(keys.dispatched).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await expect.element(settings).not.toBeInTheDocument();
    expect(session.commands).toEqual([{ type: 'closePanel' }]);
    expect(keys.dispatched).toEqual([]);
  });

  it('one Escape closes only Settings when opened over an already-open popover, the next closes the popover', async () => {
    const { session } = await mount({ panel: null }, undefined, undefined, true);
    await page.getByRole('button', { name: 'Volume' }).click();
    const volume = page.getByRole('dialog', { name: 'Volume' });
    await expect.element(volume).toBeVisible();
    session.execute({ type: 'openPanel', panel: 'settings' });
    const settings = page.getByRole('dialog', { name: 'Player settings' });
    await expect.element(settings).toBeVisible();
    session.commands.length = 0;

    await userEvent.keyboard('{Escape}');
    await expect.element(settings).not.toBeInTheDocument();
    await expect.element(volume).toBeVisible();
    expect(session.commands).toEqual([{ type: 'closePanel' }]);
    expect(keys.dispatched).toEqual([]);

    await userEvent.keyboard('{Escape}');
    await expect.element(volume).not.toBeInTheDocument();
    expect(keys.dispatched).toEqual([]);
  });
});
