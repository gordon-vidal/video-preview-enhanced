import { tick } from 'svelte';
import { describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import FolderRail from '../src/features/FolderRail.svelte';
import type { HostActions, UiPrefsStore, UiPrefValues } from '../src/lib/host';
import { cleanUiPrefs, pageStatePrefs } from '../src/lib/prefs';
import type { SavedPage } from '../src/lib/session';
import { fakeFolder, row, type FakeFolder } from './fixtures/fakeFolder';
import { fakeSession, type FakeOptions } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';
import ShellHarness from './fixtures/ShellHarness.svelte';
import StageHarness from './fixtures/StageHarness.svelte';

function fakeActions(): HostActions & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    copyFrame: () => {
      calls.push(['copyFrame']);
    },
    saveFrame: () => {
      calls.push(['saveFrame']);
    },
    copyTimestamp: () => {
      calls.push(['copyTimestamp']);
    },
    copyTileFrame: (id) => {
      calls.push(['copyTileFrame', id]);
    },
    copyTileTime: (id) => {
      calls.push(['copyTileTime', id]);
    },
    openExtensionSettings: () => {
      calls.push(['openExtensionSettings']);
    },
  };
}

function memoryPrefs(initial: Partial<UiPrefValues> = {}) {
  const writes: Partial<UiPrefValues>[] = [];
  const store: UiPrefsStore = {
    read: () => initial,
    write: (patch) => {
      writes.push(patch);
    },
  };
  return { store, writes };
}

async function mountShell(
  options: FakeOptions,
  extra: { folder?: FakeFolder; actions?: HostActions; prefs?: UiPrefsStore } = {},
) {
  const session = fakeSession(options);
  const screen = await render(ShellHarness, { session, surfaces: fakeSurfaces(['clip-0', 'clip-1']), ...extra });
  return { session, screen };
}

const contextMenu = (el: Element, x = 100, y = 80): void => {
  const box = el.getBoundingClientRect();
  el.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + x, clientY: box.top + y }),
  );
};

describe('Stage context menus', () => {
  it('a single clip offers Copy frame, Save frame and Copy timestamp', async () => {
    const actions = fakeActions();
    const session = fakeSession({ tiles: 1 });
    const screen = await render(StageHarness, { session, surfaces: fakeSurfaces(['clip-0']), actions });
    contextMenu(screen.container.querySelector('[data-stage]')!);
    await page.getByRole('menuitem', { name: /^Copy frame/ }).click();
    contextMenu(screen.container.querySelector('[data-stage]')!);
    await page.getByRole('menuitem', { name: /^Save frame as PNG/ }).click();
    contextMenu(screen.container.querySelector('[data-stage]')!);
    await page.getByRole('menuitem', { name: /^Copy timestamp/ }).click();
    expect(actions.calls).toEqual([['copyFrame'], ['saveFrame'], ['copyTimestamp']]);
  });

  it('leaves the frame rows out when the page lends no actions', async () => {
    const screen = await render(StageHarness, {
      session: fakeSession({ tiles: 1 }),
      surfaces: fakeSurfaces(['clip-0']),
    });
    contextMenu(screen.container.querySelector('[data-stage]')!);
    await expect.element(page.getByRole('menu')).toBeVisible();
    expect(document.querySelector('[role="menuitem"][aria-label="Copy frame"]')).toBeNull();
    expect(screen.container.textContent).not.toContain('Copy frame');
  });

  it('a Compare tile offers Replace video, Copy tile frame and Copy tile time', async () => {
    const actions = fakeActions();
    const session = fakeSession({ tiles: 2, layout: 'grid' });
    const screen = await render(StageHarness, { session, surfaces: fakeSurfaces(['clip-0', 'clip-1']), actions });
    const tile = screen.container.querySelector('[data-tile="clip-1"]')!;
    contextMenu(tile);
    await page.getByRole('menuitem', { name: 'Copy tile frame' }).click();
    contextMenu(tile);
    await page.getByRole('menuitem', { name: 'Copy tile time' }).click();
    contextMenu(tile);
    await page.getByRole('menuitem', { name: 'Replace video…' }).click();
    expect(actions.calls).toEqual([
      ['copyTileFrame', 'clip-1'],
      ['copyTileTime', 'clip-1'],
    ]);
    expect(session.commands).toEqual([{ type: 'pickReplacement', clipId: 'clip-1' }]);
  });

  it('keeps the right-click from reaching the document, where the hidden legacy menu listens', async () => {
    const reached = vi.fn();
    document.addEventListener('contextmenu', reached);
    try {
      const screen = await render(StageHarness, {
        session: fakeSession({ tiles: 1 }),
        surfaces: fakeSurfaces(['clip-0']),
      });
      contextMenu(screen.container.querySelector('[data-stage]')!);
      await tick();
      expect(reached).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('contextmenu', reached);
    }
  });
});

