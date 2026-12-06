import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import EmbeddedPlayerHarness from './fixtures/EmbeddedPlayerHarness.svelte';

type Bounds = { left: number; right: number; top: number; bottom: number };

const bounds = (el: Element): Bounds => {
  const { left, right, top, bottom } = el.getBoundingClientRect();
  return { left, right, top, bottom };
};

const inside = (inner: Bounds, outer: Bounds): boolean =>
  inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;

describe('overlays of a player embedded in a wider, differently themed page', () => {
  beforeEach(async () => {
    await page.viewport(1024, 600);
  });

  afterEach(async () => {
    await page.viewport(1024, 768);
  });

  it.each([
    ['popover', 'Quality', 'dialog'],
    ['menu', 'More', 'menu'],
  ] as const)('a %s takes the player theme and stays inside the player', async (_, label, role) => {
    const screen = await render(EmbeddedPlayerHarness, {});
    await screen.getByRole('button', { name: label }).click();
    const overlay = page.getByRole(role, { name: label });
    await expect.element(overlay).toBeVisible();

    const css = getComputedStyle(overlay.element());
    const light = getComputedStyle(screen.getByTestId('probe-light').element());
    const dark = getComputedStyle(screen.getByTestId('probe-dark').element());
    expect(light.backgroundColor).not.toBe(dark.backgroundColor);
    expect(css.backgroundColor).toBe(light.backgroundColor);
    expect(css.color).toBe(light.color);

    const player = bounds(screen.getByTestId('player').element());
    await expect.poll(() => inside(bounds(overlay.element()), player)).toBe(true);
  });
});
