import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { MountLifetime } from '../../media/ui/ViewShell';
import type { PageViewContext } from '../src/lib/clock';
import { createSvelteMount, mountSvelte } from '../src/mount';
import { fakeFolder } from './fixtures/fakeFolder';
import { fakeMediaInfo } from './fixtures/fakeInspection';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';
import type { IPagePlatform } from '../../media/session/contracts';

type Listen = [
  target: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  capture: boolean,
];

/** Timeouts and intervals set after it started and neither run nor cleared. */
function trackTimers() {
  const pending = new Set<number>();
  const { setTimeout: set, clearTimeout: clear, setInterval: every, clearInterval: stop } = window;
  window.setTimeout = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
    const id = set(
      (...a: unknown[]) => {
        pending.delete(id);
        if (typeof handler === 'function') handler(...a);
      },
      ms,
      ...args,
    );
    pending.add(id);
    return id;
  }) as typeof window.setTimeout;
  window.clearTimeout = ((id?: number) => {
    if (id !== undefined) pending.delete(id);
    clear(id);
  }) as typeof window.clearTimeout;
  window.setInterval = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
    const id = every(handler, ms, ...args);
    pending.add(id);
    return id;
  }) as typeof window.setInterval;
  window.clearInterval = ((id?: number) => {
    if (id !== undefined) pending.delete(id);
    stop(id);
  }) as typeof window.clearInterval;
  return {
    pending: () => pending.size,
    restore: () =>
      Object.assign(window, { setTimeout: set, clearTimeout: clear, setInterval: every, clearInterval: stop }),
  };
}

/** Live listeners on window, document and the mount root, added after it started. */
function trackListeners(watched: readonly EventTarget[]) {
  const live: Listen[] = [];
  const proto = EventTarget.prototype;
  const add = proto.addEventListener;
  const remove = proto.removeEventListener;
  const capture = (o: boolean | AddEventListenerOptions | EventListenerOptions | undefined): boolean =>
    typeof o === 'boolean' ? o : !!o?.capture;
  const drop = (entry: Omit<Listen, never>): void => {
    const at = live.findIndex((l) => l[0] === entry[0] && l[1] === entry[1] && l[2] === entry[2] && l[3] === entry[3]);
    if (at >= 0) live.splice(at, 1);
  };
  proto.addEventListener = function (this: EventTarget, type, listener, options) {
    if (watched.includes(this)) {
      const entry: Listen = [this, type, listener, capture(options)];
      live.push(entry);
      if (typeof options === 'object' && options.signal) options.signal.addEventListener('abort', () => drop(entry));
    }
    return add.call(this, type, listener, options);
  };
  proto.removeEventListener = function (this: EventTarget, type, listener, options) {
    if (watched.includes(this)) drop([this, type, listener, capture(options)]);
    return remove.call(this, type, listener, options);
  };
  return {
    live: () =>
      live.map(
        ([target, type]) => `${target === window ? 'window' : target === document ? 'document' : 'root'}:${type}`,
      ),
    restore: () => {
      proto.addEventListener = add;
      proto.removeEventListener = remove;
    },
  };
}

