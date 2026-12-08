import { tick } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-svelte';
import ShellHarness from './fixtures/ShellHarness.svelte';
import { fakeSession } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';

async function mount() {
  const session = fakeSession({ tiles: 1 });
  const screen = await render(ShellHarness, { session, surfaces: fakeSurfaces(['clip-0']) });
  const osd = () => screen.container.querySelector<HTMLElement>('[data-playback-osd]');
  return { session, screen, osd };
}

describe('PlaybackOsd', () => {
  it('stays hidden on the initial mount', async () => {
    const { osd } = await mount();
    await tick();
    expect(osd()).toBeNull();
  });

  it('shows Play on paused → playing and hides itself, without taking pointer input', async () => {
    const { session, osd } = await mount();
    session.apply({ type: 'play' });
    await tick();
    const el = osd()!;
    expect(el.dataset['playbackOsd']).toBe('play');
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(getComputedStyle(el).pointerEvents).toBe('none');
    await vi.waitFor(() => expect(osd()).toBeNull(), { timeout: 2000 });
  });

  it('shows Pause on playing → paused', async () => {
    const { session, osd } = await mount();
    session.apply({ type: 'play' });
    await tick();
    session.apply({ type: 'pause' });
    await tick();
    expect(osd()!.dataset['playbackOsd']).toBe('pause');
  });

  it('replaces the icon cleanly on a rapid toggle and restarts the animation', async () => {
    const { session, osd } = await mount();
    session.apply({ type: 'play' });
    await tick();
    const first = osd()!;
    session.apply({ type: 'pause' });
    await tick();
    session.apply({ type: 'play' });
    await tick();
    expect(osd()!.dataset['playbackOsd']).toBe('play');
    expect(osd()).not.toBe(first);
    expect(document.querySelectorAll('[data-playback-osd]')).toHaveLength(1);
    await vi.waitFor(() => expect(osd()).toBeNull(), { timeout: 2000 });
  });

  it('tears down while visible without a late timer touching the page', async () => {
    const { session, screen, osd } = await mount();
    session.apply({ type: 'play' });
    await tick();
    expect(osd()).not.toBeNull();
    const clears = vi.spyOn(globalThis, 'clearTimeout');
    screen.unmount();
    expect(clears).toHaveBeenCalled();
    clears.mockRestore();
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(document.querySelector('[data-playback-osd]')).toBeNull();
  });
});
