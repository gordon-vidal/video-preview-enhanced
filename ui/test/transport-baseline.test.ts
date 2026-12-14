import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { DesktopInputAdapter } from '../../media/ui';
import { ownsPlayerKey } from '../src/lib/inputRouter';
import { SHORTCUT_LABELS } from '../src/lib/shortcuts';
import { clockAt, fakeSession } from './fixtures/fakeSession';
import PlayerBarHarness from './fixtures/PlayerBarHarness.svelte';

/** The keystroke a shortcut label names, e.g. `Shift+N`. */
function stroke(label: string): KeyboardEventInit {
  const parts = label.split('+');
  const key = parts.at(-1)!;
  return { key: key === 'Space' ? ' ' : key, shiftKey: parts.includes('Shift') };
}

describe('extension transport keys', () => {
  let adapter: DesktopInputAdapter;
  let dispatched: unknown[];

  beforeEach(() => {
    dispatched = [];
    adapter = new DesktopInputAdapter();
    adapter.bindKeyboard(document, {
      ownsKey: () => false,
      handleToolKey: () => false,
      dispatch: (command) => {
        dispatched.push(command);
        return true;
      },
      onUnhandledEscape: () => {},
    });
  });

  afterEach(() => adapter.dispose());

  function press(init: KeyboardEventInit): unknown {
    dispatched = [];
    document.body.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }));
    return dispatched[0] ?? null;
  }

  it.each([
    [{ key: ' ' }, { action: 'playPause' }],
    [{ key: 'k' }, { action: 'playPause' }],
    [{ key: 'K' }, { action: 'playPause' }],
    [{ key: 'j' }, { action: 'skip', arg: -10 }],
    [{ key: 'l' }, { action: 'skip', arg: 10 }],
    [{ key: 'ArrowLeft' }, { action: 'jump', arg: { dir: -1, shift: false } }],
    [
      { key: 'ArrowRight', shiftKey: true },
      { action: 'jump', arg: { dir: 1, shift: true } },
    ],
    [
      { key: 'ArrowLeft', ctrlKey: true },
      { action: 'ctrlJump', arg: -1 },
    ],
    [
      { key: 'ArrowRight', metaKey: true },
      { action: 'ctrlJump', arg: 1 },
    ],
    [{ key: ',' }, { action: 'prevFrame' }],
    [{ key: '.' }, { action: 'nextFrame' }],
    [{ key: 'Home' }, { action: 'home' }],
    [{ key: 'End' }, { action: 'end' }],
    [{ key: 'N', shiftKey: true }, { action: 'nextVideo' }],
    [{ key: 'P', shiftKey: true }, { action: 'prevVideo' }],
    [{ key: 'n' }, null],
    [{ key: 'p' }, null],
    [{ key: 'k', ctrlKey: true }, null],
    [{ key: 'ArrowLeft', altKey: true }, null],
    [{ key: ' ', metaKey: true }, null],
  ] as const)('%o runs %o', (init, expected) => {
    expect(press(init)).toEqual(expected);
  });

  it('names in feedback and tooltips the keys that really run the action', () => {
    expect(press(stroke(SHORTCUT_LABELS.playPause))).toEqual({ action: 'playPause' });
    expect(press(stroke(SHORTCUT_LABELS.stepBack))).toEqual({ action: 'prevFrame' });
    expect(press(stroke(SHORTCUT_LABELS.stepForward))).toEqual({ action: 'nextFrame' });
    expect(press(stroke(SHORTCUT_LABELS.previousVideo))).toEqual({ action: 'prevVideo' });
    expect(press(stroke(SHORTCUT_LABELS.nextVideo))).toEqual({ action: 'nextVideo' });
  });
});

