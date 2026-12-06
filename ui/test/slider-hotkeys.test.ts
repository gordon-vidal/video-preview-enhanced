import { afterEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { DesktopInputAdapter } from '../../media/ui/DesktopInputAdapter';
import Slider from '../src/primitives/Slider.svelte';

describe('Slider inside the player keyboard routing', () => {
  let adapter: DesktopInputAdapter | null = null;

  afterEach(() => {
    adapter?.dispose();
    adapter = null;
  });

  function attachPlayer(): { action: string }[] {
    const dispatched: { action: string }[] = [];
    adapter = new DesktopInputAdapter();
    adapter.bindKeyboard(document, {
      ownsKey: () => false,
      handleToolKey: () => false,
      dispatch: (command) => {
        dispatched.push({ action: command.action });
        return true;
      },
      onUnhandledEscape: () => {},
    });
    return dispatched;
  }

  it('keeps the slider keys to the slider and lets other hotkeys through', async () => {
    const dispatched = attachPlayer();
    const screen = await render(Slider, { label: 'Volume', value: 50 });
    const thumb = screen.getByRole('slider', { name: 'Volume' });
    await userEvent.tab();
    await expect.element(thumb).toHaveFocus();

    await userEvent.keyboard('{ArrowRight}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '51');
    await userEvent.keyboard('{ArrowLeft}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '50');
    await userEvent.keyboard('{End}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '100');
    await userEvent.keyboard('{Home}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '0');
    expect(dispatched).toEqual([]);

    await userEvent.keyboard('m');
    expect(dispatched).toEqual([{ action: 'mute' }]);
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '0');
  });
});
