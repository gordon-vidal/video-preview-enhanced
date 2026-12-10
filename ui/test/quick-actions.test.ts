import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { hasModalClaim } from '../src/lib/inputRouter';
import { claimEscape, hasEscapeClaim } from '../src/lib/keys';
import { fakeSession } from './fixtures/fakeSession';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';
import QuickActionsHarness from './fixtures/QuickActionsHarness.svelte';

async function mountPalette(open = true) {
  const session = fakeSession({ tiles: 1, layout: 'grid' });
  const onStageClick = vi.fn();
  const screen = await render(QuickActionsHarness, { session, open, onStageClick });
  if (open) await expect.element(screen.getByRole('combobox', { name: 'Search player actions' })).toHaveFocus();
  return { session, screen, onStageClick };
}

describe('QuickActions', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  it("opens as a labelled dialog with the search focused and the player's hotkeys away", async () => {
    const { screen } = await mountPalette();
    await expect.element(screen.getByRole('dialog', { name: 'Quick actions' })).toBeVisible();
    await expect.element(screen.getByRole('combobox', { name: 'Search player actions' })).toHaveFocus();
    await userEvent.keyboard('mk');
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('filters, moves with the arrows and runs the chosen action on Enter, then closes', async () => {
    const { session, screen } = await mountPalette();
    await userEvent.keyboard('frame');
    await expect
      .element(screen.getByRole('option', { name: /Previous frame/ }))
      .toHaveAttribute('aria-selected', 'true');
    await expect.element(screen.getByRole('option', { name: /Fast forward/ })).not.toBeInTheDocument();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(screen.getByRole('option', { name: /Next frame/ })).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    expect(session.commands).toEqual([{ type: 'step', frames: 1 }]);
    await expect.element(screen.getByRole('dialog', { name: 'Quick actions' })).not.toBeInTheDocument();
    expect(keys.dispatched).toEqual([]);
  });

  it('keeps the arrow choice when the filtered rows slide under a still pointer, and follows a moving one', async () => {
    const { session, screen } = await mountPalette();
    await userEvent.keyboard('frame');
    await userEvent.keyboard('{ArrowDown}');
    const previous = screen.getByRole('option', { name: /Previous frame/ });
    for (const type of ['mouseover', 'mouseenter', 'pointerover', 'pointerenter'])
      previous.element().dispatchEvent(new MouseEvent(type, { bubbles: type.endsWith('over') }));
    await tick();
    await expect.element(screen.getByRole('option', { name: /Next frame/ })).toHaveAttribute('aria-selected', 'true');
    await userEvent.hover(previous);
    await expect.element(previous).toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    expect(session.commands).toEqual([{ type: 'step', frames: -1 }]);
  });

  it('names its shortcuts from the shared labels', async () => {
    const { screen } = await mountPalette();
    const play = screen.getByRole('option', { name: /Play/ }).first().element();
    expect(play.textContent).toContain('Space');
    expect(screen.getByRole('option', { name: /Compare/ }).element().textContent).toContain('Shift+D');
  });

  it('closes on Escape through the newest claim first, and gives focus back to the opener', async () => {
    const { screen } = await mountPalette(false);
    const opener = screen.getByTestId('opener').element() as HTMLElement;
    opener.focus();
    opener.click();
    await tick();
    await expect.element(screen.getByRole('combobox', { name: 'Search player actions' })).toHaveFocus();
    const newer = vi.fn();
    const release = claimEscape(window, newer);
    await userEvent.keyboard('{Escape}');
    expect(newer).toHaveBeenCalledTimes(1);
    await expect.element(screen.getByRole('dialog', { name: 'Quick actions' })).toBeVisible();
    release();
    await userEvent.keyboard('{Escape}');
    await expect.element(screen.getByRole('dialog', { name: 'Quick actions' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('closes on a backdrop click without the stage hearing it', async () => {
    const { screen, onStageClick } = await mountPalette();
    screen.container.querySelector<HTMLElement>('[data-quick-actions-backdrop]')!.click();
    await expect.element(screen.getByRole('dialog', { name: 'Quick actions' })).not.toBeInTheDocument();
    expect(onStageClick).not.toHaveBeenCalled();
  });

  it('resets its search each time it opens', async () => {
    const { screen } = await mountPalette();
    await userEvent.keyboard('loop');
    await userEvent.keyboard('{Escape}');
    await expect.element(screen.getByRole('dialog', { name: 'Quick actions' })).not.toBeInTheDocument();
    (screen.getByTestId('opener').element() as HTMLElement).click();
    await expect.element(screen.getByRole('combobox', { name: 'Search player actions' })).toHaveValue('');
  });

  it('releases its Escape and modal claims when it unmounts while open', async () => {
    const { screen } = await mountPalette();
    expect(hasEscapeClaim()).toBe(true);
    expect(hasModalClaim()).toBe(true);
    screen.unmount();
    expect(hasEscapeClaim()).toBe(false);
    expect(hasModalClaim()).toBe(false);
  });
});
