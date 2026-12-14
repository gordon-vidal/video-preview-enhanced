import { signal } from '@preact/signals-core';
import { describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import TransportGroup from '../src/features/TransportGroup.svelte';
import { clockAt, fakeSession } from './fixtures/fakeSession';

const sources = import.meta.glob<string>('../src/**/*.svelte', { query: '?raw', import: 'default', eager: true });

describe('TransportGroup', () => {
  it('stands alone outside the bar: steps, plays and asks for the folder neighbour', async () => {
    const session = fakeSession({ tiles: 1 });
    const feedback: string[] = [];
    const neighbours: number[] = [];
    const screen = await render(TransportGroup, {
      session,
      clock: signal(clockAt(2.5)),
      onFeedback: (label: string, shortcut?: string) => feedback.push(shortcut ? `${label} [${shortcut}]` : label),
      onNeighbour: (direction: 1 | -1) => neighbours.push(direction),
    });
    await screen.getByRole('button', { name: 'Next frame' }).click();
    await screen.getByRole('button', { name: 'Play', exact: true }).click();
    await userEvent.click(screen.getByRole('button', { name: 'Previous frame' }), { button: 'right' });
    expect(session.commands).toEqual([{ type: 'step', frames: 1 }, { type: 'togglePlay' }]);
    expect(neighbours).toEqual([-1]);
    expect(feedback).toEqual(['Forward 1 frame [.]', 'Playing [Space]', 'Previous video in folder [Shift+P]']);
  });

  it('is the only view that binds the transport or draws the step badge', () => {
    const owners = Object.entries(sources)
      .filter(([, text]) => /bindTransport|data-step-badge|icons\/step-(?:back|forward)/.test(text))
      .map(([path]) => path);
    expect(owners).toEqual(['../src/features/TransportGroup.svelte']);
  });
});
