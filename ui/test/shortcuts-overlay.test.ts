import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { claimEscape } from '../src/lib/keys';
import ShortcutsHarness from './fixtures/ShortcutsHarness.svelte';
import { fakeSession, type FakeSession } from './fixtures/fakeSession';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

async function mountOverlay(overlay: 'shortcuts' | null = 'shortcuts') {
  const session = fakeSession({ overlay });
  const onStageClick = vi.fn();
  const onStageWheel = vi.fn();
  const screen = await render(ShortcutsHarness, { session, onStageClick, onStageWheel });
  return { session, screen, onStageClick, onStageWheel };
}

const open = async (session: FakeSession): Promise<void> => {
  session.chromeState.value = { ...session.chromeState.value, overlay: 'shortcuts' };
  await tick();
};

describe('ShortcutsOverlay', () => {
  let keys: KeyRouting;
  beforeEach(() => { keys = bindPlayerKeys(); });
  afterEach(() => keys.dispose());

  it('shows only while chrome.overlay is shortcuts, grouped, with mono keycaps', async () => {
    const { session, screen } = await mountOverlay(null);
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).query()).toBeNull();
    await open(session);
    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect.element(dialog).toBeVisible();
    for (const group of ['Playback', 'Frame & A–B', 'Compare', 'View & Tools']) {
      await expect.element(dialog.getByRole('region', { name: group })).toBeInTheDocument();
    }
    const kbd = dialog.element().querySelector('kbd')!;
    const style = getComputedStyle(kbd);
    expect(style.fontSize).toBe('11px');
    expect(style.fontFamily.toLowerCase()).toMatch(/mono|consolas|courier/);
    expect(style.borderTopStyle).toBe('solid');
  });

  it('stays inside a 480×300 player and scrolls its own content', async () => {
    const { screen } = await mountOverlay();
    const player = screen.getByTestId('player').element().getBoundingClientRect();
    const card = screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element() as HTMLElement;
    const box = card.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(player.left);
    expect(box.top).toBeGreaterThanOrEqual(player.top);
    expect(box.right).toBeLessThanOrEqual(player.right);
    expect(box.bottom).toBeLessThanOrEqual(player.bottom);
    expect(card.scrollHeight).toBeGreaterThan(card.clientHeight);
    expect(getComputedStyle(card).overflowY).toBe('auto');
    expect(getComputedStyle(card).boxShadow).not.toBe('none');
  });

  it('closes on Escape through closeOverlay without the player hearing Escape, and restores focus', async () => {
    const { session, screen } = await mountOverlay(null);
    const opener = screen.getByTestId('opener').element() as HTMLElement;
    opener.focus();
    await open(session);
    const card = screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element();
    expect(document.activeElement).toBe(card);
    await userEvent.keyboard('{Escape}');
    expect(session.commands).toEqual([{ type: 'closeOverlay' }]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
    await tick();
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).query()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('lets a newer Escape claim win first (LIFO), then closes', async () => {
    const { session } = await mountOverlay();
    const newer = vi.fn();
    const release = claimEscape(window, newer);
    await userEvent.keyboard('{Escape}');
    expect(newer).toHaveBeenCalledTimes(1);
    expect(session.commands).toEqual([]);
    release();
    await userEvent.keyboard('{Escape}');
    expect(session.commands).toEqual([{ type: 'closeOverlay' }]);
    expect(keys.dispatched).toEqual([]);
  });

  it('closes on a backdrop click but not on a click inside, and keeps clicks and wheels from the stage', async () => {
    const { session, screen, onStageClick, onStageWheel } = await mountOverlay();
    const card = screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element() as HTMLElement;
    card.click();
    card.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }));
    expect(session.commands).toEqual([]);
    const backdrop = screen.container.querySelector<HTMLElement>('[data-shortcuts-backdrop]')!;
    backdrop.click();
    expect(session.commands).toEqual([{ type: 'closeOverlay' }]);
    expect(onStageClick).not.toHaveBeenCalled();
    expect(onStageWheel).not.toHaveBeenCalled();
  });

  it('keeps scrolling keys inside the card and closes from its Close button', async () => {
    const { session, screen } = await mountOverlay();
    await userEvent.keyboard('{ArrowDown}{PageDown}{End}{Home}');
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
    await screen.getByRole('button', { name: 'Close' }).click();
    expect(session.commands).toEqual([{ type: 'closeOverlay' }]);
  });

  it('releases its Escape claim when it unmounts while open', async () => {
    const { session, screen } = await mountOverlay();
    screen.unmount();
    await userEvent.keyboard('{Escape}');
    expect(session.commands).toEqual([]);
    expect(keys.dispatched).toEqual(['escape']);
  });
});