describe('mountSvelte', () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement('div');
    root.className = 'vpe-theme-vscode-dark h-[360px] w-[640px]';
    document.body.append(root);
  });

  afterEach(() => root.remove());

  function context(options: FakeOptions = {}) {
    const session = fakeSession(options);
    const sessionDispose = vi.spyOn(session, 'dispose');
    const platformDispose = vi.fn();
    const reportTileSize = vi.fn<IPagePlatform['reportTileSize']>();
    const platform = { dispose: platformDispose, reportTileSize } as unknown as IPagePlatform;
    const surfaces = fakeSurfaces(['clip-0', 'clip-1']);
    const scope = new MountLifetime({
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    });
    const ctx: PageViewContext = { root, session, platform, surfaces, scope };
    return { ctx, session, sessionDispose, platformDispose, reportTileSize, surfaces, scope };
  }

  const escapeIsClaimed = (): boolean => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('mounts the whole player: stage canvases, bar, panels and messages', async () => {
    const { ctx, surfaces } = context({ tiles: 2, layout: 'grid', panel: 'settings', toast: 'Loop on' });
    const handle = mountSvelte(ctx);
    await expect.element(page.getByRole('dialog', { name: 'Player settings' })).toBeVisible();
    expect(root.querySelector('[data-player-bar]')).not.toBeNull();
    expect(root.querySelector('[data-stage="grid"]')).not.toBeNull();
    expect([...root.querySelectorAll('canvas')]).toEqual([surfaces.canvasOf('clip-0'), surfaces.canvasOf('clip-1')]);
    expect(root.querySelector('[data-toast]')?.textContent).toContain('Loop on');
    expect(root.querySelector('[data-vpe-overlay-root]')).not.toBeNull();
    const stage = root.querySelector('[data-stage]')!.getBoundingClientRect();
    const bar = root.querySelector('[data-player-bar]')!.getBoundingClientRect();
    expect(stage.bottom).toBeLessThanOrEqual(bar.top + 0.5);
    expect(stage.height).toBeGreaterThan(200);
    handle.dispose();
  });

  it('dispose() empties the root, releases Escape and every listener, and leaves session and platform alone', async () => {
    const tracker = trackListeners([window, document, root]);
    const timers = trackTimers();
    try {
      const { ctx, session, sessionDispose, platformDispose, surfaces } = context({
        tiles: 2,
        layout: 'grid',
        panel: 'settings',
      });
      const handle = mountSvelte(ctx);
      await expect.element(page.getByRole('dialog', { name: 'Player settings' })).toBeVisible();
      expect(escapeIsClaimed()).toBe(true);
      expect(session.commands).toEqual([{ type: 'closePanel' }]);
      session.apply({ type: 'openPanel', panel: 'settings' });
      await expect.element(page.getByRole('dialog', { name: 'Player settings' })).toBeVisible();
      expect(tracker.live().length).toBeGreaterThan(0);

      handle.dispose();
      expect(root.childNodes).toHaveLength(0);
      expect(surfaces.canvasOf('clip-0')!.isConnected).toBe(false);
      expect(tracker.live()).toEqual([]);
      expect(timers.pending()).toBe(0);
      expect(escapeIsClaimed()).toBe(false);
      handle.dispose();
      expect(root.childNodes).toHaveLength(0);
      expect(sessionDispose).not.toHaveBeenCalled();
      expect(platformDispose).not.toHaveBeenCalled();

      const before = session.commands.length;
      session.handleHostEvent({ type: 'toast', text: 'after', ms: 1000 });
      session.apply({ type: 'setSplit', ratio: 0.3 });
      expect(root.childNodes).toHaveLength(0);
      expect(session.commands).toHaveLength(before);
    } finally {
      tracker.restore();
      timers.restore();
    }
  });

  it('unmounts when the mount scope ends, and a later dispose() is a no-op', async () => {
    const { ctx, scope, sessionDispose, platformDispose } = context({ tiles: 1, panel: 'settings' });
    const handle = mountSvelte(ctx);
    await expect.element(page.getByRole('dialog', { name: 'Player settings' })).toBeVisible();
    expect(root.childNodes.length).toBeGreaterThan(0);
    scope.dispose();
    expect(root.childNodes).toHaveLength(0);
    expect(escapeIsClaimed()).toBe(false);
    expect(() => handle.dispose()).not.toThrow();
    expect(sessionDispose).not.toHaveBeenCalled();
    expect(platformDispose).not.toHaveBeenCalled();
  });

  it('createSvelteMount wires a folder into the rail and keeps the PageViewMount shape', async () => {
    const folder = fakeFolder();
    const mountWithFolder = createSvelteMount({ folder });
    const { ctx } = context({ tiles: 1, folderRail: true });
    const handle = mountWithFolder(ctx);
    const city = page.getByRole('option', { name: /city\.mkv/ });
    await expect.element(city).toBeVisible();
    expect(page.getByRole('option').elements()).toHaveLength(4);
    await city.click();
    expect(folder.opened).toEqual(['v2']);
    handle.dispose();
    expect(root.childNodes).toHaveLength(0);
  });

  it('reports tile sizes to the platform on resize, and stops observing on dispose()', async () => {
    const observers: { disconnected: boolean }[] = [];
    const Native = window.ResizeObserver;
    window.ResizeObserver = class extends Native {
      readonly #record = { disconnected: false };
      constructor(callback: ResizeObserverCallback) {
        super(callback);
        observers.push(this.#record);
      }
      override disconnect(): void {
        this.#record.disconnected = true;
        super.disconnect();
      }
    };
    try {
      const { ctx, reportTileSize } = context({ tiles: 2, layout: 'grid' });
      const handle = mountSvelte(ctx);
      await vi.waitFor(() => expect(reportTileSize).toHaveBeenCalled());
      const [read, fast] = reportTileSize.mock.lastCall!;
      expect(fast).toBe(true);
      const dpr = window.devicePixelRatio || 1;
      const tile = root.querySelector('[data-tile="clip-0"]')!.getBoundingClientRect();
      expect(read()).toEqual({
        w: Math.round(tile.width * dpr),
        h: Math.round(tile.height * dpr),
        n: 2,
        layout: 'grid',
        zoom: 1,
        rate: 1,
        actual: false,
        tiles: [
          { clipId: 'clip-0', w: Math.round(tile.width * dpr), h: Math.round(tile.height * dpr) },
          expect.objectContaining({ clipId: 'clip-1' }),
        ],
      });

      reportTileSize.mockClear();
      root.style.width = '500px';
      await vi.waitFor(() => expect(reportTileSize).toHaveBeenCalled());
      const narrower = reportTileSize.mock.lastCall![0]();
      expect(narrower!.w).toBeLessThan(Math.round(tile.width * dpr));

      expect(observers.length).toBeGreaterThan(0);
      handle.dispose();
      expect(observers.every((o) => o.disconnected)).toBe(true);
      reportTileSize.mockClear();
      root.style.width = '400px';
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(reportTileSize).not.toHaveBeenCalled();
    } finally {
      window.ResizeObserver = Native;
      root.style.width = '';
    }
  });

  it('can mount again into the same root after a dispose', async () => {
    const first = context({ tiles: 1 });
    mountSvelte(first.ctx).dispose();
    const second = context({ tiles: 2, layout: 'grid' });
    const handle = mountSvelte(second.ctx);
    await expect.element(page.getByRole('button', { name: 'Remove B from compare' })).toBeVisible();
    expect(root.querySelectorAll('[data-player-bar]')).toHaveLength(1);
    handle.dispose();
    expect(root.childNodes).toHaveLength(0);
  });

  it('reports fresh tile sizes on Spotlight hero switch and canvas aspect-ratio change', async () => {
    const { ctx, session, surfaces, reportTileSize } = context({ tiles: 3, layout: 'grid' });
    const handle = mountSvelte(ctx);
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
    await tick();
    const before = reportTileSize.mock.lastCall![0]()!;
    const bBefore = before.tiles!.find((t) => t.clipId === 'clip-1')!.h;

    reportTileSize.mockClear();
    session.execute({ type: 'toggleEnlarge', clipId: 'clip-1' });
    await tick();
    expect(reportTileSize).toHaveBeenCalled();
    const bAfter = reportTileSize.mock.lastCall![0]()!.tiles!.find((t) => t.clipId === 'clip-1')!.h;
    expect(bAfter).toBeGreaterThan(bBefore);

    session.setTiles(1);
    await tick();
    const c = surfaces.canvasOf('clip-0')!;
    c.width = 160;
    c.height = 90;
    await expect
      .poll(() => {
        const r = reportTileSize.mock.lastCall![0]()!;
        return r.w > r.h;
      })
      .toBe(true);
    reportTileSize.mockClear();
    c.width = 90;
    c.height = 160;
    await expect.poll(() => reportTileSize.mock.calls.length).toBeGreaterThan(0);
    const portrait = reportTileSize.mock.lastCall![0]()!;
    expect(portrait.h).toBeGreaterThan(portrait.w);
    handle.dispose();
  });

  it('keeps signal-backed Inspect rows live: a tool turned on elsewhere shows on the open sidebar', async () => {
    const run = vi.fn();
    const tools = signal([{ id: 'scopes', label: 'Scopes', shortcut: 'W', active: false, run }]);
    const { ctx } = context({ tiles: 1, folderRail: true });
    const handle = createSvelteMount({ folder: fakeFolder(), extraTools: tools })(ctx);
    await page.getByRole('tab', { name: 'Tools' }).click();
    const row = page.getByRole('tabpanel', { name: 'Tools' }).getByRole('button', { name: /^Scopes/ });
    await expect.element(row).toBeVisible();
    expect(row.element().className).not.toContain('border-bd-active');
    tools.value = [{ ...tools.value[0]!, active: true }];
    await tick();
    expect(row.element().className).toContain('border-bd-active');
    await row.click();
    expect(run).toHaveBeenCalledOnce();
    handle.dispose();
  });

  it('leaves the I key to the page: the shell alone never opens Media info from a key', async () => {
    const { ctx } = context({ tiles: 1 });
    const handle = createSvelteMount({ mediaInfo: fakeMediaInfo() })(ctx);
    await expect.element(page.getByRole('button', { name: 'Open tools and folder sidebar' })).toBeInTheDocument();
    for (const repeat of [false, true, true]) {
      const event = new KeyboardEvent('keydown', { key: 'i', repeat, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented, 'the page hotkeys decide I').toBe(false);
    }
    await tick();
    expect(page.getByRole('tabpanel', { name: 'Tools' }).query()).toBeNull();
    handle.dispose();
  });

  it('showMediaInfo() opens the sidebar on Media info, toggles it, and answers false without Media info or once disposed', async () => {
    const { ctx } = context({ tiles: 1 });
    const handle = createSvelteMount({ mediaInfo: fakeMediaInfo() })(ctx);
    expect(handle.showMediaInfo?.()).toBe(true);
    const tools = page.getByRole('tabpanel', { name: 'Tools' });
    await expect.element(tools.getByRole('button', { name: /Media info/ })).toHaveAttribute('aria-expanded', 'true');
    expect(handle.showMediaInfo?.()).toBe(true);
    await expect.poll(() => tools.query()).toBeNull();
    handle.dispose();
    expect(handle.showMediaInfo?.()).toBe(false);
    expect(root.childNodes).toHaveLength(0);

    const bare = createSvelteMount()(context({ tiles: 1 }).ctx);
    expect(bare.showMediaInfo?.()).toBe(false);
    await tick();
    expect(page.getByRole('tabpanel', { name: 'Tools' }).query()).toBeNull();
    bare.dispose();
  });

  it('forwards custom shortcut jump intervals through createSvelteMount', async () => {
    const { ctx, session } = context({ tiles: 1 });
    const handle = createSvelteMount({ jump: { arrow: 10, shift: 'frame', ctrl: 30 } })(ctx);
    session.apply({ type: 'toggleShortcuts' });
    await tick();
    const text = page.getByRole('dialog', { name: 'Keyboard shortcuts' }).element().textContent!;
    expect(text).toContain('Back / forward 10 s');
    expect(text).toContain('Back / forward 30 s');
    handle.dispose();
  });
});
