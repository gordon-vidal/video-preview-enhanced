import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import TabsHarness from './fixtures/TabsHarness.svelte';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

describe('Tabs', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  it('selects the first enabled tab, shows only its panel and switches on click', async () => {
    const screen = await render(TabsHarness, {});
    const list = screen.getByRole('tablist', { name: 'Track kinds' });
    await expect.element(list).toBeVisible();
    await expect.element(screen.getByRole('tab', { name: 'Video' })).toHaveAttribute('aria-selected', 'true');
    await expect.element(screen.getByTestId('panel')).toHaveTextContent('Panel video');
    await screen.getByRole('tab', { name: 'Audio' }).click();
    await expect.element(screen.getByTestId('panel')).toHaveTextContent('Panel audio');
    await expect.element(screen.getByRole('tab', { name: 'Video' })).toHaveAttribute('aria-selected', 'false');
  });

  it('moves with the arrow keys over a disabled tab and keeps them from the player hotkeys', async () => {
    const screen = await render(TabsHarness, {});
    screen.getByRole('tab', { name: 'Video' }).element().focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(screen.getByRole('tab', { name: 'Audio' })).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(screen.getByRole('tab', { name: 'Info' })).toHaveFocus();
    await userEvent.keyboard('{Home}{End}');
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('marks a disabled tab and never selects it', async () => {
    const screen = await render(TabsHarness, {});
    const subs = screen.getByRole('tab', { name: 'Subtitles' });
    await expect.element(subs).toBeDisabled();
    await expect.element(screen.getByTestId('panel')).toHaveTextContent('Panel video');
  });

  it('falls back to the first enabled tab when the bound value names none', async () => {
    const screen = await render(TabsHarness, { value: 'subs' });
    await expect.element(screen.getByRole('tab', { name: 'Video' })).toHaveAttribute('aria-selected', 'true');
  });
});