describe('Stage cues', () => {
  it('offers a quiet "Click to unmute" while sound is blocked, and unlocks on a click without toggling play', async () => {
    const session = fakeSession({ tiles: 1, audioBlocked: true });
    await render(StageHarness, { session, surfaces: fakeSurfaces(['clip-0']) });
    await page.getByRole('button', { name: 'Click to unmute' }).click();
    expect(session.commands).toEqual([{ type: 'unlockAudio' }]);
  });

  it('has no unmute pill when sound is not blocked or the user muted it', async () => {
    const free = await render(StageHarness, { session: fakeSession({ tiles: 1 }), surfaces: fakeSurfaces(['clip-0']) });
    expect(free.container.querySelector('[data-unmute-pill]')).toBeNull();
    const muted = await render(StageHarness, {
      session: fakeSession({ tiles: 1, audioBlocked: true, muted: true }),
      surfaces: fakeSurfaces(['clip-0']),
    });
    expect(muted.container.querySelector('[data-unmute-pill]')).toBeNull();
  });

  it('shows a drop hint while a video is dragged over the stage, and ends it on leave, drop and unmount', async () => {
    const signals: AbortSignal[] = [];
    const add = window.addEventListener.bind(window);
    const spy = vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      if ((type === 'drop' || type === 'dragend') && typeof options === 'object' && options.signal)
        signals.push(options.signal);
      add(type, listener as EventListener, options);
    });
    const screen = await render(StageHarness, {
      session: fakeSession({ tiles: 1 }),
      surfaces: fakeSurfaces(['clip-0']),
    });
    spy.mockRestore();
    const stage = screen.container.querySelector<HTMLElement>('[data-stage]')!;
    const drag = (type: string, types: string[]): void => {
      const dataTransfer = new DataTransfer();
      for (const t of types) dataTransfer.setData(t, 'file:///a.mp4');
      stage.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
    };
    drag('dragenter', ['text/plain']);
    await tick();
    expect(stage.querySelector('[data-drop-hint]')).toBeNull();
    drag('dragenter', ['text/uri-list']);
    await tick();
    expect(stage.querySelector('[data-drop-hint]')).not.toBeNull();
    drag('dragleave', ['text/uri-list']);
    await tick();
    expect(stage.querySelector('[data-drop-hint]')).toBeNull();
    drag('dragenter', ['text/uri-list']);
    await tick();
    expect(stage.querySelector('[data-drop-hint]')).not.toBeNull();
    window.dispatchEvent(new DragEvent('drop', { bubbles: true }));
    await tick();
    expect(stage.querySelector('[data-drop-hint]')).toBeNull();
    drag('dragenter', ['text/uri-list']);
    await tick();
    screen.unmount();
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});

