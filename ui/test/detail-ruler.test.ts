import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { render } from 'vitest-browser-svelte';
import type { PlaybackClockSnapshot } from '../src/lib/clock';
import DetailRuler from '../src/precision/DetailRuler.svelte';
import PrecisionNav from '../src/precision/PrecisionNav.svelte';
import { clockAt, fakeSession } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';
import ShellHarness from './fixtures/ShellHarness.svelte';

const settle = async (): Promise<void> => {
  await tick();
  await tick();
};

function pointer(el: Element, type: string, clientX: number, clientY = 10): void {
  el.dispatchEvent(
    new PointerEvent(type, { pointerId: 7, button: 0, clientX, clientY, bubbles: true, cancelable: true }),
  );
}

async function mounted() {
  let watchers = 0;
  const clock = signal<PlaybackClockSnapshot>(clockAt(0), {
    watched: () => {
      watchers++;
    },
    unwatched: () => {
      watchers--;
    },
  });
  const session = fakeSession({ tiles: 1 });
  const screen = await render(DetailRuler, { session, clock });
  await settle();
  const root = screen.container.querySelector<HTMLElement>('[data-detail-ruler]')!;
  return { session, screen, root, watchers: () => watchers };
}

describe('detail ruler', () => {
  it.each(['ruler', 'resize handle'])(
    'unmounted mid-drag on the %s, it lets go of the clock and its pointer',
    async (part) => {
      const { session, screen, root, watchers } = await mounted();
      expect(watchers()).toBe(1);
      const el = root.querySelector<HTMLElement>(part === 'ruler' ? '[data-ruler-track]' : '[data-ruler-resize]')!;
      pointer(el, 'pointerdown', 300, 300);
      pointer(el, 'pointermove', 200, 260);
      await settle();
      const heard = session.commands.length;
      screen.unmount();
      await settle();
      pointer(el, 'pointermove', 100, 200);
      pointer(el, 'pointerup', 100, 200);
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
      await settle();
      expect(watchers()).toBe(0);
      expect(session.commands.length).toBe(heard);
      expect(document.querySelector('[data-detail-ruler]')).toBeNull();
    },
  );

  it('the shell shows it only where the platform offers it', async () => {
    for (const detailRuler of [false, true]) {
      const screen = await render(ShellHarness, {
        session: fakeSession({ tiles: 1, detailRuler }),
        surfaces: fakeSurfaces(['clip-0']),
      });
      await settle();
      expect(screen.container.querySelectorAll('[data-detail-ruler]').length).toBe(detailRuler ? 1 : 0);
      screen.unmount();
    }
  });

  it('the position field keeps every key from the player, seeks on Enter only, and Escape restores it', async () => {
    const { session, root, screen } = await mounted();
    const input = root.parentElement!.querySelector<HTMLInputElement>('[data-position-input]')!;
    const heard: string[] = [];
    const listen = (e: KeyboardEvent): void => {
      heard.push(e.key);
    };
    window.addEventListener('keydown', listen);
    const key = (k: string): void => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    };
    input.focus();
    for (const k of [' ', 'm', 'i', 'ArrowLeft', 'Escape']) key(k);
    input.value = 'garbage';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    key('Enter');
    await settle();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(session.commands).toEqual([]);
    key('Escape');
    await settle();
    expect([input.value, input.getAttribute('aria-invalid')]).toEqual(['0:00.000', null]);
    input.value = '#45';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    key('Enter');
    await settle();
    window.removeEventListener('keydown', listen);
    expect(heard).toEqual([]);
    expect(session.commands).toEqual([{ type: 'seekFrame', frame: 45 }]);
    screen.unmount();
  });

  it('with no frame rate it says the timing is unknown and offers no jump or edit', async () => {
    const seeks: number[] = [];
    const screen = await render(PrecisionNav, {
      timing: { fps: 0, maxFrame: 119 },
      frame: 0,
      unit: 'time',
      jump: '1s',
      canUndo: false,
      onJump: () => {},
      onSeek: (f: number) => seeks.push(f),
      onUndo: () => {},
    });
    await settle();
    const nav = screen.container.querySelector<HTMLElement>('[data-precision-nav]')!;
    const input = nav.querySelector<HTMLInputElement>('[data-position-input]')!;
    expect([input.value, input.disabled]).toEqual(['Timing unknown', true]);
    for (const name of ['Jump back', 'Jump forward', 'Undo seek']) {
      expect(nav.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!.disabled).toBe(true);
    }
    expect(seeks).toEqual([]);
    screen.unmount();
  });
});
