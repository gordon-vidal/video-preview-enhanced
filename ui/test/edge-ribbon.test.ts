import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { fakeFolder } from './fixtures/fakeFolder';
import { fakeSession } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';
import ShellHarness from './fixtures/ShellHarness.svelte';

async function mountShell(height: 400 | 600 = 600) {
  const session = fakeSession({ folderRail: true });
  session.execute({ type: 'toggleRail' });
  session.commands.length = 0;
  const screen = await render(ShellHarness, { session, surfaces: fakeSurfaces(['clip-0']), folder: fakeFolder(), height });
  await tick();
  const shell = screen.container.querySelector<HTMLElement>('[data-player-shell]')!;
  const main = screen.container.querySelector<HTMLElement>('main')!;
  const ribbon = (dir: 'open' | 'close') => screen.container.querySelector<HTMLElement>(`[data-edge-ribbon="${dir}"]`);
  return { session, screen, shell, main, ribbon };
}

const move = (el: HTMLElement, clientX: number, clientY: number): void => {
  el.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY, bubbles: true, pointerType: 'mouse' }));
};

describe('Sidebar edge ribbon', () => {
  beforeEach(async () => { await page.viewport(1000, 700); });
  afterEach(async () => { await page.viewport(1024, 768); });

  it('is a half-ellipse whose height is a share of the stage, clamped to 124–220 px, with an 18px chevron inside', async () => {
    for (const height of [400, 600] as const) {
      const { main, ribbon, screen } = await mountShell(height);
      const open = ribbon('open')!;
      const box = open.getBoundingClientRect();
      const expected = Math.min(220, Math.max(124, main.clientHeight * 0.32));
      expect(box.height).toBeCloseTo(expected, 0);
      expect(box.width).toBeCloseTo(Math.min(36, Math.max(26, expected / 6)), 0);
      const chevron = open.querySelector('svg')!.getBoundingClientRect();
      expect(chevron.width).toBeCloseTo(18, 0);
      const style = getComputedStyle(open);
      expect(style.borderTopLeftRadius).toBe('0px');
      expect(style.borderTopRightRadius).toMatch(/%/);
      expect(style.borderBottomRightRadius).toMatch(/%/);
      const mainBox = main.getBoundingClientRect();
      expect(box.left).toBeCloseTo(mainBox.left, 0);
      expect(box.top + box.height / 2).toBeCloseTo(mainBox.top + mainBox.height / 2, 0);
      const glyph = open.querySelector('svg')!.getBoundingClientRect();
      expect(glyph.left).toBeGreaterThanOrEqual(box.left - 0.5);
      expect(glyph.right).toBeLessThanOrEqual(box.right + 0.5);
      expect(glyph.top).toBeGreaterThanOrEqual(box.top - 0.5);
      expect(glyph.bottom).toBeLessThanOrEqual(box.bottom + 0.5);
      expect(box.width).toBeGreaterThanOrEqual(26);
      expect(box.width).toBeLessThanOrEqual(36);
      screen.unmount();
    }
  });

  it('hides while idle, dims on activity and highlights near the left edge; focus still reveals it', async () => {
    const { shell, ribbon } = await mountShell();
    const open = ribbon('open')!;
    expect(open.dataset['ribbonState']).toBe('hidden');
    expect(getComputedStyle(open).pointerEvents).toBe('none');
    const box = shell.getBoundingClientRect();
    move(shell, box.left + 400, box.top + 200);
    await tick();
    expect(open.dataset['ribbonState']).toBe('dim');
    expect(getComputedStyle(open).pointerEvents).toBe('auto');
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(Number(getComputedStyle(open).opacity)).toBeCloseTo(0.8, 1);
    move(shell, box.left + 170, box.top + 200);
    await tick();
    expect(open.dataset['ribbonState']).toBe('near');
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(getComputedStyle(open).opacity).toBe('1');
    move(shell, box.left + 20, box.top + 200);
    await tick();
    expect(open.dataset['ribbonState']).toBe('near');
    shell.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false }));
    await tick();
    expect(open.dataset['ribbonState']).toBe('hidden');
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(getComputedStyle(open).opacity).toBe('0');
    open.focus();
    await tick();
    expect(open.matches(':focus-visible')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(getComputedStyle(open).opacity).toBe('1');
    expect(open.getAttribute('aria-label')).toBe('Open tools and folder sidebar');
  });

  it('opens the sidebar and the collapse ribbon sits at the exact same height and centre', async () => {
    const { session, shell, ribbon } = await mountShell();
    const box = shell.getBoundingClientRect();
    move(shell, box.left + 20, box.top + 200);
    await tick();
    const closed = ribbon('open')!.getBoundingClientRect();
    ribbon('open')!.click();
    expect(session.commands).toEqual([{ type: 'toggleRail' }]);
    await tick();
    expect(ribbon('open')).toBeNull();
    const collapse = ribbon('close')!;
    const rail = document.querySelector<HTMLElement>('[data-folder-rail]')!.getBoundingClientRect();
    const opened = collapse.getBoundingClientRect();
    expect(opened.top).toBeCloseTo(closed.top, 0);
    expect(opened.height).toBeCloseTo(closed.height, 0);
    expect(Math.abs(opened.left - rail.right)).toBeLessThanOrEqual(1);
    collapse.click();
    expect(session.commands).toEqual([{ type: 'toggleRail' }, { type: 'toggleRail' }]);
  });
});
