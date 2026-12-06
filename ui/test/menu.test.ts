import { describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import MenuHarness from './fixtures/MenuHarness.svelte';

describe('Menu', () => {
  it('opens on click and activates the item reached with ArrowDown + Enter', async () => {
    const onPick = vi.fn();
    const screen = await render(MenuHarness, { onPick });
    const trigger = screen.getByRole('button', { name: 'More' });
    await trigger.click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(page.getByRole('menuitem', { name: /Copy frame/ })).toHaveAttribute('data-highlighted');
    await userEvent.keyboard('{Enter}');
    expect(onPick).toHaveBeenCalledWith('copy');
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  });

  it('closes on Escape and gives focus back to the trigger', async () => {
    const screen = await render(MenuHarness, { onPick: vi.fn() });
    const trigger = screen.getByRole('button', { name: 'More' });
    await trigger.click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
  });

  it('renders toggle rows as checkboxes with an aligned check column and a mono shortcut', async () => {
    const onPick = vi.fn();
    const screen = await render(MenuHarness, { onPick });
    await screen.getByRole('button', { name: 'More' }).click();
    const loop = page.getByRole('menuitemcheckbox', { name: /Loop/ });
    await expect.element(loop).toHaveAttribute('aria-checked', 'true');
    const copy = page.getByRole('menuitem', { name: /Copy frame/ }).element();
    const loopCells = [...loop.element().children] as HTMLElement[];
    const copyCells = [...copy.children] as HTMLElement[];
    expect(loopCells[1]!.getBoundingClientRect().left).toBe(copyCells[1]!.getBoundingClientRect().left);
    expect(loopCells[0]!.querySelector('svg')).not.toBeNull();
    expect(copyCells[0]!.querySelector('svg')).toBeNull();
    const hint = getComputedStyle(copyCells[2]!);
    expect(hint.fontSize).toBe('11px');
    expect(copyCells[2]!.textContent).toBe('Ctrl+C');
    await loop.click();
    expect(onPick).toHaveBeenCalledWith('loop');
  });

  it('skips a disabled row', async () => {
    const onPick = vi.fn();
    const screen = await render(MenuHarness, { onPick });
    await screen.getByRole('button', { name: 'More' }).click();
    await expect.element(page.getByRole('menuitem', { name: /Disabled/ })).toHaveAttribute('aria-disabled', 'true');
    await page.getByRole('menuitem', { name: /Disabled/ }).click({ force: true });
    expect(onPick).not.toHaveBeenCalled();
  });
});
