import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { SubtitleBackground, SubtitleLook } from '../src/lib/session';
import { SUB_SIZE_MAX, SUB_SIZE_MIN, SUB_SIZE_STEP, type SubtitleControls } from '../src/lib/subtitles';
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

function fakeSubtitles(sizePct = 100, background: SubtitleBackground = 'outline') {
  const state = signal<SubtitleLook>({ sizePct, background });
  const calls: unknown[][] = [];
  const controls: SubtitleControls = {
    state,
    adjustSize(steps) {
      calls.push(['adjustSize', steps]);
      const sizePct = Math.max(SUB_SIZE_MIN, Math.min(SUB_SIZE_MAX, state.value.sizePct + steps * SUB_SIZE_STEP));
      state.value = { ...state.value, sizePct };
    },
    setBackground(next) {
      calls.push(['setBackground', next]);
      state.value = { ...state.value, background: next };
    },
  };
  return { controls, calls, state };
}

async function mount(
  options: FakeOptions, subtitles?: SubtitleControls, theme?: string, height?: 300 | 180, withPopover?: boolean,
) {
  const session = fakeSession(options);
  const screen = await render(ChromeHarness, { session, subtitles, theme, height, withPopover });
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
    const mounted = await mount(options, fakeSubtitles().controls);
    session = mounted.session;
    const panel = page.getByRole('dialog', { name });
    await expect.element(panel).toBeVisible();
    const el = panel.element() as HTMLElement;
    expect(inside(bounds(el), player())).toBe(true);
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
  });

  it.each(PANELS)('%s scrolls inside the player when its rows are taller than the player', async (name, options) => {
    const mounted = await mount(options, fakeSubtitles().controls, undefined, options.panel === 'compare' ? 300 : 180);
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

  it.each(PANELS)('%s closes on one Escape without the player hearing it, so Adding stays on', async (name, options) => {
    const mounted = await mount({ ...options, capture: true, tiles: options.panel === 'compare' ? 3 : 1 });
    session = mounted.session;
    await expect.element(page.getByRole('dialog', { name })).toBeVisible();
    (mounted.screen.getByTestId('play').element() as HTMLElement).focus();
    await userEvent.keyboard('{Escape}');
    expect(session.commands).toEqual([{ type: 'closePanel' }]);
    await expect.element(page.getByRole('dialog', { name })).not.toBeInTheDocument();
    expect(keys.dispatched).toEqual([]);
    expect(session.chrome.value.capture).toBe(true);
  });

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
    expect(session.commands.filter((c) => c.type !== 'closePanel').map((c) => c.type)).toEqual(['setPicture', 'setPicture']);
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
      { type: 'setLayout', layout: 'grid' }, { type: 'toggleSyncMode' }, { type: 'swapSides' },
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
      { type: 'setOnEnd', mode: 'loop' }, { type: 'setOnEnd', mode: 'next' },
      { type: 'setPicture', mode: 'stretch' }, { type: 'setPicture', mode: 'actual' },
      { type: 'setTranscodeMode', mode: 'always' },
    ]);
    await expect.element(page.getByRole('radio', { name: 'Always' })).toHaveAttribute('aria-checked', 'true');
    await expect.element(page.getByRole('radio', { name: 'Actual' })).toHaveAttribute('aria-checked', 'true');
  });

  it('offers Next only with a folder, and hides live transcode without the capability', async () => {
    const { session } = await mount({ panel: 'settings' });
    const next = page.getByRole('radio', { name: 'Next' });
    await expect.element(next).toBeDisabled();
    await next.click({ force: true });
    expect(session.commands).toEqual([]);
    expect(page.getByRole('group', { name: 'Live transcode' }).query()).toBeNull();
  });

  it('steps the subtitle size between 50% and 250% and picks the background', async () => {
    const { controls, calls, state } = fakeSubtitles(60, 'outline');
    await mount({ panel: 'settings' }, controls);
    const smaller = page.getByRole('button', { name: 'Smaller subtitles' });
    const larger = page.getByRole('button', { name: 'Larger subtitles' });
    const readout = () => document.querySelector('[data-subtitle-size]')?.textContent;
    expect(readout()).toBe('60%');
    await smaller.click();
    expect(readout()).toBe('50%');
    await expect.element(smaller).toBeDisabled();
    await larger.click();
    expect(readout()).toBe('60%');
    await page.getByRole('radio', { name: 'Box' }).click();
    expect(calls).toEqual([['adjustSize', -1], ['adjustSize', 1], ['setBackground', 'box']]);

    state.value = { sizePct: 250, background: 'box' };
    await tick();
    await expect.element(larger).toBeDisabled();
  });

  it('has no subtitle rows without subtitle controls', async () => {
    await mount({ panel: 'settings' });
    expect(document.querySelector('[data-subtitle-size]')).toBeNull();
  });

  it.each([
    ['vpe-theme-vscode-dark', 'rgb(204, 204, 204)'],
    ['vpe-theme-vscode-light', 'rgb(59, 59, 59)'],
    ['vpe-theme-web-dark', 'rgb(230, 230, 230)'],
    ['vpe-theme-web-light', 'rgb(31, 31, 35)'],
  ])('%s themes the panels through --vpe-* tokens', async (theme, fg) => {
    await mount({ panel: 'settings' }, undefined, theme);
    const panel = page.getByRole('dialog', { name: 'Player settings' }).element();
    expect(getComputedStyle(panel).color).toBe(fg);
    expect(getComputedStyle(panel).borderTopLeftRadius).toBe('8px');
    expect(getComputedStyle(panel).boxShadow).toContain('30px');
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
      { type: 'setLayout', layout: 'spotlight' }, { type: 'swapSides' }, { type: 'toggleSyncMode' },
      { type: 'toggleEnlarge', clipId: 'clip-1' }, { type: 'toggleCapture' }, { type: 'leaveCompare' }, { type: 'closePanel' },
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
      { type: 'setClock', clipId: 'clip-1' }, { type: 'setSound', clipId: 'clip-1' },
      { type: 'nudgeOffset', clipId: 'clip-1', direction: -1 }, { type: 'toggleSyncMode' },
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
  beforeEach(() => { keys = bindPlayerKeys(); });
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
    const { session } = await mount({ panel: 'settings' }, undefined, undefined, undefined, true);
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
    const { session } = await mount({ panel: null }, undefined, undefined, undefined, true);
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