describe('PlayerBar transport baseline', () => {
  let adapter: DesktopInputAdapter;
  let dispatched: unknown[];

  beforeEach(async () => {
    await page.viewport(1200, 600);
    dispatched = [];
    adapter = new DesktopInputAdapter();
    adapter.bindKeyboard(document, {
      ownsKey: (event) => ownsPlayerKey(event),
      handleToolKey: () => false,
      dispatch: (command) => {
        dispatched.push(command);
        return true;
      },
      onUnhandledEscape: () => {},
    });
  });

  afterEach(async () => {
    adapter.dispose();
    await page.viewport(1024, 768);
  });

  async function mount(options: { neighbours?: boolean; playing?: boolean } = {}) {
    const session = fakeSession({ tiles: 1 });
    const clock = signal(clockAt(2.5, { playing: options.playing ?? false }));
    const feedback: [string, string | undefined][] = [];
    const neighbours: number[] = [];
    const screen = await render(PlayerBarHarness, {
      session,
      clock,
      width: 1100,
      onFeedback: (label: string, shortcut?: string) => {
        feedback.push([label, shortcut]);
      },
      ...(options.neighbours ? { onNeighbour: (d: 1 | -1) => void neighbours.push(d) } : {}),
    });
    return { session, clock, screen, feedback, neighbours };
  }

  it('a focused transport button takes Space itself; the other hotkeys still reach the page', async () => {
    const { session, screen } = await mount();
    const play = screen.getByRole('button', { name: 'Play' });
    (play.element() as HTMLElement).focus();
    await userEvent.keyboard(' ');
    expect(session.commands).toEqual([{ type: 'togglePlay' }]);
    expect(dispatched).toEqual([]);
    await userEvent.keyboard('.');
    expect(dispatched).toEqual([{ action: 'nextFrame' }]);
    await expect.element(play).toHaveFocus();
  });

  it('a clicked step button keeps the focus, so Space steps again instead of playing', async () => {
    const { session, screen } = await mount();
    const next = screen.getByRole('button', { name: 'Next frame' });
    await next.click();
    await expect.element(next).toHaveFocus();
    await userEvent.keyboard(' ');
    expect(session.commands).toEqual([
      { type: 'step', frames: 1 },
      { type: 'step', frames: 1 },
    ]);
    expect(dispatched).toEqual([]);
  });

  it('names each click with the key that does the same', async () => {
    const { screen, feedback } = await mount();
    await screen.getByRole('button', { name: 'Previous frame' }).click();
    await screen.getByRole('button', { name: 'Next frame' }).click();
    await screen.getByRole('button', { name: 'Play' }).click();
    screen.container.querySelector<HTMLButtonElement>('[data-step-badge]')!.click();
    await tick();
    await screen.getByRole('button', { name: 'Forward 5 frames' }).click();
    expect(feedback).toEqual([
      ['Back 1 frame', ','],
      ['Forward 1 frame', '.'],
      ['Playing', 'Space'],
      ['Step 5 frames', undefined],
      ['Forward 5 frames', '.'],
    ]);
  });

  it('says Paused when the clock is playing at the click', async () => {
    const { screen, feedback } = await mount({ playing: true });
    await screen.getByRole('button', { name: 'Pause' }).click();
    expect(feedback).toEqual([['Paused', 'Space']]);
  });

  it('right-click on a step button goes to the folder neighbour without stepping or reaching the page', async () => {
    const { session, screen, feedback, neighbours } = await mount({ neighbours: true });
    const heard: string[] = [];
    const onMenu = (): void => void heard.push('contextmenu');
    document.addEventListener('contextmenu', onMenu);
    try {
      for (const name of ['Previous frame', 'Next frame']) {
        const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        screen.getByRole('button', { name }).element().dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      }
    } finally {
      document.removeEventListener('contextmenu', onMenu);
    }
    expect(neighbours).toEqual([-1, 1]);
    expect(heard).toEqual([]);
    expect(session.commands).toEqual([]);
    expect(feedback).toEqual([
      ['Previous video in folder', 'Shift+P'],
      ['Next video in folder', 'Shift+N'],
    ]);
  });

  it('without a folder neighbour the right-click only says so', async () => {
    const { session, screen, feedback } = await mount();
    for (const name of ['Previous frame', 'Next frame'])
      screen
        .getByRole('button', { name })
        .element()
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(session.commands).toEqual([]);
    expect(feedback).toEqual([
      ['No previous video in this folder', undefined],
      ['No next video in this folder', undefined],
    ]);
  });
});
