import { afterEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import Workbench from '../src/workbench/Workbench.svelte';

/** A short fingerprint of what the stage canvas shows now. */
function picture(root: HTMLElement): string {
  let best: HTMLCanvasElement | null = null;
  for (const c of root.querySelectorAll('canvas')) if (!best || c.width * c.height > best.width * best.height) best = c;
  const data = best!.getContext('2d')!.getImageData(0, 0, best!.width, best!.height).data;
  let h = 0;
  for (let i = 0; i < data.length; i += 16) h = (Math.imul(h, 31) + data[i]!) | 0;
  return h.toString(16);
}

const frames = (n: number): Promise<void> =>
  new Promise((resolve) => {
    const next = (left: number): void => {
      if (left === 0) resolve();
      else requestAnimationFrame(() => next(left - 1));
    };
    next(n);
  });

describe('Workbench transport group', () => {
  afterEach(() => {
    document.body.querySelectorAll('[data-vpe-message-stack="fallback"]').forEach((n) => n.remove());
  });

  it('plays, steps one painted picture and pauses, skips while playing and goes to the folder neighbour', async () => {
    const screen = await render(Workbench);
    const root = screen.container.querySelector<HTMLElement>('[data-vpe-overlay-root]')!;
    const bar = (): HTMLElement => root.querySelector<HTMLElement>('[data-player-bar]')!;
    const readout = bar().querySelector<HTMLButtonElement>('[data-timecode]')!;
    readout.click();
    readout.click();
    await expect.poll(() => readout.textContent?.trim()).toBe('f0 / 288');
    const frame = (): number => Number(/f(\d+)/.exec(readout.textContent ?? '')![1]);
    const log = (): string[] =>
      [...screen.getByRole('region', { name: 'Commands' }).element().querySelectorAll('li')].map(
        (li) => li.textContent ?? '',
      );
    const button = (name: string) => page.getByRole('button', { name, exact: true });

    await button('Play').click();
    await expect.poll(frame).toBeGreaterThan(3);
    await expect.element(button('Pause')).toBeVisible();

    await button('Next frame').click();
    await expect.element(button('Play')).toBeVisible();
    const paused = frame();
    await frames(3);
    const shown = picture(root);
    await frames(10);
    expect([frame(), picture(root)]).toEqual([paused, shown]);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Next frame');

    await button('Next frame').click();
    await expect.poll(frame).toBe(paused + 1);
    await frames(3);
    const stepped = picture(root);
    expect(stepped).not.toBe(shown);
    await frames(10);
    expect([frame(), picture(root), button('Play').query()]).toEqual([paused + 1, stepped, expect.anything()]);

    await button('Previous frame').click();
    await expect.poll(frame).toBe(paused);

    const badge = (): HTMLButtonElement => bar().querySelector<HTMLButtonElement>('[data-step-badge]')!;
    badge().click();
    await expect.poll(() => badge().textContent?.trim()).toBe('5f');
    badge().click();
    await expect.poll(() => badge().textContent?.trim()).toBe('1s');
    await button('Play').click();
    await expect.element(button('Pause')).toBeVisible();
    const before = frame();
    await button('Forward 1 second').click();
    await expect.poll(frame).toBeGreaterThanOrEqual(before + 24);
    await expect.element(button('Pause')).toBeVisible();
    await button('Pause').click();

    await userEvent.click(button('Forward 1 second'), { button: 'right' });
    await expect.poll(log).toContain('{"type":"nextInFolder","direction":1}');
    screen.unmount();
  });
});
