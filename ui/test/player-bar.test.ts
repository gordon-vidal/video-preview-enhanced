import { signal, type Signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { DesktopInputAdapter } from '../../media/ui/DesktopInputAdapter';
import { formatClock, formatTimecode, type PlaybackClockSnapshot } from '../src/lib/clock';
import type { StepSizeValue } from '../src/lib/host';
import type { SubtitleBackground, SubtitleLook } from '../src/lib/session';
import { SUB_SIZE_MAX, SUB_SIZE_MIN, SUB_SIZE_STEP, type SubtitleControls } from '../src/lib/subtitles';
import type { TrackControls, TracksState } from '../src/lib/tracks';
import { clockAt, fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { pageSignal } from './fixtures/pageSignals';
import PlayerBarHarness from './fixtures/PlayerBarHarness.svelte';

type Bounds = { left: number; right: number; top: number; bottom: number };

const bounds = (el: Element): Bounds => {
  const { left, right, top, bottom } = el.getBoundingClientRect();
  return { left, right, top, bottom };
};

const inside = (inner: Bounds, outer: Bounds): boolean =>
  inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;

const STATES: readonly [string, FakeOptions][] = [
  ['single clip', { tiles: 1 }],
  ['2-up Compare while Adding', { tiles: 2, capture: true }],
];

async function mount(options: FakeOptions, width: 320 | 360 | 480 | 720 | 1100 = 480, theme?: string) {
  const session = fakeSession(options);
  const clock = signal(clockAt(2.5));
  const screen = await render(PlayerBarHarness, { session, clock, width, theme });
  const row = screen.container.querySelector<HTMLElement>('[data-bar-row]')!;
  return { session, clock, screen, row };
}

describe('clock formatting', () => {
  it('formatClock shows m:ss.cc (h:mm:ss.cc from an hour), cut to whole centiseconds, never rounded up', () => {
    expect(formatClock(0)).toBe('0:00.00');
    expect(formatClock(9.999)).toBe('0:09.99');
    expect(formatClock(62.599)).toBe('1:02.59');
    expect(formatClock(3725.5)).toBe('1:02:05.50');
    expect(formatClock(Number.NaN)).toBe('0:00.00');
    expect(formatTimecode(0, 25)).toBe('00:00:00:00');
    expect(formatTimecode(3 * 3600 * 30 + 61 * 30 + 7, 29.97)).toBe('03:01:01:07');
  });

  it.each([
    [Number.NaN, 24, '00:00:00:00'],
    [Number.POSITIVE_INFINITY, 24, '00:00:00:00'],
    [-5, 24, '00:00:00:00'],
    [100, Number.POSITIVE_INFINITY, '00:00:03:10'],
    [100, Number.NaN, '00:00:03:10'],
    [100, -24, '00:00:03:10'],
    [100, 0, '00:00:03:10'],
  ])('formatTimecode(%s, %s) falls back to frame 0 and 30 fps for unusable numbers', (frame, fps, text) => {
    expect(formatTimecode(frame, fps)).toBe(text);
  });
});

describe('PlayerBar', () => {
  beforeEach(async () => {
    await page.viewport(1200, 600);
  });

  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  it.each(STATES)('every bar button and chip is 30px high (%s)', async (_, options) => {
    const { row } = await mount(options, options.tiles === 2 ? 480 : 1100);
    const buttons = [...row.querySelectorAll('button:not([data-step-badge])')];
    const shared = [
      'Previous frame',
      'Play',
      'Next frame',
      'Time display (click to cycle format)',
      'Playback speed',
      'Settings',
      'Fullscreen',
    ];
    const modes = options.tiles === 2 ? ['Volume', 'Compare options'] : ['Mute'];
    expect(buttons.map((b) => b.getAttribute('aria-label')).sort()).toEqual([...shared, ...modes].sort());
    for (const button of buttons) expect(button.getBoundingClientRect().height).toBe(30);
  });

  it.each(
    STATES.flatMap(([name, options]) => ([480, 720, 1100] as const).map((width) => [name, width, options] as const)),
  )('%s never overflows at %ipx', async (_, width, options) => {
    const { screen, row } = await mount(options, width);
    const bar = screen.container.querySelector<HTMLElement>('[data-player-bar]')!;
    const player = bounds(screen.getByTestId('player').element());
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
    for (const button of row.querySelectorAll('button')) expect(inside(bounds(button), player)).toBe(true);
  });

  it.each([
    [1, 'wide letters (a wider Linux monospace)'],
    [1.35, 'much wider letters'],
  ] as const)('the time display never clips at 360px with %s: %s', async (spacing, _name) => {
    const style = document.createElement('style');
    style.textContent = `[data-timecode] { letter-spacing: ${spacing === 1 ? 0.12 : 0.3}em; }`;
    document.head.append(style);
    try {
      for (const [, options] of STATES) {
        const { screen, row } = await mount(options, 360);
        const time = row.querySelector<HTMLElement>('[data-timecode]')!;
        const player = bounds(screen.getByTestId('player').element());
        await expect.poll(() => time.scrollWidth <= time.clientWidth).toBe(true);
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
        expect(inside(bounds(time), player)).toBe(true);
        for (const button of row.querySelectorAll('button')) expect(inside(bounds(button), player)).toBe(true);
        await screen.unmount();
      }
    } finally {
      style.remove();
    }
  });

  it('hands the time display mode to the page when it keeps it, and shows the one the page holds', async () => {
    const session = fakeSession({ tiles: 1 });
    const mode = signal<0 | 1 | 2>(2);
    const sets: number[] = [];
    const screen = await render(PlayerBarHarness, {
      session,
      clock: signal(clockAt(2.5)),
      width: 720,
      timeDisplay: {
        state: mode,
        set: (m: 0 | 1 | 2) => {
          sets.push(m);
          mode.value = m;
        },
      },
    });
    const time = screen.getByRole('button', { name: 'Time display (click to cycle format)' });
    await expect.poll(() => time.element().textContent?.trim().startsWith('f')).toBe(true);
    await time.click();
    expect(sets).toEqual([0]);
    await expect.poll(() => time.element().textContent?.includes(formatClock(2.5))).toBe(true);
  });

  it('opens the Compare popover inside a 480px player, switches layout and closes on Escape', async () => {
    const { session, screen } = await mount({ tiles: 2, capture: true });
    const chip = screen.getByRole('button', { name: 'Compare options' });
    await expect.element(chip).toHaveTextContent('2');
    await chip.click();
    const dialog = page.getByRole('dialog', { name: 'Compare options' });
    await expect.element(dialog).toBeVisible();
    const player = bounds(screen.getByTestId('player').element());
    await expect.poll(() => inside(bounds(dialog.element()), player)).toBe(true);

    await page.getByRole('radio', { name: 'Grid' }).click();
    expect(session.commands).toContainEqual({ type: 'setLayout', layout: 'grid' });
    await expect.element(page.getByRole('radio', { name: 'Grid' })).toHaveAttribute('aria-checked', 'true');

    await page.getByRole('switch', { name: 'Edit sync offsets' }).click();
    await page.getByRole('button', { name: /Swap/ }).click();
    expect(session.commands).toContainEqual({ type: 'toggleSyncMode' });
    expect(session.commands).toContainEqual({ type: 'swapSides' });

    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
    await expect.element(chip).toHaveFocus();
  });

  it('closes the popover on Escape without the player hearing it, so Adding stays on', async () => {
    const adapter = new DesktopInputAdapter();
    const dispatched: string[] = [];
    adapter.bindKeyboard(document, {
      ownsKey: () => false,
      handleToolKey: () => false,
      dispatch: (command) => {
        dispatched.push(command.action);
        if (command.action === 'escape') session.execute({ type: 'toggleCapture' });
        return true;
      },
      onUnhandledEscape: () => {},
    });
    const { session, screen } = await mount({ tiles: 2, capture: true });
    try {
      const chip = screen.getByRole('button', { name: 'Compare options' });
      await chip.click();
      const dialog = page.getByRole('dialog', { name: 'Compare options' });
      await expect.element(dialog).toBeVisible();
      await userEvent.keyboard('{Escape}');
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(chip).toHaveFocus();
      expect(dispatched).toEqual([]);
      expect(session.chrome.value.capture).toBe(true);
    } finally {
      adapter.dispose();
    }
  });

  it('stops claiming Escape once a popover unmounts while open', async () => {
    const { screen } = await mount({ tiles: 2 });
    await screen.getByRole('button', { name: 'Compare options' }).click();
    await expect.element(page.getByRole('dialog', { name: 'Compare options' })).toBeVisible();
    await screen.unmount();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
  });

  it('closes the speed menu on Escape without the player hearing it', async () => {
    const adapter = new DesktopInputAdapter();
    const dispatched: string[] = [];
    adapter.bindKeyboard(document, {
      ownsKey: () => false,
      handleToolKey: () => false,
      dispatch: (command) => {
        dispatched.push(command.action);
        return true;
      },
      onUnhandledEscape: () => {},
    });
    const { screen } = await mount({ tiles: 1 }, 720);
    try {
      await screen.getByRole('button', { name: 'Playback speed' }).click();
      await expect.element(page.getByRole('dialog', { name: 'Playback speed' })).toBeVisible();
      await userEvent.keyboard('{Escape}');
      await expect.element(page.getByRole('dialog', { name: 'Playback speed' })).not.toBeInTheDocument();
      expect(dispatched).toEqual([]);
    } finally {
      adapter.dispose();
    }
  });

  it('allows Split and Swap only with exactly two clips, also when a third arrives while open', async () => {
    const { session, screen } = await mount({ tiles: 2 });
    const chip = screen.getByRole('button', { name: 'Compare options' });
    await chip.click();
    const split = page.getByRole('radio', { name: 'Split' });
    const swap = page.getByRole('button', { name: /Swap/ });
    await expect.element(split).toBeEnabled();
    await expect.element(swap).toBeEnabled();

    session.setTiles(3);
    await expect.element(chip).toHaveTextContent('3');
    await expect.element(split).toBeDisabled();
    await expect.element(swap).toBeDisabled();
    await expect.element(page.getByRole('radio', { name: 'Grid' })).toHaveAttribute('aria-checked', 'true');
    await split.click({ force: true });
    await swap.click({ force: true });
    expect(session.commands).toEqual([]);
    expect(session.layout.value.layout).toBe('grid');
  });

  it.each([
    ['Compare panel', { type: 'openPanel', panel: 'compare' }],
    ['Exit compare', { type: 'leaveCompare' }],
  ] as const)('%s runs its command and closes the popover', async (name, command) => {
    const { session, screen } = await mount({ tiles: 2 });
    await screen.getByRole('button', { name: 'Compare options' }).click();
    await page.getByRole('button', { name }).click();
    expect(session.commands).toContainEqual(command);
    await expect.element(page.getByRole('dialog', { name: 'Compare options' })).not.toBeInTheDocument();
  });

  it('keeps the Compare bar to one button in Compare mode (no separate Add button)', async () => {
    const { screen } = await mount({ tiles: 2, capture: true });
    await expect.element(screen.getByRole('button', { name: 'Compare options' })).toBeVisible();
    expect(screen.container.querySelector('[aria-label="Add videos"]')).toBeNull();
  });

  it('hides Compare on the bar for a single clip and shows a single contextual Compare chip when comparing', async () => {
    const single = await mount({ tiles: 1, capture: true });
    expect(single.screen.container.querySelector('[aria-label^="Compare"]')).toBeNull();
    await single.screen.unmount();
    const compare = await mount({ tiles: 2, capture: true });
    await expect.element(compare.screen.getByRole('button', { name: 'Compare options' })).toBeVisible();
  });

  it('has no Compare control when the platform plays one video', async () => {
    const { screen } = await mount({ tiles: 1, maxVideos: 1 });
    expect(screen.container.querySelector('[aria-label^="Compare"]')).toBeNull();
    expect(screen.container.querySelector('[aria-label="Add videos"]')).toBeNull();
  });

  it('shows Speed at 1× when there is room (including 480px) and sheds it first when the bar is truly tight', async () => {
    const wide = await mount({ tiles: 1 }, 480);
    await expect.element(wide.screen.getByRole('button', { name: 'Playback speed' })).toHaveTextContent('1×');
    expect(wide.screen.container.querySelector('[aria-label="Reset speed to 1×"]')).toBeNull();
    await wide.screen.unmount();

    const narrow = await mount({ tiles: 1 }, 320);
    await expect.poll(() => narrow.screen.container.querySelector('[aria-label="Playback speed"]')).toBeNull();
    narrow.session.apply({ type: 'setRate', rate: 1.5 });
    await tick();
    await expect.element(narrow.screen.getByRole('button', { name: 'Playback speed' })).toHaveTextContent('1.5×');
  });

  it('sheds Speed in Compare when truly tight (320px) and keeps it when there is room (480px, 720px, 1100px)', async () => {
    const cramped = await mount({ tiles: 2 }, 320);
    await expect.poll(() => cramped.screen.container.querySelector('[aria-label="Playback speed"]')).toBeNull();
    await cramped.screen.unmount();
    const tight = await mount({ tiles: 2 }, 480);
    await expect.element(tight.screen.getByRole('button', { name: 'Playback speed' })).toBeVisible();
    await tight.screen.unmount();
    const roomy = await mount({ tiles: 2 }, 1100);
    await expect.element(roomy.screen.getByRole('button', { name: 'Playback speed' })).toBeVisible();
  });

  it('offers four presets plus fine − / + steps and sets the picked rate', async () => {
    const { session, screen } = await mount({ tiles: 1 }, 720);
    await screen.getByRole('button', { name: 'Playback speed' }).click();
    const dialog = page.getByRole('dialog', { name: 'Playback speed' });
    await expect.element(dialog).toBeVisible();
    const presets = [...dialog.element().querySelectorAll('button[aria-pressed]')].map((b) => b.textContent?.trim());
    expect(presets).toEqual(['0.5×', '1×', '1.5×', '2×']);
    await dialog.getByRole('button', { name: '1.5×' }).click();
    await dialog.getByRole('button', { name: 'Faster' }).click();
    await dialog.getByRole('button', { name: 'Slower' }).click();
    await dialog.getByRole('button', { name: 'Slower' }).click();
    expect(session.commands).toEqual([
      { type: 'setRate', rate: 1.5 },
      { type: 'setRate', rate: 1.55 },
      { type: 'setRate', rate: 1.5 },
      { type: 'setRate', rate: 1.45 },
    ]);
    await expect.element(screen.getByRole('button', { name: 'Reset speed to 1×' })).toBeInTheDocument();
  });

  it('disables − at 0.25× and + at 4×', async () => {
    const { session, screen } = await mount({ tiles: 1 }, 720);
    session.apply({ type: 'setRate', rate: 0.25 });
    await tick();
    await screen.getByRole('button', { name: 'Playback speed' }).click();
    const dialog = page.getByRole('dialog', { name: 'Playback speed' });
    await expect.element(dialog.getByRole('button', { name: 'Slower' })).toBeDisabled();
    session.apply({ type: 'setRate', rate: 4 });
    await expect.element(dialog.getByRole('button', { name: 'Faster' })).toBeDisabled();
  });

  it('prefixes the time with the clock letter in Compare without adding a standalone sync button to the bar', async () => {
    const { screen } = await mount({ tiles: 2 }, 720);
    expect(screen.container.querySelector('[aria-label="Edit sync offsets"]')).toBeNull();
    const timecode = screen.container.querySelector('[data-timecode]')!;
    expect(timecode.textContent?.replace(/\s+/g, ' ').trim()).toBe('A 0:02.50 / 0:10.00');
  });

  it('has no clock letter with one clip', async () => {
    const { screen } = await mount({ tiles: 1 }, 720);
    expect(screen.container.querySelector('[data-clock-letter]')).toBeNull();
  });

  it('cycles the Prev/Next step size from the hover badge and steps by it', async () => {
    const { session, screen } = await mount({ tiles: 1 }, 720);
    const badges = screen.container.querySelectorAll<HTMLButtonElement>('[data-step-badge]');
    expect([...badges].map((b) => b.textContent?.trim())).toEqual(['1f', '1f']);
    badges[0]!.click();
    await tick();
    expect([...badges].map((b) => b.textContent?.trim())).toEqual(['5f', '5f']);
    await screen.getByRole('button', { name: 'Forward 5 frames' }).click();
    badges[1]!.click();
    await tick();
    await screen.getByRole('button', { name: 'Back 1 second' }).click();
    expect(session.commands).toEqual([
      { type: 'step', frames: 5 },
      { type: 'skip', seconds: -1 },
    ]);
  });

  it('cycles through all five step sizes, 10 s included, and hands each choice to the page', async () => {
    const session = fakeSession({ tiles: 1 });
    const state = signal<StepSizeValue | null>(null);
    const sets: StepSizeValue[] = [];
    const screen = await render(PlayerBarHarness, {
      session,
      clock: signal(clockAt(2.5)),
      width: 720,
      stepSize: {
        state,
        mode: signal<'frame' | 'jump'>('frame'),
        ctrlJump: signal<'frame' | number>('frame'),
        set: (s: StepSizeValue) => {
          sets.push(s);
          state.value = s;
        },
      },
    });
    const badge = (): HTMLButtonElement => screen.container.querySelector<HTMLButtonElement>('[data-step-badge]')!;
    for (let i = 0; i < 5; i++) {
      badge().click();
      await tick();
    }
    expect(sets).toEqual(['frames5', 1, 5, 10, 'frame']);
    state.value = 10;
    await tick();
    expect(badge().textContent?.trim()).toBe('10s');
    await screen.getByRole('button', { name: 'Forward 10 seconds' }).click();
    expect(session.commands).toEqual([{ type: 'skip', seconds: 10 }]);
  });

  it('shows the page-held step size, follows the stepButtons jump setting while none is chosen, and a change elsewhere', async () => {
    const session = fakeSession({ tiles: 1 });
    const state = signal<StepSizeValue | null>(null);
    const mode = signal<'frame' | 'jump'>('jump');
    const ctrl = signal<'frame' | number>(5);
    const screen = await render(PlayerBarHarness, {
      session,
      clock: signal(clockAt(2.5)),
      width: 720,
      stepSize: { state, mode, ctrlJump: ctrl, set: () => {} },
    });
    const badge = (): HTMLButtonElement => screen.container.querySelector<HTMLButtonElement>('[data-step-badge]')!;
    expect(badge().textContent?.trim()).toBe('5s');
    await screen.getByRole('button', { name: 'Back 5 seconds' }).click();
    state.value = 'frames5';
    await tick();
    expect(badge().textContent?.trim()).toBe('5f');
    state.value = null;
    mode.value = 'frame';
    await tick();
    expect(badge().textContent?.trim()).toBe('1f');
    expect(session.commands).toEqual([{ type: 'skip', seconds: -5 }]);
  });

  it('follows the play state and step size the page owns in its own signals runtime', async () => {
    const session = fakeSession({ tiles: 1 });
    const clock = pageSignal(clockAt(2.5));
    const state = pageSignal<StepSizeValue | null>(null);
    const screen = await render(PlayerBarHarness, {
      session,
      clock,
      width: 720,
      stepSize: {
        state,
        mode: pageSignal<'frame' | 'jump'>('frame'),
        ctrlJump: pageSignal<'frame' | number>('frame'),
        set: (s: StepSizeValue) => {
          state.value = s;
        },
      },
    });
    const badge = (): HTMLButtonElement => screen.container.querySelector<HTMLButtonElement>('[data-step-badge]')!;
    await screen.getByRole('button', { name: 'Play', exact: true }).click();
    clock.value = { ...clock.value, playing: true };
    await screen.getByRole('button', { name: 'Pause', exact: true }).click();
    clock.value = { ...clock.value, playing: false };
    await expect.element(screen.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
    badge().click();
    await expect.poll(() => badge().textContent?.trim()).toBe('5f');
    badge().click();
    await expect.poll(() => badge().textContent?.trim()).toBe('1s');
    await screen.getByRole('button', { name: 'Forward 1 second' }).click();
    expect(session.commands).toEqual([{ type: 'togglePlay' }, { type: 'togglePlay' }, { type: 'skip', seconds: 1 }]);
  });

  it('keeps the inline volume slider visible and has no bar sidebar toggle', async () => {
    const { screen, row } = await mount({ tiles: 1 }, 1100);
    const slider = row.querySelector<HTMLElement>('[data-vol-slider]')!;
    expect(getComputedStyle(slider).opacity).toBe('1');
    expect(slider.getBoundingClientRect().width).toBe(72);
    expect(
      screen.container.querySelector('[aria-label="Show tools & folder"], [aria-label="Hide sidebar"]'),
    ).toBeNull();
  });

  it('changes the volume by 5% per wheel notch over the volume control', async () => {
    const { session, row } = await mount({ tiles: 1 }, 1100);
    const vol = row.querySelector<HTMLElement>('[data-vol-slider]')!.parentElement!;
    const wheel = (deltaY: number) => {
      const event = new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true });
      vol.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(wheel(-100)).toBe(true);
    expect(session.commands.at(-1)).toEqual({ type: 'setVolume', volume: 0.85 });
    expect(wheel(100)).toBe(true);
    expect(session.commands.at(-1)).toEqual({ type: 'setVolume', volume: 0.8 });
  });

  it('leaves Ctrl / Cmd + wheel over volume and speed to the page zoom', async () => {
    const { session, row } = await mount({ tiles: 1 }, 1100);
    const vol = row.querySelector<HTMLElement>('[data-vol-slider]')!.parentElement!;
    const speed = row.querySelector<HTMLElement>('[data-opt="speed"]')!;
    session.commands.length = 0;
    for (const target of [vol, speed]) {
      for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
        const event = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true, ...mod });
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
    }
    expect(session.commands).toEqual([]);
  });

  it("says the volume and speed sliders' values as a percentage and a rate", async () => {
    const { screen } = await mount({ tiles: 1 }, 1100);
    await expect.element(page.getByRole('slider', { name: 'Volume level' })).toHaveAttribute('aria-valuetext', '80%');
    await screen.getByRole('button', { name: 'Playback speed' }).click();
    await expect
      .element(page.getByRole('slider', { name: 'Playback speed slider' }))
      .toHaveAttribute('aria-valuetext', '1×');
  });

  it('sets the volume and mutes from the volume popover when narrow', async () => {
    const { session, screen } = await mount({ tiles: 1 }, 320);
    await screen.getByRole('button', { name: 'Volume' }).click();
    const level = page.getByRole('slider', { name: 'Volume level' });
    await expect.element(level).toHaveAttribute('aria-valuenow', '80');
    (level.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(session.commands.at(-1)).toEqual({ type: 'setVolume', volume: 0.81 });
    await page.getByRole('button', { name: 'Mute' }).click();
    expect(session.commands.at(-1)).toEqual({ type: 'toggleMute' });
    await expect.element(page.getByRole('button', { name: 'Unmute' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('names the volume action Enable sound while the browser blocks audio', async () => {
    const { session, screen } = await mount({ tiles: 1, audioBlocked: true }, 320);
    await screen.getByRole('button', { name: 'Volume' }).click();
    const enable = page.getByRole('button', { name: 'Enable sound' });
    await expect.element(enable).toBeVisible();
    await enable.click();
    expect(session.commands).toEqual([{ type: 'toggleMute' }]);
  });

  it('toggles the settings panel', async () => {
    const { session, screen } = await mount({ tiles: 1 });
    await screen.getByRole('button', { name: 'Settings' }).click();
    expect(session.commands).toEqual([{ type: 'togglePanel', panel: 'settings' }]);
  });

  it('keeps Compare off the bar for a single clip', async () => {
    const { screen } = await mount({ tiles: 1 });
    expect(screen.container.querySelector('[aria-label^="Compare"]')).toBeNull();
    expect(screen.container.querySelector('[aria-label="Add videos"]')).toBeNull();
  });

  it('follows the clock signal without timers', async () => {
    const { clock, screen } = await mount({ tiles: 1 });
    const timecode = screen.container.querySelector('[data-timecode]')!;
    const seek = screen.getByRole('slider', { name: 'Seek' }).element();
    expect(timecode.textContent?.trim()).toBe('0:02.50 / 0:10.00');
    expect(seek.getAttribute('aria-valuenow')).toBe('60');
    expect(seek.getAttribute('aria-valuemax')).toBe('239');

    clock.value = clockAt(7.25);
    await tick();
    expect(timecode.textContent?.trim()).toBe('0:07.25 / 0:10.00');
    expect(seek.getAttribute('aria-valuenow')).toBe('174');
    expect(seek.getAttribute('aria-valuetext')).toBe('0:07.25 of 0:10.00');

    clock.value = clockAt(7.25, { playing: true });
    await tick();
    await expect.element(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
  });

  describe.each([
    ['Volume', 'Volume level', { low: { type: 'setVolume', volume: 0 }, high: { type: 'setVolume', volume: 1 } }],
    ['Speed', 'Playback speed slider', { low: { type: 'setRate', rate: 0.25 }, high: { type: 'setRate', rate: 4 } }],
  ] as const)('%s slider dragged outside', (name, label, ends) => {
    const open = async () => {
      const { session, screen } = await mount({ tiles: 1 }, 1100);
      if (name === 'Speed') await screen.getByRole('button', { name: 'Playback speed' }).click();
      const thumb = page.getByRole('slider', { name: label });
      await expect.element(thumb).toBeVisible();
      session.commands.length = 0;
      return { session, screen, thumb: thumb.element() as HTMLElement };
    };
    const last = (session: ReturnType<typeof fakeSession>) => session.commands.at(-1);

    it('follows the pointer past both ends while pressed and stops on release outside', async () => {
      const { session, thumb } = await open();
      const box = thumb.closest<HTMLElement>('[data-slider-root]')!.getBoundingClientRect();
      const y = box.top + box.height / 2;
      const fire = (target: EventTarget, type: string, clientX: number, clientY: number) =>
        target.dispatchEvent(
          new PointerEvent(type, {
            clientX,
            clientY,
            button: 0,
            buttons: type === 'pointerup' ? 0 : 1,
            pointerId: 1,
            pointerType: 'mouse',
            isPrimary: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      fire(thumb, 'pointerdown', box.left + box.width / 2, y);
      fire(document, 'pointermove', box.right + 300, y - 200);
      await tick();
      expect(last(session)).toEqual(ends.high);
      fire(document, 'pointermove', Math.max(1, box.left - 300), y - 150);
      await tick();
      expect(last(session)).toEqual(ends.low);
      fire(document, 'pointerup', Math.max(1, box.left - 300), y - 150);
      const after = session.commands.length;
      fire(document, 'pointermove', box.right + 300, y - 150);
      await tick();
      expect(session.commands.length).toBe(after);
    });

    it('releases a real mouse drag that ends outside the slider', async () => {
      const { session, screen, thumb } = await open();
      const player = screen.getByTestId('player').element() as HTMLElement;
      await userEvent.dragAndDrop(thumb, player, { targetPosition: { x: player.clientWidth - 2, y: 2 } });
      expect(last(session)).toEqual(ends.high);
      await userEvent.dragAndDrop(thumb, player, { targetPosition: { x: 2, y: 2 } });
      expect(last(session)).toEqual(ends.low);
      const after = session.commands.length;
      await userEvent.hover(player, { position: { x: player.clientWidth - 2, y: 2 } });
      await tick();
      expect(session.commands.length).toBe(after);
    });
  });

  it('shows the drag position while scrubbing, seeks, and snaps back to the clock on release', async () => {
    const { session, screen } = await mount({ tiles: 1 });
    const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
    const box = seek.getBoundingClientRect();
    const at = (fraction: number) => ({
      clientX: box.left + box.width * fraction,
      clientY: box.top + box.height / 2,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      bubbles: true,
      cancelable: true,
    });

    seek.dispatchEvent(new PointerEvent('pointerdown', at(0.25)));
    await tick();
    expect(seek.getAttribute('aria-valuenow')).toBe('60');
    seek.dispatchEvent(new PointerEvent('pointermove', at(0.5)));
    await tick();
    expect(seek.getAttribute('aria-valuenow')).toBe('120');
    expect(seek.hasAttribute('data-scrubbing')).toBe(true);
    await nextFrame();
    const last = session.commands.at(-1);
    expect(last?.type).toBe('seekTime');
    expect(last && 'seconds' in last ? last.seconds : Number.NaN).toBeCloseTo(5, 3);

    seek.dispatchEvent(new PointerEvent('pointerup', at(0.5)));
    await tick();
    expect(seek.hasAttribute('data-scrubbing')).toBe(false);
    expect(seek.getAttribute('aria-valuenow')).toBe('60');
  });

  it.each([
    ['vpe-theme-vscode-dark', 'rgb(204, 204, 204)'],
    ['vpe-theme-vscode-light', 'rgb(59, 59, 59)'],
    ['vpe-theme-web-dark', 'rgb(230, 230, 230)'],
    ['vpe-theme-web-light', 'rgb(31, 31, 35)'],
  ])('%s themes the bar through --vpe-* tokens', async (theme, fg) => {
    const { screen } = await mount({ tiles: 2 }, 480, theme);
    const bar = screen.container.querySelector<HTMLElement>('[data-player-bar]')!;
    expect(getComputedStyle(bar).color).toBe(fg);
    expect(getComputedStyle(screen.getByRole('button', { name: 'Settings' }).element()).color).toBe(fg);
    const thumb = screen.container.querySelector('[data-seek-thumb]')!;
    expect(getComputedStyle(thumb).fill).toBe(fg);
  });
});

describe('PlayerBar inside the player keyboard routing', () => {
  let adapter: DesktopInputAdapter;
  let dispatched: string[];
  let reachedDocument: string[];
  const onDocumentKey = (event: KeyboardEvent): void => {
    reachedDocument.push(event.key);
  };

  beforeEach(async () => {
    await page.viewport(1200, 600);
    dispatched = [];
    reachedDocument = [];
    document.addEventListener('keydown', onDocumentKey);
    adapter = new DesktopInputAdapter();
    adapter.bindKeyboard(document, {
      ownsKey: () => false,
      handleToolKey: () => false,
      dispatch: (command) => {
        dispatched.push(command.action);
        return true;
      },
      onUnhandledEscape: () => {},
    });
  });

  afterEach(async () => {
    adapter.dispose();
    document.removeEventListener('keydown', onDocumentKey);
    await page.viewport(1024, 768);
  });

  async function expectMuteStillWorks(): Promise<void> {
    await userEvent.keyboard('m');
    expect(dispatched).toEqual(['mute']);
    expect(reachedDocument).toEqual(['m']);
  }

  it('SeekBar keeps its stepping keys and seeks through the session', async () => {
    const { session, screen } = await mount({ tiles: 1 });
    const seek = screen.getByRole('slider', { name: 'Seek' });
    (seek.element() as HTMLElement).focus();
    await expect.element(seek).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}{ArrowLeft}{ArrowUp}{ArrowDown}{PageUp}{PageDown}{Home}{End}');
    expect(session.commands).toEqual([
      { type: 'step', frames: 1 },
      { type: 'step', frames: -1 },
      { type: 'step', frames: 1 },
      { type: 'step', frames: -1 },
      { type: 'skip', seconds: 10 },
      { type: 'skip', seconds: -10 },
      { type: 'seekFrame', frame: 0 },
      { type: 'seekFrame', frame: 239 },
    ]);
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectMuteStillWorks();
  });

  it('PlayerBar clock and SeekBar share effective duration when duration is Infinity', async () => {
    const { clock, screen } = await mount({ tiles: 1 });
    clock.value = {
      time: 2.5,
      frame: 60,
      duration: Number.POSITIVE_INFINITY,
      frames: 240,
      fps: 24,
      playing: false,
      bufferedEnd: 0,
    };
    await tick();
    expect(screen.container.querySelector('[data-timecode]')?.textContent?.trim()).toBe('0:02.50 / 0:10.00');
    await expect
      .element(screen.getByRole('slider', { name: 'Seek' }))
      .toHaveAttribute('aria-valuetext', '0:02.50 of 0:10.00');
  });

  it('seconds-based SeekBar steps by 1 second on arrow keys without leaking to the player', async () => {
    const { session, clock, screen } = await mount({ tiles: 1 });
    clock.value = { time: 2.5, frame: 0, duration: 10, frames: 0, fps: 0, playing: false, bufferedEnd: 0 };
    await tick();
    const seek = screen.getByRole('slider', { name: 'Seek' });
    (seek.element() as HTMLElement).focus();
    await expect.element(seek).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}{ArrowLeft}{ArrowUp}{ArrowDown}');
    expect(session.commands).toEqual([
      { type: 'skip', seconds: 1 },
      { type: 'skip', seconds: -1 },
      { type: 'skip', seconds: 1 },
      { type: 'skip', seconds: -1 },
    ]);
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectMuteStillWorks();
  });

  it('ComparePopover keeps its control keys and lets m through', async () => {
    const { session, screen } = await mount({ tiles: 2 });
    const chip = screen.getByRole('button', { name: 'Compare options' });
    (chip.element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('dialog', { name: 'Compare options' })).toBeVisible();
    const split = page.getByRole('radio', { name: 'Split' });
    (split.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}{Space}');
    await expect.element(page.getByRole('radio', { name: 'Grid' })).toHaveAttribute('aria-checked', 'true');
    (page.getByRole('switch', { name: 'Edit sync offsets' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Space}');
    (page.getByRole('button', { name: /Swap/ }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Enter}');
    expect(session.commands).toEqual([
      { type: 'setLayout', layout: 'grid' },
      { type: 'toggleSyncMode' },
      { type: 'swapSides' },
    ]);
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectMuteStillWorks();
  });
});

function fakeTracks(extra: Partial<TracksState> = {}) {
  const state = signal<TracksState>({
    audio: [
      { id: 0, label: 'Japanese', short: 'JA', detail: 'FLAC 2.0' },
      { id: 1, label: 'English', short: 'EN', detail: 'AAC 5.1' },
    ],
    activeAudioId: 0,
    subtitles: [
      { id: 'en', label: 'English', short: 'EN' },
      { id: 'ja', label: 'Japanese', short: 'JA' },
      { id: 'x', label: 'Commentary' },
    ],
    activeSubtitleId: 'en',
    subtitleDelaySec: 0,
    ...extra,
  });
  const controls: TrackControls = {
    state,
    selectAudio(id) {
      state.value = { ...state.value, activeAudioId: id };
    },
    selectSubtitle(id) {
      state.value = { ...state.value, activeSubtitleId: id };
    },
    adjustSubtitleDelay() {},
  };
  return { controls, state };
}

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

async function mountWith(
  options: FakeOptions,
  width: 480 | 720 | 1100 = 720,
  extra: Partial<TracksState> = {},
  subtitles?: SubtitleControls,
) {
  const session = fakeSession(options);
  const clock = signal(clockAt(2.5));
  const tracks = fakeTracks(extra);
  const feedback: string[] = [];
  const screen = await render(PlayerBarHarness, {
    session,
    clock,
    width,
    tracks: tracks.controls,
    subtitles,
    onFeedback: (label: string) => {
      feedback.push(label);
    },
  });
  const row = screen.container.querySelector<HTMLElement>('[data-bar-row]')!;
  return { session, screen, row, tracks, feedback };
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

describe('PlayerBar audio and subtitle buttons', () => {
  beforeEach(async () => {
    await page.viewport(1200, 600);
  });
  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  it('keeps the Subtitles button with no tracks when a file can be loaded, and hides it otherwise', async () => {
    const session = fakeSession({ tiles: 1 });
    const loads: number[] = [];
    const none = fakeTracks({ subtitles: [], activeSubtitleId: null });
    const screen = await render(PlayerBarHarness, {
      session,
      clock: signal(clockAt(2.5)),
      width: 720,
      tracks: {
        ...none.controls,
        loadSubtitleFile: () => {
          loads.push(1);
        },
      },
    });
    await screen.getByRole('button', { name: 'Subtitles' }).click();
    expect(document.querySelector('[data-no-subtitles]')).not.toBeNull();
    expect(page.getByRole('radio', { name: 'Off' }).query()).toBeNull();
    expect(page.getByRole('button', { name: 'Later subtitles' }).query()).toBeNull();
    await page.getByRole('button', { name: 'Load subtitle file…' }).click();
    expect(loads).toEqual([1]);
    await screen.unmount();
    const bare = await render(PlayerBarHarness, {
      session,
      clock: signal(clockAt(2.5)),
      width: 720,
      tracks: none.controls,
    });
    expect(bare.getByRole('button', { name: 'Subtitles' }).query()).toBeNull();
  });

  it('shows the AudioLines waveform with the active language tag', async () => {
    const { screen, tracks } = await mountWith({ tiles: 1 });
    const button = screen.getByRole('button', { name: 'Audio track' }).element();
    expect(button.querySelector('svg.lucide-audio-lines')).not.toBeNull();
    expect(button.querySelector('svg.lucide-languages')).toBeNull();
    expect(button.querySelector('[data-track-tag]')?.textContent).toBe('JA');
    expect(getComputedStyle(button.querySelector('[data-track-tag]')!).textTransform).toBe('uppercase');
    tracks.controls.selectAudio(1);
    await tick();
    expect(button.querySelector('[data-track-tag]')?.textContent).toBe('EN');
    expect(button.getBoundingClientRect().height).toBe(30);
  });

  it('picks an audio track without claiming it: the host that switches says so', async () => {
    const { screen, tracks, feedback } = await mountWith({ tiles: 1 });
    await screen.getByRole('button', { name: 'Audio track' }).click();
    await page.getByRole('radio', { name: /English/ }).click();
    expect(tracks.state.value.activeAudioId).toBe(1);
    expect(feedback).toEqual([]);
  });

  it('shows the Captions icon with the active subtitle language, and no tag when off or unnamed', async () => {
    const { screen, tracks } = await mountWith({ tiles: 1 });
    const button = screen.getByRole('button', { name: 'Subtitles' }).element();
    expect(button.querySelector('svg.lucide-captions')).not.toBeNull();
    expect(button.querySelector('[data-cc-badge]')).toBeNull();
    expect(button.querySelector('[data-track-tag]')?.textContent).toBe('EN');
    expect(getComputedStyle(button.querySelector('[data-track-tag]')!).textTransform).toBe('uppercase');
    const trigger = button.querySelector<HTMLElement>('[data-cc-trigger]')!;
    const on = getComputedStyle(trigger).color;
    tracks.controls.selectSubtitle('ja');
    await tick();
    expect(button.querySelector('[data-track-tag]')?.textContent).toBe('JA');
    tracks.controls.selectSubtitle('x');
    await tick();
    expect(button.querySelector('[data-track-tag]')).toBeNull();
    tracks.controls.selectSubtitle(null);
    await tick();
    expect(button.querySelector('[data-track-tag]')).toBeNull();
    expect(getComputedStyle(trigger).color).not.toBe(on);
    expect(button.getBoundingClientRect().height).toBe(30);
  });

  it('steps the subtitle size between 50% and 250% and picks the background in the Subtitles menu, under Delay', async () => {
    const subs = fakeSubtitles(60, 'outline');
    await mountWith({ tiles: 1 }, 720, {}, subs.controls);
    await page.getByRole('button', { name: 'Subtitles' }).click();
    const menu = page.getByRole('dialog', { name: 'Subtitles' });
    await expect.element(menu).toBeVisible();
    const smaller = menu.getByRole('button', { name: 'Smaller subtitles' });
    const larger = menu.getByRole('button', { name: 'Larger subtitles' });
    const readout = () => menu.element().querySelector('[data-subtitle-size]')?.textContent;
    const delay = menu.getByRole('button', { name: 'Later subtitles' }).element();
    expect(delay.compareDocumentPosition(smaller.element()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(readout()).toBe('60%');
    await smaller.click();
    expect(readout()).toBe('50%');
    await expect.element(smaller).toBeDisabled();
    await larger.click();
    expect(readout()).toBe('60%');
    await menu.getByRole('radio', { name: 'Box' }).click();
    expect(subs.calls).toEqual([
      ['adjustSize', -1],
      ['adjustSize', 1],
      ['setBackground', 'box'],
    ]);
    subs.state.value = { sizePct: 250, background: 'box' };
    await tick();
    await expect.element(larger).toBeDisabled();
    const box = menu.element().getBoundingClientRect();
    for (const el of menu.element().querySelectorAll('button, output')) {
      expect(el.getBoundingClientRect().right).toBeLessThanOrEqual(box.right + 0.5);
    }
  });

  it('has no subtitle look rows without subtitle controls', async () => {
    await mountWith({ tiles: 1 });
    await page.getByRole('button', { name: 'Subtitles' }).click();
    await expect.element(page.getByRole('dialog', { name: 'Subtitles' })).toBeVisible();
    expect(document.querySelector('[data-subtitle-size]')).toBeNull();
    expect(page.getByRole('group', { name: 'Subtitle background' }).query()).toBeNull();
  });

  it('re-measures when a tag or chip appears, so the row sheds Fullscreen instead of overflowing, and settles', async () => {
    const { session, screen, row, tracks } = await mountWith({ tiles: 1 }, 480, { activeSubtitleId: null });
    const bar = screen.container.querySelector<HTMLElement>('[data-player-bar]')!.getBoundingClientRect();
    const fits = () => [...row.children].every((c) => c.getBoundingClientRect().right <= bar.right + 0.5);
    await nextFrame();
    await nextFrame();
    expect(fits()).toBe(true);
    expect(row.querySelector('[data-opt="full"]')).not.toBeNull();
    (window as any).__m = [];
    tracks.controls.selectSubtitle('en');
    session.apply({ type: 'setPictureView', view: { mode: 'fit', zoom: 2.5, cx: 0.5, cy: 0.5 } });
    await tick();
    await nextFrame();
    await nextFrame();
    expect((window as any).__m).toEqual([]);
    expect(row.querySelector('[data-opt="full"]')).toBeNull();
    expect(fits()).toBe(true);
    const shape = () =>
      [...row.children]
        .map((c) => (c as HTMLElement).dataset['opt'] ?? c.getAttribute('aria-label') ?? c.tagName)
        .join(',');
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      await nextFrame();
      seen.add(shape());
    }
    expect(seen.size).toBe(1);
  });
});

describe('PlayerBar re-measure on removal', () => {
  beforeEach(async () => {
    await page.viewport(1200, 600);
  });
  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  it('restores a shed control when a chip or tag disappears from a saturated row', async () => {
    const { session, screen, row, tracks } = await mountWith({ tiles: 1 }, 480, { activeSubtitleId: null });
    await nextFrame();
    await nextFrame();
    expect(row.querySelector('[data-opt="full"]')).not.toBeNull();
    tracks.controls.selectSubtitle('en');
    session.apply({ type: 'setPictureView', view: { mode: 'fit', zoom: 2.5, cx: 0.5, cy: 0.5 } });
    await tick();
    await nextFrame();
    await nextFrame();
    expect(row.querySelector('[data-opt="full"]')).toBeNull();
    tracks.controls.selectSubtitle(null);
    session.apply({ type: 'setPictureView', view: { mode: 'fit', zoom: 1, cx: 0.5, cy: 0.5 } });
    await tick();
    for (let i = 0; i < 4; i++) await nextFrame();
    expect(row.querySelector('[data-opt="full"]')).not.toBeNull();
    screen.unmount();
  });
});

describe('PlayerBar picture chip', () => {
  beforeEach(async () => {
    await page.viewport(1200, 600);
  });
  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  const chip = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('[data-picture-chip]');

  it('stays away in Fit at 100%', async () => {
    const { row } = await mountWith({ tiles: 1 });
    expect(chip(row)).toBeNull();
  });

  it('names a non-Fit picture mode and returns to Fit on click with feedback', async () => {
    const { session, row, feedback } = await mountWith({ tiles: 1, picture: 'fill' });
    expect(chip(row)?.textContent?.trim()).toBe('Fill');
    expect(chip(row)!.getBoundingClientRect().height).toBe(30);
    chip(row)!.click();
    expect(session.commands).toEqual([{ type: 'setPicture', mode: 'fit' }]);
    expect(feedback).toEqual(['Picture: Fit']);
    await tick();
    expect(chip(row)).toBeNull();
  });

  it('shows the zoom level, resets the zoom first and then the mode', async () => {
    const { session, row, feedback } = await mountWith({ tiles: 1, picture: 'stretch' });
    session.apply({ type: 'setPictureView', view: { mode: 'stretch', zoom: 2.5, cx: 0.5, cy: 0.5 } });
    await tick();
    expect(chip(row)?.textContent?.trim()).toBe('250%');
    expect(chip(row)!.getAttribute('aria-label')).toBe('Zoom 250% (click to reset zoom)');
    chip(row)!.click();
    await tick();
    expect(session.layout.peek().picture).toMatchObject({ mode: 'stretch', zoom: 1, zoomed: false });
    expect(chip(row)?.textContent?.trim()).toBe('Stretch');
    chip(row)!.click();
    await tick();
    expect(session.commands).toEqual([{ type: 'resetPicture' }, { type: 'setPicture', mode: 'fit' }]);
    expect(feedback).toEqual(['Zoom reset · Stretch', 'Picture: Fit']);
    expect(chip(row)).toBeNull();
  });

  it('calls Actual 100% and a zoomed Fit by its percentage', async () => {
    const { session, row } = await mountWith({ tiles: 1, picture: 'actual' });
    expect(chip(row)?.textContent?.trim()).toBe('100%');
    session.apply({ type: 'setPictureView', view: { mode: 'fit', zoom: 5, cx: 0.5, cy: 0.5 } });
    await tick();
    expect(chip(row)?.textContent?.trim()).toBe('500%');
  });
});

describe('PlayerBar feedback names the state the click produced', () => {
  beforeEach(async () => {
    await page.viewport(1200, 600);
  });
  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  const applyStateInsideExecute = (session: ReturnType<typeof fakeSession>, clock: Signal<PlaybackClockSnapshot>) => {
    const run = session.execute.bind(session);
    session.execute = (command) => {
      run(command);
      if (command.type === 'togglePlay') clock.value = { ...clock.value, playing: !clock.value.playing };
      if (command.type === 'toggleFullscreen')
        session.handleHostEvent({ type: 'fullscreen', active: !session.chrome.peek().fullscreen });
    };
  };

  async function mountFeedback(options: FakeOptions, width: 320 | 1100, playing = false) {
    const session = fakeSession(options);
    const clock = signal(clockAt(2.5, { playing }));
    applyStateInsideExecute(session, clock);
    const feedback: string[] = [];
    await render(PlayerBarHarness, {
      session,
      clock,
      width,
      onFeedback: (label: string) => {
        feedback.push(label);
      },
    });
    return { session, feedback };
  }

  it.each([1100, 320] as const)('says Muted after Mute and Unmuted after Unmute (%ipx)', async (width) => {
    const { feedback } = await mountFeedback({ tiles: 1 }, width);
    if (width === 320) await page.getByRole('button', { name: 'Volume' }).click();
    await page.getByRole('button', { name: 'Mute' }).click();
    await page.getByRole('button', { name: 'Unmute' }).click();
    expect(feedback).toEqual(['Muted', 'Unmuted']);
  });

  it('says Playing after Play and Paused after Pause', async () => {
    const { feedback } = await mountFeedback({ tiles: 1 }, 1100);
    await page.getByRole('button', { name: 'Play' }).click();
    await page.getByRole('button', { name: 'Pause' }).click();
    expect(feedback).toEqual(['Playing', 'Paused']);
  });

  it('says Fullscreen on entering and Exited fullscreen on leaving', async () => {
    const { feedback } = await mountFeedback({ tiles: 1 }, 1100);
    await page.getByRole('button', { name: 'Fullscreen' }).click();
    await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    expect(feedback).toEqual(['Fullscreen', 'Exited fullscreen']);
  });

  it('says Sound on, not Muted, when the click only enables blocked audio', async () => {
    const { feedback } = await mountFeedback({ tiles: 1, audioBlocked: true }, 1100);
    await page.getByRole('button', { name: 'Enable sound' }).click();
    expect(feedback).toEqual(['Sound on']);
  });

  it.each([1100, 320] as const)('draws the low-volume speaker in the Mute button at %ipx', async (width) => {
    const { session } = await mountFeedback({ tiles: 1 }, width);
    session.apply({ type: 'setVolume', volume: 0.3 });
    if (width === 320) await page.getByRole('button', { name: 'Volume' }).click();
    const mute = page.getByRole('button', { name: 'Mute' }).element();
    await expect.poll(() => mute.querySelector('svg')?.classList.contains('lucide-volume-1')).toBe(true);
  });
});
