import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { PlaybackClockSnapshot } from '../src/lib/clock';
import type { StepSizeValue } from '../src/lib/host';
import { clockAt, fakeSession } from './fixtures/fakeSession';
import PlayerBarHarness from './fixtures/PlayerBarHarness.svelte';

function watched<T>(initial: T, counts: Map<string, number>, name: string) {
  return signal(initial, {
    watched: () => counts.set(name, (counts.get(name) ?? 0) + 1),
    unwatched: () => counts.set(name, (counts.get(name) ?? 0) - 1),
  });
}

const settle = async (): Promise<void> => {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('transport group teardown', () => {
  it('lets go of the clock and step size when unmounted mid-press with the badge focused and hovered', async () => {
    const live = new Map<string, number>();
    const session = fakeSession({ tiles: 1 });
    const clock = watched<PlaybackClockSnapshot>(clockAt(2.5), live, 'clock');
    const state = watched<StepSizeValue | null>(null, live, 'state');
    const sets: StepSizeValue[] = [];
    const screen = await render(PlayerBarHarness, {
      session,
      clock,
      width: 720,
      stepSize: {
        state,
        mode: watched<'frame' | 'jump'>('frame', live, 'mode'),
        ctrlJump: watched<'frame' | number>('frame', live, 'ctrlJump'),
        set: (s: StepSizeValue) => {
          sets.push(s);
          state.value = s;
        },
      },
    });
    await settle();
    expect([...live.values()].every((n) => n >= 1)).toBe(true);
    expect([...live.keys()].sort()).toEqual(['clock', 'ctrlJump', 'mode', 'state']);

    const next = screen.getByRole('button', { name: 'Next frame' });
    await userEvent.hover(next);
    const badge = screen.container.querySelectorAll<HTMLButtonElement>('[data-step-badge]')[1]!;
    badge.focus();
    next.element().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    await screen.unmount();
    await settle();

    expect(Object.fromEntries(live)).toEqual({ clock: 0, state: 0, mode: 0, ctrlJump: 0 });
    document.body.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
    clock.value = { ...clock.value, playing: true };
    state.value = 5;
    await settle();
    expect(session.commands).toEqual([]);
    expect(sets).toEqual([]);
    expect(document.querySelector('[data-step-badge]')).toBeNull();
  });
});
