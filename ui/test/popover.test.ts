import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import PopoverHarness from './fixtures/PopoverHarness.svelte';

describe('Popover', () => {
  beforeEach(async () => {
    await page.viewport(480, 400);
  });

  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  it('opens on a trigger click and closes on a second click', async () => {
    const screen = await render(PopoverHarness, {});
    const trigger = screen.getByRole('button', { name: 'Quality' });
    await trigger.click();
    await expect.element(page.getByRole('dialog', { name: 'Quality' })).toBeVisible();
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'true');
    await trigger.click();
    await expect.element(page.getByRole('dialog', { name: 'Quality' })).not.toBeInTheDocument();
    await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes on Escape and gives focus back to the trigger', async () => {
    const screen = await render(PopoverHarness, {});
    const trigger = screen.getByRole('button', { name: 'Quality' });
    await trigger.click();
    await page.getByRole('button', { name: 'Inside' }).click();
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('dialog', { name: 'Quality' })).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
  });

  it('stays inside a 480px viewport when the trigger sits at the right edge', async () => {
    const screen = await render(PopoverHarness, {});
    await screen.getByRole('button', { name: 'Quality' }).click();
    const dialog = page.getByRole('dialog', { name: 'Quality' });
    await expect.element(dialog).toBeVisible();
    await expect.poll(() => dialog.element().getBoundingClientRect().right).toBeLessThanOrEqual(480);
    const rect = dialog.element().getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.bottom).toBeLessThanOrEqual(400);
  });

  it('uses the card tokens', async () => {
    const screen = await render(PopoverHarness, {});
    await screen.getByRole('button', { name: 'Quality' }).click();
    const card = page.getByRole('dialog', { name: 'Quality' });
    await expect.element(card).toBeVisible();
    const css = getComputedStyle(card.element());
    expect(css.borderTopLeftRadius).toBe('8px');
    expect(css.backdropFilter).toBe('blur(2px)');
    expect(css.borderTopWidth).toBe('1px');
    expect(css.boxShadow).toContain('10px 30px');
  });

  it('lets player hotkeys through while open', async () => {
    const screen = await render(PopoverHarness, {});
    await screen.getByRole('button', { name: 'Quality' }).click();
    await expect.element(page.getByRole('dialog', { name: 'Quality' })).toBeVisible();
    const keys: string[] = [];
    const onKey = (event: KeyboardEvent): void => { keys.push(event.key); };
    document.addEventListener('keydown', onKey);
    try {
      await userEvent.keyboard('k');
    } finally {
      document.removeEventListener('keydown', onKey);
    }
    expect(keys).toEqual(['k']);
    await expect.element(page.getByRole('dialog', { name: 'Quality' })).toBeVisible();
  });
});
