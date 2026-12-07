import { describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import ContextMenuHarness from './fixtures/ContextMenuHarness.svelte';

const rightClick = (el: Element): void => {
  el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
};

describe('ContextMenu', () => {
  it('lets a right-click through to the enclosing menu while disabled', async () => {
    const onOuter = vi.fn();
    await render(ContextMenuHarness, { disabled: true, onOuter });
    rightClick(page.getByTestId('inner').element());
    expect(onOuter).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  });

  it('keeps the right-click to itself while enabled', async () => {
    const onOuter = vi.fn();
    await render(ContextMenuHarness, { disabled: false, onOuter });
    rightClick(page.getByTestId('inner').element());
    expect(onOuter).not.toHaveBeenCalled();
    await expect.element(page.getByRole('menu')).toBeVisible();
  });
});
