import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { claimModal, ownsPlayerKey, ownsPlayerWheel } from '../src/lib/inputRouter';
import { claimEscape } from '../src/lib/keys';
import OverlayRoot from '../src/primitives/OverlayRoot.svelte';
import { bindPlayerKeys } from './fixtures/keyRouting';

describe('InputRouter opt-in predicates and OverlayRoot guard', () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it('ownsPlayerKey blocks Space/Enter on raw interactive controls and allows unrelated hotkeys', () => {
    const btn = document.createElement('button');
    document.body.append(btn);
    cleanups.push(() => btn.remove());

    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true });
    Object.defineProperty(space, 'target', { value: btn });
    expect(ownsPlayerKey(space)).toBe(true);

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    Object.defineProperty(enter, 'target', { value: btn });
    expect(ownsPlayerKey(enter)).toBe(true);

    const mute = new KeyboardEvent('keydown', { key: 'm', bubbles: true });
    Object.defineProperty(mute, 'target', { value: btn });
    expect(ownsPlayerKey(mute)).toBe(false);

    const slider = document.createElement('div');
    slider.setAttribute('role', 'slider');
    document.body.append(slider);
    cleanups.push(() => slider.remove());

    const plainArrow = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true });
    Object.defineProperty(plainArrow, 'target', { value: slider });
    expect(ownsPlayerKey(plainArrow)).toBe(true);

    const shiftArrow = new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true });
    Object.defineProperty(shiftArrow, 'target', { value: slider });
    expect(ownsPlayerKey(shiftArrow)).toBe(false);
  });

  it('ownsPlayerKey blocks all non-Escape keys inside text inputs', () => {
    const input = document.createElement('input');
    document.body.append(input);
    cleanups.push(() => input.remove());

    const mute = new KeyboardEvent('keydown', { key: 'm', bubbles: true });
    Object.defineProperty(mute, 'target', { value: input });
    expect(ownsPlayerKey(mute)).toBe(true);

    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(esc, 'target', { value: input });
    expect(ownsPlayerKey(esc)).toBe(false);

    cleanups.push(claimEscape(window, () => {}));
    expect(ownsPlayerKey(esc)).toBe(true);
  });

  it.each([
    ['textarea', {}, ' '],
    ['select', {}, 'ArrowDown'],
    ['div', { contenteditable: 'true' }, 'k'],
    ['input', { type: 'checkbox' }, ' '],
    ['input', { type: 'radio' }, ' '],
    ['input', { type: 'range' }, 'ArrowLeft'],
    ['div', { role: 'menuitemradio' }, ' '],
  ] as const)('ownsPlayerKey keeps the key inside %s %o', (tag, attributes, key) => {
    const el = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
    document.body.append(el);
    cleanups.push(() => el.remove());

    const event = new KeyboardEvent('keydown', { key, bubbles: true });
    Object.defineProperty(event, 'target', { value: el });
    expect(ownsPlayerKey(event)).toBe(true);
  });

  it('ownsPlayerKey leaves keys sent to the document to the player', () => {
    const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true });
    Object.defineProperty(event, 'target', { value: document });
    expect(ownsPlayerKey(event)).toBe(false);
  });

  it('ownsPlayerWheel blocks Ctrl/Meta pinch and panel/dialog/rail wheel surfaces', () => {
    const plain = document.createElement('div');
    const panel = document.createElement('div');
    panel.setAttribute('data-vpe-panel', '');
    document.body.append(plain, panel);
    cleanups.push(() => {
      plain.remove();
      panel.remove();
    });

    const stageWheel = new WheelEvent('wheel', { deltaY: 100 });
    Object.defineProperty(stageWheel, 'target', { value: plain });
    expect(ownsPlayerWheel(stageWheel)).toBe(false);

    const pinchWheel = new WheelEvent('wheel', { deltaY: 100, ctrlKey: true });
    Object.defineProperty(pinchWheel, 'target', { value: plain });
    expect(ownsPlayerWheel(pinchWheel)).toBe(true);

    const panelWheel = new WheelEvent('wheel', { deltaY: 100 });
    Object.defineProperty(panelWheel, 'target', { value: panel });
    expect(ownsPlayerWheel(panelWheel)).toBe(true);
  });

  it('claimModal blocks global hotkeys even when focus is on body and closes on toggleKey', async () => {
    const onClose = vi.fn();
    const box = document.createElement('div');
    box.tabIndex = -1;
    document.body.append(box);
    cleanups.push(() => box.remove());

    const keys = bindPlayerKeys();
    cleanups.push(() => keys.dispose());
    const release = claimModal(window, { container: () => box, onClose, toggleKey: '?' });
    cleanups.push(release);

    document.body.focus();
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual([]);

    await userEvent.keyboard('?');
    expect(onClose).toHaveBeenCalledTimes(1);

    release();
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual(['mute']);
  });

  it('OverlayRoot automatically guards raw buttons without per-widget keepKeysLocal', async () => {
    const keys = bindPlayerKeys();
    cleanups.push(() => keys.dispose());

    const screen = await render(OverlayRoot, {
      children: (() => {}) as unknown as import('svelte').Snippet,
    });
    const root = screen.container.querySelector('[data-vpe-overlay-root]') as HTMLElement;
    const rawButton = document.createElement('button');
    rawButton.textContent = 'Plain';
    root.append(rawButton);

    rawButton.focus();
    await userEvent.keyboard('{Space}{Enter}');
    expect(keys.dispatched).toEqual([]);

    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual(['mute']);
  });
});
