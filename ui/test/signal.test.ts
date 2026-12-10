import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { fromSignal } from '../src/lib/signal.svelte';
import SignalProbe from './fixtures/SignalProbe.svelte';

function watchedSignal(initial: number) {
  const counts = { watched: 0, unwatched: 0 };
  const source = signal(initial, {
    watched: () => {
      counts.watched += 1;
    },
    unwatched: () => {
      counts.unwatched += 1;
    },
  });
  return { source, counts };
}

const settle = async (): Promise<void> => {
  await tick();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('fromSignal', () => {
  it('reads the current value outside any effect without subscribing', () => {
    const { source, counts } = watchedSignal(3);
    const reader = fromSignal(source);
    expect(reader.current).toBe(3);
    source.value = 4;
    expect(reader.current).toBe(4);
    expect(counts.watched).toBe(0);
  });

  it('updates the markup and deriveds when the signal changes', async () => {
    const { source } = watchedSignal(1);
    const screen = await render(SignalProbe, { source });
    await expect.element(screen.getByTestId('value')).toHaveTextContent('1');
    source.value = 21;
    await expect.element(screen.getByTestId('value')).toHaveTextContent('21');
    await expect.element(screen.getByTestId('doubled')).toHaveTextContent('42');
  });

  it('holds one subscription while mounted and none after unmount', async () => {
    const { source, counts } = watchedSignal(0);
    const screen = await render(SignalProbe, { source });
    await settle();
    expect(counts).toEqual({ watched: 1, unwatched: 0 });
    source.value = 5;
    await expect.element(screen.getByTestId('value')).toHaveTextContent('5');
    expect(counts.watched).toBe(1);
    await screen.unmount();
    await settle();
    expect(counts).toEqual({ watched: 1, unwatched: 1 });
    source.value = 6;
    await settle();
    expect(counts).toEqual({ watched: 1, unwatched: 1 });
  });
});
