import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { DesktopInputAdapter } from '../../media/ui/DesktopInputAdapter';
import { formatClock, formatTimecode } from '../src/lib/clock';
import { clockAt, fakeSession, type FakeOptions } from './fixtures/fakeSession';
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

async function mount(options: FakeOptions, width: 480 | 720 | 1100 = 480, theme?: string) {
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
    const { row } = await mount(options);
    const buttons = [...row.querySelectorAll('button:not([data-step-badge])')];
    const shared = ['Previous frame', 'Play', 'Next frame', 'Volume', 'Time display (click to cycle format)', 'Settings', 'Fullscreen'];
    const modes = options.tiles === 2 ? ['Compare options', 'Edit sync offsets'] : ['Compare'];
    expect(buttons.map((b) => b.getAttribute('aria-label')).sort()).toEqual([...shared, ...modes].sort());
    for (const button of buttons) expect(button.getBoundingClientRect().height).toBe(30);
  });

  it.each(STATES.flatMap(([name, options]) => ([480, 720, 1100] as const).map((width) => [name, width, options] as const)))(
    '%s never overflows at %ipx', async (_, width, options) => {
      const { screen, row } = await mount(options, width);
      const bar = screen.container.querySelector<HTMLElement>('[data-player-bar]')!;
      const player = bounds(screen.getByTestId('player').element());
      expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
      expect(bar.scrollWidth).toBeLessThanOrEqual(bar.clientWidth);
      for (const button of row.querySelectorAll('button')) expect(inside(bounds(button), player)).toBe(true);
    },
  );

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
      dispatch: (command) => { dispatched.push(command.action); return true; },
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

  it('marks the single-clip Compare button pressed while Adding', async () => {
    const { screen } = await mount({ tiles: 1, capture: true });
    const compare = screen.getByRole('button', { name: 'Compare', exact: true });
    await expect.element(compare).toHaveAttribute('aria-pressed', 'true');
    expect(compare.element().querySelector('[data-dot]')).not.toBeNull();
  });

  it('has no Compare control when the platform plays one video', async () => {
    const { screen } = await mount({ tiles: 1, maxVideos: 1 });
    expect(screen.container.querySelector('[aria-label^="Compare"]')).toBeNull();
    expect(screen.container.querySelector('[aria-label="Add videos"]')).toBeNull();
  });

  it('shows Speed at 1× when there is room and sheds it first when narrow', async () => {
    const wide = await mount({ tiles: 1 }, 720);
    await expect.element(wide.screen.getByRole('button', { name: 'Playback speed' })).toHaveTextContent('1×');
    expect(wide.screen.container.querySelector('[aria-label="Reset speed to 1×"]')).toBeNull();
    await wide.screen.unmount();

    const narrow = await mount({ tiles: 1 }, 480);
    expect(narrow.screen.container.querySelector('[aria-label="Playback speed"]')).toBeNull();
    narrow.session.apply({ type: 'setRate', rate: 1.5 });
    await tick();
    await expect.element(narrow.screen.getByRole('button', { name: 'Playback speed' })).toHaveTextContent('1.5×');
  });

  it('sheds Speed in Compare below 620px but keeps it at 1100px', async () => {
    const tight = await mount({ tiles: 2 }, 720);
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
      { type: 'setRate', rate: 1.5 }, { type: 'setRate', rate: 1.55 }, { type: 'setRate', rate: 1.5 },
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

  it('toggles sync-offset editing from the bar in Compare and prefixes the time with the clock letter', async () => {
    const { session, screen } = await mount({ tiles: 2 }, 720);
    const offsets = screen.getByRole('button', { name: 'Edit sync offsets' });
    const before = session.layout.value.syncMode;
    expect(offsets.element().getAttribute('aria-pressed') === 'true').toBe(before);
    await offsets.click();
    expect(session.commands).toEqual([{ type: 'toggleSyncMode' }]);
    expect(session.layout.value.syncMode).toBe(!before);
    await expect.poll(() => offsets.element().getAttribute('aria-pressed') === 'true').toBe(!before);
    const timecode = screen.container.querySelector('[data-timecode]')!;
    expect(timecode.textContent?.replace(/\s+/g, ' ').trim()).toBe('A 0:02.50 / 0:10.00');
  });

  it('has no sync-offset toggle or clock letter with one clip', async () => {
    const { screen } = await mount({ tiles: 1 }, 720);
    expect(screen.container.querySelector('[aria-label="Edit sync offsets"]')).toBeNull();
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
    expect(session.commands).toEqual([{ type: 'step', frames: 5 }, { type: 'skip', seconds: -1 }]);
  });

  it('sets the volume and mutes from the volume popover', async () => {
    const { session, screen } = await mount({ tiles: 1 });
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
    const { session, screen } = await mount({ tiles: 1, audioBlocked: true });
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

  it('offers a single Compare button with one clip', async () => {
    const { screen } = await mount({ tiles: 1 });
    await expect.element(screen.getByRole('button', { name: 'Compare', exact: true })).toBeVisible();
    expect(screen.container.querySelector('[aria-label="Compare options"]')).toBeNull();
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

  it('shows the drag position while scrubbing, seeks, and snaps back to the clock on release', async () => {
    const { session, screen } = await mount({ tiles: 1 });
    const seek = screen.getByRole('slider', { name: 'Seek' }).element() as HTMLElement;
    const box = seek.getBoundingClientRect();
    const at = (fraction: number) => ({
      clientX: box.left + box.width * fraction, clientY: box.top + box.height / 2,
      button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true,
    });

    seek.dispatchEvent(new PointerEvent('pointerdown', at(0.25)));
    await tick();
    expect(seek.getAttribute('aria-valuenow')).toBe('60');
    seek.dispatchEvent(new PointerEvent('pointermove', at(0.5)));
    await tick();
    expect(seek.getAttribute('aria-valuenow')).toBe('120');
    expect(seek.hasAttribute('data-scrubbing')).toBe(true);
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
  const onDocumentKey = (event: KeyboardEvent): void => { reachedDocument.push(event.key); };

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
      { type: 'step', frames: 1 }, { type: 'step', frames: -1 }, { type: 'step', frames: 1 }, { type: 'step', frames: -1 },
      { type: 'skip', seconds: 10 }, { type: 'skip', seconds: -10 },
      { type: 'seekFrame', frame: 0 }, { type: 'seekFrame', frame: 239 },
    ]);
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectMuteStillWorks();
  });

  it('PlayerBar clock and SeekBar share effective duration when duration is Infinity', async () => {
    const { clock, screen } = await mount({ tiles: 1 });
    clock.value = { time: 2.5, frame: 60, duration: Number.POSITIVE_INFINITY, frames: 240, fps: 24, playing: false, bufferedEnd: 0 };
    await tick();
    expect(screen.container.querySelector('[data-timecode]')?.textContent?.trim()).toBe('0:02.50 / 0:10.00');
    await expect.element(screen.getByRole('slider', { name: 'Seek' })).toHaveAttribute('aria-valuetext', '0:02.50 of 0:10.00');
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
      { type: 'skip', seconds: 1 }, { type: 'skip', seconds: -1 },
      { type: 'skip', seconds: 1 }, { type: 'skip', seconds: -1 },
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
      { type: 'setLayout', layout: 'grid' }, { type: 'toggleSyncMode' }, { type: 'swapSides' },
    ]);
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectMuteStillWorks();
  });
});
