import { describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import { restoreFocus, stopEvents } from '../src/lib/attach';
import AttachHarness from './fixtures/AttachHarness.svelte';

describe('stopEvents', () => {
  it('keeps the listed events from the parent but lets the card\'s own delegated handlers run first', async () => {
    const onInner = vi.fn();
    const onOuter = vi.fn();
    const screen = await render(AttachHarness, { onInner, onOuter });
    await screen.getByRole('button', { name: 'Inside' }).click();
    expect(onInner).toHaveBeenCalledTimes(1);
    expect(onOuter).not.toHaveBeenCalled();
  });

  it('leaves events outside its list alone', async () => {
    const onOuter = vi.fn();
    const screen = await render(AttachHarness, { onInner: vi.fn(), onOuter });
    const card = screen.getByTestId('card').element();
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    card.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(onOuter).toHaveBeenCalledTimes(0);
    const outer = screen.getByTestId('outer').element();
    outer.addEventListener('contextmenu', onOuter);
    card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(onOuter).toHaveBeenCalledTimes(1);
  });

  it('removes its listeners when the element goes away mid-interaction', async () => {
    const onOuter = vi.fn();
    const screen = await render(AttachHarness, { onInner: vi.fn(), onOuter, show: true });
    const card = screen.getByTestId('card').element() as HTMLElement;
    const outer = screen.getByTestId('outer').element() as HTMLElement;
    card.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    expect(onOuter).not.toHaveBeenCalled();
    await screen.rerender({ onInner: vi.fn(), onOuter, show: false });
    expect(card.isConnected).toBe(false);
    const native = vi.fn();
    outer.addEventListener('pointerup', native);
    outer.append(card);
    card.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(native).toHaveBeenCalledTimes(1);
    expect(onOuter).toHaveBeenCalledTimes(1);
  });

  it('stops an event that has no listener of its own, for any element type', () => {
    const el = document.createElement('div');
    const parent = vi.fn();
    document.body.append(el);
    document.body.addEventListener('keydown', parent);
    const off = stopEvents('keydown')(el);
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
    expect(parent).not.toHaveBeenCalled();
    (off as () => void)();
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
    expect(parent).toHaveBeenCalledTimes(1);
    document.body.removeEventListener('keydown', parent);
    el.remove();
  });
});

describe('restoreFocus', () => {
  const button = (): HTMLButtonElement => {
    const el = document.createElement('button');
    document.body.append(el);
    return el;
  };

  it('gives focus back when it was lost to the body', () => {
    const opener = button();
    opener.focus();
    const back = restoreFocus();
    (document.activeElement as HTMLElement).blur();
    back();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('gives focus back when it is still inside the layer being closed', () => {
    const opener = button();
    const card = document.createElement('div');
    const inner = document.createElement('button');
    card.append(inner);
    document.body.append(card);
    opener.focus();
    const back = restoreFocus();
    inner.focus();
    back(card);
    expect(document.activeElement).toBe(opener);
    opener.remove();
    card.remove();
  });

  it('leaves a focus that moved on purpose, and an opener that is gone', () => {
    const opener = button();
    const other = button();
    opener.focus();
    const back = restoreFocus();
    other.focus();
    back();
    expect(document.activeElement).toBe(other);
    const gone = button();
    gone.focus();
    const backToGone = restoreFocus();
    gone.remove();
    expect(() => backToGone()).not.toThrow();
    expect(document.activeElement).toBe(document.body);
    opener.remove();
    other.remove();
  });
});
