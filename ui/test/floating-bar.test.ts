import { describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { UiPrefsStore } from '../src/lib/host';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';
import ShellHarness from './fixtures/ShellHarness.svelte';

const IDLE_WAIT = { timeout: 4000, interval: 50 };

async function floatingShell(options: FakeOptions = { tiles: 1 }) {
  const prefs: UiPrefsStore = { read: () => ({ barMode: 'float' }), write: () => undefined };
  const session = fakeSession(options);
  const screen = await render(ShellHarness, { session, surfaces: fakeSurfaces(['clip-0']), prefs });
  const host = screen.container.querySelector<HTMLElement>('[data-bar-host]')!;
  return { session, screen, host };
}

const shown = (host: HTMLElement): boolean => getComputedStyle(host).opacity !== '0';

/** Parks the real pointer over the video, away from the bar. */
async function pointAtVideo(): Promise<void> {
  await userEvent.hover(page.getByRole('main', { name: 'Video' }), { position: { x: 40, y: 40 } });
}

describe('Floating bar auto-hide', () => {
  it('shows when it starts floating and hides by itself without any pointer move', async () => {
    const { host } = await floatingShell();
    expect(host.dataset['barMode']).toBe('float');
    expect(shown(host)).toBe(true);
    await expect.poll(() => shown(host), IDLE_WAIT).toBe(false);
  });

  it('hides in fullscreen with the bar docked, also while playing', async () => {
    const session = fakeSession({ tiles: 1 });
    const screen = await render(ShellHarness, { session, surfaces: fakeSurfaces(['clip-0']) });
    const host = screen.container.querySelector<HTMLElement>('[data-bar-host]')!;
    session.apply({ type: 'play' });
    session.handleHostEvent({ type: 'fullscreen', active: true });
    await expect.poll(() => host.dataset['barMode'], IDLE_WAIT).toBe('float');
    await expect.poll(() => shown(host), IDLE_WAIT).toBe(false);
  });

  it('a bar button the mouse clicked does not pin the bar once a key is pressed', async () => {
    const { host } = await floatingShell();
    await page.getByRole('button', { name: 'Next frame' }).click();
    await pointAtVideo();
    await userEvent.keyboard('q');
    await expect.poll(() => shown(host), IDLE_WAIT).toBe(false);
  });

  it('stays while the keyboard focus is in it', async () => {
    const { host } = await floatingShell();
    await pointAtVideo();
    page.getByRole('button', { name: 'Next frame' }).element().focus();
    await userEvent.keyboard('{Tab}');
    await new Promise((resolve) => setTimeout(resolve, 2800));
    expect(host.contains(document.activeElement)).toBe(true);
    expect(shown(host)).toBe(true);
  });

  it('stays while the pointer rests on it, and while one of its popovers is open', async () => {
    const { host } = await floatingShell();
    await userEvent.hover(page.getByRole('button', { name: 'Next frame' }));
    await new Promise((resolve) => setTimeout(resolve, 2800));
    expect(shown(host)).toBe(true);

    await page.getByRole('button', { name: 'Playback speed' }).click();
    await pointAtVideo();
    await new Promise((resolve) => setTimeout(resolve, 2800));
    expect(shown(host)).toBe(true);
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => shown(host), IDLE_WAIT).toBe(false);
  });
});
