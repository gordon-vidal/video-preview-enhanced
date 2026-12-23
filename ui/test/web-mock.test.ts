import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { WebPage } from '../src/workbench/web/WebDemoSession';
import WebMockHarness from './fixtures/WebMockHarness.svelte';

const FINGER = 44;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    await tick();
    await new Promise((done) => requestAnimationFrame(done));
  }
};

/** Lets the picture play on, a painted frame for every 100 ms of timers. */
async function playFor(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 100) {
    await new Promise((done) => requestAnimationFrame(done));
    vi.advanceTimersByTime(100);
    await tick();
  }
}

async function mounted(at: WebPage, width: number, height: number, touch = true) {
  const lines: string[] = [];
  const screen = await render(WebMockHarness, { page: at, width, height, touch, log: (line) => lines.push(line) });
  await settle();
  const root = screen.container.querySelector<HTMLElement>('[data-web-page]')!;
  const $ = <T extends Element = HTMLElement>(selector: string): T => root.querySelector<T>(selector)!;
  const press = async (name: string | RegExp): Promise<void> => {
    await screen.getByRole('button', { name, exact: typeof name === 'string' }).click();
    await settle();
  };
  return { screen, root, lines, $, press };
}

type Mock = Awaited<ReturnType<typeof mounted>>;

function pointer(el: Element, type: string, x: number, y: number, init: PointerEventInit = {}): void {
  const buttons = type === 'pointerup' || type === 'pointercancel' ? 0 : 1;
  el.dispatchEvent(
    new PointerEvent(type, {
      pointerId: 1,
      button: 0,
      buttons,
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
      ...init,
    }),
  );
}

const middle = (el: Element): { x: number; y: number } => {
  const box = el.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
};

const frameOf = ({ $ }: Mock): number => Number($('[data-ruler-track]').getAttribute('aria-valuenow'));
const zoomOf = ({ $ }: Mock): string => $('[data-canvas-slot]').style.transform;

/** Buttons on screen that a finger would miss or that run off the side. */
function badTargets({ root }: Mock): string[] {
  const edge = root.getBoundingClientRect();
  return [...root.querySelectorAll('button:not([role="switch"])')].flatMap((el) => {
    const box = el.getBoundingClientRect();
    if (!box.width || !el.checkVisibility({ opacityProperty: true })) return [];
    const small = box.width < FINGER || box.height < FINGER;
    const outside = box.left < edge.left - 0.5 || box.right > edge.right + 0.5;
    return small || outside ? [`${el.getAttribute('aria-label') ?? el.textContent} ${box.width}×${box.height}`] : [];
  });
}

/** Controls whose middle another control covers. */
function covered({ root }: Mock): string[] {
  return [...root.querySelectorAll('[data-web-controls] button')].flatMap((el) => {
    const { x, y } = middle(el);
    const hit = document.elementFromPoint(x, y);
    return !el.checkVisibility() || !hit || el.contains(hit)
      ? []
      : [el.getAttribute('aria-label') ?? el.textContent ?? ''];
  });
}

beforeEach(() => page.viewport(1300, 960));
afterEach(() => vi.useRealTimers());

