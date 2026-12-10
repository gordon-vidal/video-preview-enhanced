import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { DesktopInputAdapter } from '../../media/ui/DesktopInputAdapter';
import SegmentedControl from '../src/primitives/SegmentedControl.svelte';
import Slider from '../src/primitives/Slider.svelte';
import MenuHarness from './fixtures/MenuHarness.svelte';

describe('controls inside the player keyboard routing', () => {
  let adapter: DesktopInputAdapter;
  let dispatched: string[];
  let reachedDocument: string[];
  const onDocumentKey = (event: KeyboardEvent): void => {
    reachedDocument.push(event.key);
  };

  beforeEach(() => {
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

  afterEach(() => {
    adapter.dispose();
    document.removeEventListener('keydown', onDocumentKey);
  });

  async function expectUnrelatedHotkeyStillWorks(): Promise<void> {
    await userEvent.keyboard('m');
    expect(dispatched).toEqual(['mute']);
    expect(reachedDocument).toEqual(['m']);
  }

  it('Slider keeps all eight of its keys and lets other hotkeys through', async () => {
    const screen = await render(Slider, { label: 'Volume', value: 50, step: 1 });
    const thumb = screen.getByRole('slider', { name: 'Volume' });
    await userEvent.tab();
    await expect.element(thumb).toHaveFocus();
    reachedDocument.length = 0;
    const steps: [string, string][] = [
      ['{ArrowRight}', '51'],
      ['{ArrowLeft}', '50'],
      ['{ArrowUp}', '51'],
      ['{ArrowDown}', '50'],
      ['{PageUp}', '60'],
      ['{PageDown}', '50'],
      ['{End}', '100'],
      ['{Home}', '0'],
    ];
    for (const [key, value] of steps) {
      await userEvent.keyboard(key);
      await expect.element(thumb).toHaveAttribute('aria-valuenow', value);
    }
    await userEvent.keyboard('{Space}{Enter}');
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectUnrelatedHotkeyStillWorks();
  });

  it('Slider PageUp at the highest valid step emits no change', async () => {
    const onChange = vi.fn();
    const screen = await render(Slider, { label: 'Step', min: 0, max: 10, step: 3, value: 9, onChange });
    const thumb = screen.getByRole('slider', { name: 'Step' });
    await userEvent.tab();
    await expect.element(thumb).toHaveFocus();
    await userEvent.keyboard('{PageUp}');
    await expect.element(thumb).toHaveAttribute('aria-valuenow', '9');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('Menu keeps its trigger and navigation keys and lets other hotkeys through', async () => {
    const screen = await render(MenuHarness, { onPick: vi.fn() });
    const trigger = screen.getByRole('button', { name: 'More' });
    await userEvent.tab();
    await expect.element(trigger).toHaveFocus();
    reachedDocument.length = 0;
    await userEvent.keyboard('{Space}');
    await expect.element(page.getByRole('menu')).toBeVisible();
    const copy = page.getByRole('menuitem', { name: /Copy frame/ });
    const loop = page.getByRole('menuitemcheckbox', { name: /Loop/ });
    await expect.element(copy).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(loop).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(copy).toHaveFocus();
    await userEvent.keyboard('{End}');
    await expect.element(loop).toHaveFocus();
    await userEvent.keyboard('{Home}');
    await expect.element(copy).toHaveFocus();
    await userEvent.keyboard('{PageDown}{PageUp}');
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectUnrelatedHotkeyStillWorks();
  });

  it('SegmentedControl keeps its navigation keys and lets other hotkeys through', async () => {
    const options = [
      { value: 'fit', label: 'Fit' },
      { value: 'fill', label: 'Fill' },
      { value: 'actual', label: '1:1' },
    ] as const;
    const screen = await render(SegmentedControl, { value: 'fit', options, label: 'Zoom' });
    const radio = (name: string) => screen.getByRole('radio', { name });
    await userEvent.tab();
    await expect.element(radio('Fit')).toHaveFocus();
    reachedDocument.length = 0;
    const moves: [string, string][] = [
      ['{ArrowRight}', 'Fill'],
      ['{ArrowLeft}', 'Fit'],
      ['{End}', '1:1'],
      ['{Home}', 'Fit'],
    ];
    for (const [key, name] of moves) {
      await userEvent.keyboard(key);
      await expect.element(radio(name)).toHaveFocus();
    }
    await userEvent.keyboard('{ArrowRight}{Space}');
    await expect.element(radio('Fill')).toHaveAttribute('aria-checked', 'true');
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectUnrelatedHotkeyStillWorks();
  });
});
