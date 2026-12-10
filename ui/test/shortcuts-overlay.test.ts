import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { hasModalClaim } from '../src/lib/inputRouter';
import { claimEscape, hasEscapeClaim } from '../src/lib/keys';
import type { ShortcutJumps } from '../src/lib/shortcuts';
import ShortcutsHarness from './fixtures/ShortcutsHarness.svelte';
import { fakeSession, type FakeSession } from './fixtures/fakeSession';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

async function mountOverlay(
  overlay: 'shortcuts' | null = 'shortcuts',
  extra: { tiles?: number; mac?: boolean; jump?: ShortcutJumps } = {},
) {
  const session = fakeSession({ overlay, tiles: extra.tiles ?? 1, layout: 'grid' });
  const onStageClick = vi.fn();
  const onStageWheel = vi.fn();
  const screen = await render(ShortcutsHarness, {
    session,
    onStageClick,
    onStageWheel,
    ...(extra.mac === undefined ? {} : { mac: extra.mac }),
    ...(extra.jump ? { jump: extra.jump } : {}),
  });
  return { session, screen, onStageClick, onStageWheel };
}

const open = async (session: FakeSession): Promise<void> => {
  if (session.chrome.value.overlay !== 'shortcuts') session.apply({ type: 'toggleShortcuts' });
  await tick();
};

describe('ShortcutsOverlay', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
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

  it('traps Tab and Shift+Tab inside the dialog', async () => {
    const { session, screen } = await mountOverlay(null);
    (screen.getByTestId('opener').element() as HTMLElement).focus();
    await open(session);
    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element();
    const inside = (): boolean => dialog.contains(document.activeElement);
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(inside()).toBe(true);
    for (let i = 0; i < 4; i++) {
      await userEvent.keyboard('{Tab}');
      expect(inside()).toBe(true);
      await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
      expect(inside()).toBe(true);
    }
    expect(keys.reachedDocument.filter((key) => key !== 'Shift')).toEqual([]);
  });

  it('keeps every player hotkey away while open, and ? closes it', async () => {
    const { session, screen } = await mountOverlay();
    await userEvent.keyboard('m k{Space}jl.,f');
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
    expect(session.commands).toEqual([]);
    await screen.getByRole('button', { name: 'Close' }).element().focus();
    await userEvent.keyboard('{Enter}');
    expect(session.commands).toEqual([{ type: 'closeOverlay' }]);
    await open(session);
    await userEvent.keyboard('?');
    expect(session.commands).toEqual([{ type: 'closeOverlay' }, { type: 'closeOverlay' }]);
    expect(keys.dispatched).toEqual([]);
  });

  it('closes on ? from inside the card and from a body focus, and returns focus to the opener', async () => {
    const { session, screen } = await mountOverlay(null);
    const opener = screen.getByTestId('opener').element() as HTMLElement;
    opener.focus();
    await open(session);
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element());
    await userEvent.keyboard('?');
    expect(session.commands).toEqual([{ type: 'closeOverlay' }]);
    expect(keys.dispatched).toEqual([]);
    session.apply({ type: 'closeOverlay' });
    await tick();
    await expect.element(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
    await open(session);
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('?');
    expect(session.commands).toEqual([{ type: 'closeOverlay' }, { type: 'closeOverlay' }]);
    expect(keys.dispatched).toEqual([]);
  });

  it('releases the Escape and modal claims on close and on unmount', async () => {
    const { session, screen } = await mountOverlay(null);
    expect(hasEscapeClaim()).toBe(false);
    await open(session);
    expect(hasEscapeClaim()).toBe(true);
    expect(hasModalClaim()).toBe(true);
    session.apply({ type: 'closeOverlay' });
    await tick();
    expect(hasEscapeClaim()).toBe(false);
    expect(hasModalClaim()).toBe(false);
    await open(session);
    screen.unmount();
    expect(hasEscapeClaim()).toBe(false);
    expect(hasModalClaim()).toBe(false);
  });

  it('sits above the message stack and still blocks player hotkeys if focus moves to body', async () => {
    const { screen } = await mountOverlay();
    const backdrop = screen.container.querySelector<HTMLElement>('[data-shortcuts-backdrop]')!;
    const stack = screen.container.querySelector<HTMLElement>('[data-vpe-message-stack]')!;
    expect(Number(getComputedStyle(backdrop).zIndex)).toBeGreaterThan(Number(getComputedStyle(stack).zIndex));
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual([]);
  });

  it('names Cmd on macOS and Ctrl elsewhere', async () => {
    const mac = await mountOverlay('shortcuts', { mac: true });
    const macText = mac.screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element().textContent!;
    expect(macText).toContain('⌘');
    expect(macText).not.toContain('Ctrl');
    mac.screen.unmount();
    const pc = await mountOverlay('shortcuts', { mac: false });
    const pcText = pc.screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element().textContent!;
    expect(pcText).toContain('Ctrl');
    expect(pcText).not.toContain('⌘');
  });

  it('shows the jump sizes it is given, defaulting to 5 s, 1 s and 1 frame', async () => {
    const plain = await mountOverlay();
    const text = () => plain.screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element().textContent!;
    expect(text()).toContain('Back / forward 5 s');
    expect(text()).toContain('Back / forward 1 s');
    expect(text()).toContain('Back / forward 1 frame');
    plain.screen.unmount();
    const custom = await mountOverlay('shortcuts', { jump: { arrow: 10, shift: 'frame', ctrl: 30 } });
    const customText = custom.screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element().textContent!;
    expect(customText).toContain('Back / forward 10 s');
    expect(customText).toContain('Back / forward 30 s');
    expect(customText).not.toContain('Back / forward 5 s');
  });

  it('lists the Compare keys for a Compare and the single-video keys otherwise', async () => {
    const single = await mountOverlay('shortcuts', { tiles: 1 });
    const one = single.screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(one.element().textContent).toContain('Save the frame as PNG');
    expect(one.element().textContent).not.toContain('Swap sides');
    single.screen.unmount();
    const compare = await mountOverlay('shortcuts', { tiles: 3 });
    const many = compare.screen.getByRole('dialog', { name: 'Keyboard shortcuts' }).element().textContent!;
    expect(many).toContain('Play / pause (all)');
    expect(many).toContain('Swap sides (2 videos)');
    expect(many).toContain('Copy the view');
    expect(many).not.toContain('Save the frame as PNG');
  });

  it('releases its Escape claim when it unmounts while open', async () => {
    const { session, screen } = await mountOverlay();
    screen.unmount();
    await userEvent.keyboard('{Escape}');
    expect(session.commands).toEqual([]);
    expect(keys.dispatched).toEqual(['escape']);
  });
});