describe('web mobile mock-up', () => {
  it.each([
    ['player', 360, 780],
    ['player', 430, 932],
    ['player', 812, 375],
    ['compare', 360, 780],
    ['compare', 812, 375],
  ] as const)('%s at %i×%i: every button is finger-sized, inside the screen and uncovered', async (at, w, h) => {
    const mock = await mounted(at, w, h);
    expect(badTargets(mock)).toEqual([]);
    expect(covered(mock)).toEqual([]);
    const scroller = mock.$('.web-scroll');
    expect(scroller.scrollWidth).toBe(scroller.clientWidth);
    mock.screen.unmount();
  });

  it('answers a finger around the thin seek track and wipe line', async () => {
    const mock = await mounted('compare', 375, 812);
    for (const [selector, dx, dy] of [
      ['[aria-label="Seek"]', 0, 21],
      ['[data-split-divider]', 21, 60],
    ] as const) {
      const el = mock.$(selector);
      const { x, y } = middle(el);
      expect(el.contains(document.elementFromPoint(x + dx, y + dy))).toBe(true);
      expect(el.contains(document.elementFromPoint(x - dx, y - dy))).toBe(true);
    }
    mock.screen.unmount();
  });

  it('changes the step size by tap, and the step buttons follow it', async () => {
    const mock = await mounted('player', 375, 812);
    const before = frameOf(mock);
    await mock.press(/^Step size: 1 frame/);
    await mock.press('Forward 5 frames');
    expect(frameOf(mock)).toBe(before + 5);
    mock.screen.unmount();
  });

  it('gives the ruler its place back when matching frames ends', async () => {
    const mock = await mounted('compare', 375, 812);
    const ruler = mock.screen.getByRole('button', { name: 'Detail ruler' });
    await mock.press(/^Match frames/);
    await expect.element(ruler).toBeDisabled();
    expect(mock.$('[data-ruler-track]')).toBeNull();
    await mock.press('Cancel');
    await expect.element(ruler).toBeEnabled();
    expect(mock.$('[data-ruler-track]')).not.toBeNull();
    mock.screen.unmount();
  });

  it('offers in the sheet what the bar has no room for', async () => {
    const mock = await mounted('player', 260, 780);
    const inBar = (): string[] =>
      [...mock.root.querySelectorAll<HTMLElement>('[data-touch-bar] [data-control]')].map((e) => e.dataset['control']!);
    await expect.poll(inBar).not.toContain('ruler');
    expect(inBar()).toEqual(expect.arrayContaining(['time', 'transport', 'volume', 'menu']));
    await mock.press('Settings and tools');
    const more = mock.screen.getByRole('group', { name: 'More controls' });
    await expect.element(more.getByRole('button', { name: 'Detail ruler' })).toBeVisible();
    mock.screen.unmount();
  });

  it('opens the panels in a sheet under the picture, and Escape closes it', async () => {
    const mock = await mounted('player', 375, 812);
    await mock.press('Settings and tools');
    const stage = mock.$('.web-stage').getBoundingClientRect();
    expect(mock.$('[data-sheet]').getBoundingClientRect().top).toBeGreaterThanOrEqual(stage.bottom - 1);
    expect(stage.width).toBe(375);
    await mock.screen.getByRole('radio', { name: 'Tools' }).click();
    await expect.element(mock.screen.getByRole('dialog', { name: 'Tools' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => mock.$('[data-sheet]')).toBeNull();
    mock.screen.unmount();
  });

  it('springs back from a short drag, closes on a long one', async () => {
    const mock = await mounted('player', 375, 812);
    await mock.press('Settings and tools');
    const grip = mock.$('.web-sheet-grip');
    const { x, y } = middle(grip);
    pointer(grip, 'pointerdown', x, y);
    pointer(grip, 'pointermove', x, y + 40);
    await settle();
    expect(mock.$('[data-sheet]').style.transform).toBe('translateY(40px)');
    pointer(grip, 'pointerup', x, y + 40);
    grip.click();
    await settle();
    expect(mock.$('[data-sheet]').style.transform).toBe('');
    pointer(grip, 'pointerdown', x, y);
    pointer(grip, 'pointermove', x, y + 300);
    pointer(grip, 'pointerup', x, y + 300);
    await settle();
    expect(mock.$('[data-sheet]')).toBeNull();
    mock.screen.unmount();
  });

  it('drags the ruler sideways and leaves up and down to the page', async () => {
    const mock = await mounted('player', 375, 812);
    const track = mock.$('[data-ruler-track]');
    expect(getComputedStyle(track).touchAction).toBe('pan-y');
    const { x, y } = middle(track);
    const start = frameOf(mock);
    pointer(track, 'pointerdown', x, y);
    pointer(track, 'pointermove', x + 1, y + 40);
    pointer(track, 'pointercancel', x + 1, y + 40);
    await settle();
    expect(frameOf(mock)).toBe(start);
    pointer(track, 'pointerdown', x, y);
    pointer(track, 'pointermove', x - 50, y);
    pointer(track, 'pointerup', x - 50, y);
    await settle();
    expect(frameOf(mock)).toBe(start + 5);
    mock.screen.unmount();
  });

  it('hides the controls over a playing picture, and the tap that brings them back does not pause', async () => {
    const mock = await mounted('player', 812, 375);
    const seek = mock.$('[aria-label="Seek"]');
    const start = Number(seek.getAttribute('aria-valuenow'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mock.$<HTMLButtonElement>('[data-testid="play"]').click();
    await playFor(3000);
    expect(Number(seek.getAttribute('aria-valuenow'))).toBeGreaterThan(start);
    expect(mock.$('[data-web-controls]').dataset['hidden']).toBe('');
    mock.$('[data-stage]').click();
    await tick();
    expect(mock.$('[data-web-controls]').dataset['hidden']).toBeUndefined();
    expect(mock.$('[data-testid="play"]').getAttribute('aria-label')).toBe('Pause');
    mock.screen.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('web compare mock-up', () => {
  it('starts a narrow screen in Split Wipe and a wide one side by side', async () => {
    const narrow = await mounted('compare', 375, 812);
    expect(narrow.$('[data-stage]').dataset['stage']).toBe('split');
    expect(narrow.screen.getByRole('radio', { name: 'Side by side' }).query()).toBeNull();
    narrow.screen.unmount();
    const wide = await mounted('compare', 1280, 800, false);
    expect(wide.$('[data-stage]').dataset['stage']).toBe('grid');
    await wide.screen.getByRole('radio', { name: 'Split wipe' }).click();
    await expect.poll(() => wide.$('[data-stage]').dataset['stage']).toBe('split');
    wide.screen.unmount();
  });

  it('keeps or takes back a match, and resets the offset', async () => {
    const mock = await mounted('compare', 375, 812);
    const offset = (): string => mock.$('[data-offset-readout]').textContent ?? '';
    await mock.press(/^Match frames/);
    await mock.press('B 10 frames later');
    await mock.press('B 1 frame later');
    expect(offset()).toBe('+11f');
    await mock.press('Cancel');
    expect(offset()).toBe('0f');
    await mock.press(/^Match frames/);
    await mock.press('B 10 frames later');
    await mock.press('Keep this match');
    expect(offset()).toBe('+10f');
    expect(mock.$('[data-tile="clip-1"] [data-tile-frame]').textContent).toBe('154');
    await mock.press(/^Match frames/);
    await mock.press('Reset offset of B');
    expect(offset()).toBe('0f');
    mock.screen.unmount();
  });

  it('hides the controls again after a match was left for one clip', async () => {
    const mock = await mounted('compare', 812, 375);
    await mock.press(/^Match frames/);
    await mock.press('Back to one clip');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mock.$<HTMLButtonElement>('[data-testid="play"]').click();
    await playFor(3000);
    expect(mock.$('[data-web-controls]').dataset['hidden']).toBe('');
    mock.screen.unmount();
  });

  it('replaces one file, returns to one clip and starts again from none', async () => {
    const mock = await mounted('compare', 375, 812);
    const names = (): string[] => [...mock.root.querySelectorAll('.web-slot-name')].map((e) => e.textContent ?? '');
    await userEvent.upload(mock.screen.getByLabelText('File for clip B'), new File(['x'], 'take2.mov'));
    await expect.poll(names).toEqual(['harbour-dawn.mp4', 'take2.mov']);
    await mock.press('Remove clip A');
    expect(names()).toEqual(['take2.mov']);
    expect(mock.$('[data-stage]').dataset['stage']).toBe('single');
    await mock.press('Remove clip A');
    expect(mock.$('[data-stage]')).toBeNull();
    await expect.element(mock.screen.getByRole('button', { name: 'Choose clip B…' })).toBeDisabled();
    await userEvent.upload(mock.screen.getByLabelText('File for clip A'), new File(['x'], 'one.mp4'));
    await expect.poll(names).toEqual(['one.mp4']);
    mock.screen.unmount();
  });

  it('takes the sound from either clip without moving the timeline to it', async () => {
    const mock = await mounted('compare', 375, 812);
    await mock.screen.getByRole('group', { name: 'Sound from' }).getByRole('radio', { name: 'B' }).click();
    expect(mock.lines).toContain('{"type":"setSound","clipId":"clip-1"}');
    expect(mock.$('[data-tile-primary]').closest('[data-tile]')?.getAttribute('data-tile')).toBe('clip-0');
    mock.screen.unmount();
  });

  it('zooms both clips with two fingers, and the finger that stays moves nothing', async () => {
    const mock = await mounted('compare', 375, 812);
    const stage = mock.$('[data-stage]');
    const { x, y } = middle(stage);
    const finger = (pointerId: number): PointerEventInit => ({ pointerId, pointerType: 'touch' });
    pointer(stage, 'pointerdown', x - 60, y + 50, finger(11));
    pointer(stage, 'pointerdown', x - 20, y + 50, finger(12));
    pointer(stage, 'pointermove', x + 20, y + 50, finger(12));
    await settle();
    const zoomed = zoomOf(mock);
    expect(zoomed).toContain('scale(2)');
    expect([...mock.root.querySelectorAll<HTMLElement>('[data-canvas-slot]')].map((e) => e.style.transform)).toEqual([
      zoomed,
      zoomed,
    ]);
    pointer(stage, 'pointerup', x + 20, y + 50, finger(12));
    pointer(stage, 'pointermove', x - 120, y - 40, finger(11));
    await settle();
    expect(zoomOf(mock)).toBe(zoomed);
    pointer(stage, 'pointerup', x - 120, y - 40, finger(11));
    await mock.press('Zoom 200% (tap to reset)');
    expect(zoomOf(mock)).toBe('');
    mock.screen.unmount();
  });
});

describe('web mock-up teardown', () => {
  it.each([
    ['wipe line', '[data-split-divider]', false],
    ['ruler', '[data-ruler-track]', false],
    ['seek bar', '[aria-label="Seek"]', false],
    ['sheet grip', '.web-sheet-grip', true],
  ] as const)(
    'unmounted mid-drag on the %s, it hears nothing more and holds no pointer',
    async (_, selector, sheet) => {
      const mock = await mounted('compare', 375, 812);
      if (sheet) await mock.press('Settings and tools');
      const el = mock.$(selector);
      const { x, y } = middle(el);
      pointer(el, 'pointerdown', x, y);
      pointer(el, 'pointermove', x + 30, y + 30);
      await settle();
      const heard = mock.lines.length;
      mock.screen.unmount();
      await settle();
      pointer(el, 'pointermove', x + 60, y + 200);
      pointer(el, 'pointerup', x + 60, y + 200);
      pointer(el, 'pointerdown', x, y);
      pointer(el, 'pointermove', x + 60, y + 200);
      pointer(el, 'pointerup', x + 60, y + 200);
      await userEvent.keyboard('{Escape}{ArrowRight}');
      await settle();
      expect(mock.lines.length).toBe(heard);
      expect(el.hasPointerCapture(1)).toBe(false);
      expect(document.querySelector('[data-sheet], [data-web-page]')).toBeNull();
    },
  );

  it('forgets both fingers when unmounted mid-pinch', async () => {
    const listen = vi.spyOn(window, 'addEventListener');
    const mock = await mounted('compare', 375, 812);
    const stage = mock.$('[data-stage]');
    const { x, y } = middle(stage);
    pointer(stage, 'pointerdown', x - 40, y, { pointerId: 11, pointerType: 'touch' });
    pointer(stage, 'pointerdown', x + 40, y, { pointerId: 12, pointerType: 'touch' });
    const heard = mock.lines.length;
    mock.screen.unmount();
    pointer(stage, 'pointermove', x + 90, y, { pointerId: 12, pointerType: 'touch' });
    pointer(document.body, 'pointerup', x + 90, y, { pointerId: 12, pointerType: 'touch' });
    await settle();
    const lifts = listen.mock.calls.filter(([type]) => type === 'pointerup' || type === 'pointercancel');
    listen.mockRestore();
    expect(lifts.length).toBeGreaterThan(0);
    expect(lifts.filter(([, , options]) => !(options as AddEventListenerOptions).signal?.aborted)).toEqual([]);
    expect(mock.lines.length).toBe(heard);
  });
});