describe('Previous / next video in the folder', () => {
  it('has Previous and Next buttons in the Folder tab that go through the folder', async () => {
    const folder = fakeFolder();
    const go = vi.fn();
    const { session } = await mountShell({ tiles: 1, folderRail: true }, { folder: { ...folder, go } });
    await page.getByRole('button', { name: 'Previous video in folder' }).click();
    await page.getByRole('button', { name: 'Next video in folder' }).click();
    expect(go.mock.calls).toEqual([[-1], [1]]);
    expect(session.commands).toEqual([]);
  });

  it('falls back to the session command when the folder has no go', async () => {
    const { session } = await mountShell({ tiles: 1, folderRail: true }, { folder: fakeFolder() });
    await page.getByRole('button', { name: 'Next video in folder' }).click();
    expect(session.commands).toEqual([{ type: 'nextInFolder', direction: 1 }]);
  });

  it('right-click on a bar step button goes to the previous / next video', async () => {
    const go = vi.fn();
    const { screen } = await mountShell({ tiles: 1, folderRail: true }, { folder: { ...fakeFolder(), go } });
    const bar = screen.container.querySelector('[data-player-bar]')!;
    bar
      .querySelector('button[aria-label="Previous frame"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    bar
      .querySelector('button[aria-label="Next frame"]')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(go.mock.calls).toEqual([[-1], [1]]);
  });

  it('puts Previous, the place in the folder and Next at the foot of the Folder tab', async () => {
    const rows = [
      row('up', '..', { kind: 'up', col: null }),
      row('v1', 'a.mp4'),
      row('v2', 'b.mp4', { active: true }),
      row('d1', 'more', { kind: 'dir', col: null }),
      row('v3', 'c.mp4'),
      row('f1', 'notes.txt', { kind: 'file', col: null }),
    ];
    const onNeighbour = vi.fn();
    const screen = await render(FolderRail, {
      session: fakeSession({ tiles: 1, folderRail: true }),
      folder: fakeFolder(rows),
      showTools: true,
      onNeighbour,
    });
    const nav = screen.container.querySelector<HTMLElement>('[data-folder-nav]')!;
    const list = screen.container.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(list.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nav.querySelector('[data-folder-position]')!.textContent).toBe('2 / 3');
    await expect.element(page.getByRole('status', { name: 'Video 2 of 3 in this folder' })).toBeInTheDocument();
    const box = nav.getBoundingClientRect();
    const aside = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!.getBoundingClientRect();
    expect(aside.bottom - box.bottom).toBeLessThan(24);
    await page.getByRole('button', { name: 'Previous video in folder' }).click();
    await page.getByRole('button', { name: 'Next video in folder' }).click();
    expect(onNeighbour.mock.calls).toEqual([[-1], [1]]);
  });

  it('greys the buttons out when there is no neighbour', async () => {
    const session = fakeSession({ tiles: 1, folderRail: true });
    const onNeighbour = vi.fn();
    await render(FolderRail, { session, folder: fakeFolder(), showTools: true, onNeighbour, canNeighbour: false });
    const prev = page.getByRole('button', { name: 'Previous video in folder' });
    await expect.element(prev).toBeDisabled();
    await expect.element(page.getByRole('button', { name: 'Next video in folder' })).toBeDisabled();
  });

  it('has no such buttons without a handler', async () => {
    await render(FolderRail, {
      session: fakeSession({ tiles: 1, folderRail: true }),
      folder: fakeFolder(),
      showTools: true,
    });
    expect(document.querySelector('[aria-label="Next video in folder"]')).toBeNull();
  });
});

describe('Compare offset unit', () => {
  it('sets every tile to milliseconds, and back to frames, from the sidebar', async () => {
    const session = fakeSession({ tiles: 2, layout: 'grid', folderRail: true });
    await render(FolderRail, {
      session,
      folder: fakeFolder(),
      showTools: true,
      openSection: { tab: 'tools', tool: 'compare', seq: 1 },
    });
    await page.getByRole('radio', { name: 'ms' }).click();
    expect(session.commands).toEqual([
      { type: 'setOffsetUnit', clipId: 'clip-0', unit: 'ms' },
      { type: 'setOffsetUnit', clipId: 'clip-1', unit: 'ms' },
    ]);
    await expect.element(page.getByRole('radio', { name: 'ms' })).toHaveAttribute('aria-checked', 'true');
    session.commands.length = 0;
    await page.getByRole('radio', { name: 'Frames' }).click();
    expect(session.commands.map((c) => c.type)).toEqual(['setOffsetUnit', 'setOffsetUnit']);
  });
});

describe('Settings footer', () => {
  it('opens the extension settings from a footer row and closes the panel', async () => {
    const actions = fakeActions();
    const { session } = await mountShell({ tiles: 1, panel: 'settings' }, { actions });
    await page.getByRole('button', { name: 'Extension settings…' }).click();
    expect(actions.calls).toEqual([['openExtensionSettings']]);
    expect(session.commands).toEqual([{ type: 'closePanel' }]);
  });

  it('leaves the row out when the page cannot open its settings', async () => {
    await mountShell(
      { tiles: 1, panel: 'settings' },
      { actions: { ...fakeActions(), openExtensionSettings: undefined } },
    );
    expect(document.querySelector('[data-extension-settings]')).toBeNull();
  });
});

describe('UI preferences', () => {
  it('starts from the saved bar mode, sidebar side and dock', async () => {
    const { store } = memoryPrefs({ barMode: 'float', railSide: 'left', railDock: 'float' });
    const { screen } = await mountShell({ tiles: 1, folderRail: true }, { folder: fakeFolder(), prefs: store });
    expect(screen.container.querySelector('[data-bar-host]')!.getAttribute('data-bar-mode')).toBe('float');
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    expect(rail.dataset['railSide']).toBe('left');
    expect(rail.dataset['overlay']).toBe('');
  });

  it('writes a change of the bar mode, the side and the dock, and nothing at mount', async () => {
    const { store, writes } = memoryPrefs();
    await mountShell({ tiles: 1, folderRail: true, panel: 'settings' }, { folder: fakeFolder(), prefs: store });
    await tick();
    expect(writes).toEqual([]);
    await page.getByRole('radio', { name: 'Float' }).click();
    await page.getByRole('button', { name: 'Move sidebar to the left' }).click();
    await page.getByRole('button', { name: 'Float sidebar over video' }).click();
    expect(writes.at(-1)).toEqual({ barMode: 'float', railSide: 'left', railDock: 'float' });
  });

  it('keeps only known values of the saved page state, under its own field', () => {
    expect(cleanUiPrefs({ barMode: 'float', railSide: 'up', railDock: 3, other: 1 })).toEqual({ barMode: 'float' });
    expect(cleanUiPrefs(null)).toEqual({});
    let saved: SavedPage = { session: { a: 1 }, ui: { railSide: 'left', junk: true } };
    const store = pageStatePrefs({
      load: () => saved,
      merge: (fields) => {
        saved = { ...saved, ...fields };
      },
    });
    expect(store.read()).toEqual({ railSide: 'left' });
    store.write({ barMode: 'float' });
    expect(saved).toEqual({ session: { a: 1 }, ui: { railSide: 'left', barMode: 'float' } });
  });
});
