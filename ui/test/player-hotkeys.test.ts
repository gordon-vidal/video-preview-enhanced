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
  const onDocumentKey = (event: KeyboardEvent): void => { reachedDocument.push(event.key); };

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
      ['{ArrowRight}', '51'], ['{ArrowLeft}', '50'], ['{ArrowUp}', '51'], ['{ArrowDown}', '50'],
      ['{PageUp}', '60'], ['{PageDown}', '50'], ['{End}', '100'], ['{Home}', '0'],
    ];
    for (const [key, value] of steps) {
      await userEvent.keyboard(key);
      await expect.element(thumb).toHaveAttribute('aria-valuenow', value);
    }
    expect(dispatched).toEqual([]);
    expect(reachedDocument).toEqual([]);
    await expectUnrelatedHotkeyStillWorks();
  });

  it('Menu keeps its navigation keys and lets other hotkeys through', async () => {
    const screen = await render(MenuHarness, { onPick: vi.fn() });
    await screen.getByRole('button', { name: 'More' }).click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    const copy = page.getByRole('menuitem', { name: /Copy frame/ });
    const loop = page.getByRole('menuitemcheckbox', { name: /Loop/ });
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(copy).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(loop).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(copy).toHaveFocus();
    await userEvent.keyboard('{End}');
    await expect.element(loop).toHaveFocus();
    await userEvent.keyboard('{Home}');
    await expect.element(copy).toHaveFocus();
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
    const moves: [string, string][] = [['{ArrowRight}', 'Fill'], ['{ArrowLeft}', 'Fit'], ['{End}', '1:1'], ['{Home}', 'Fit']];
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
