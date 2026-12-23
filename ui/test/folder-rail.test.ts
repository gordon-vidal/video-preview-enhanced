import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import FolderRail from '../src/features/FolderRail.svelte';
import type { SessionCommand } from '../src/lib/session';
import { fakeFolder, row, type FakeFolder } from './fixtures/fakeFolder';
import { fakeSession } from './fixtures/fakeSession';
import { fakeSurfaces } from './fixtures/fakeSurfaces';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';
import ShellHarness from './fixtures/ShellHarness.svelte';

async function mountRail(folderRail = true, folder: FakeFolder = fakeFolder(), side: 'left' | 'right' = 'left') {
  const session = fakeSession({ folderRail });
  const screen = await render(FolderRail, { session, folder, side });
  return { session, folder, screen };
}

describe('FolderRail gating', () => {
  it('renders nothing without the folderRail capability, even when the chrome says open', async () => {
    const base = fakeSession({ folderRail: true });
    const session = { ...base, capabilities: { ...base.capabilities, folderRail: false } };
    const screen = await render(FolderRail, { session, folder: fakeFolder() });
    expect(screen.container.querySelector('[data-folder-rail]')).toBeNull();
  });

  it('follows chrome.rail.open and closes from its own button', async () => {
    const { session, screen } = await mountRail();
    await expect.element(screen.getByRole('complementary', { name: 'Folder' })).toBeVisible();
    expect(screen.container.querySelector<HTMLElement>('[data-folder-rail]')!.getBoundingClientRect().width).toBe(240);
    await screen.getByRole('button', { name: 'Close folder' }).click();
    expect(session.commands).toEqual([{ type: 'toggleRail' }]);
    await tick();
    expect(screen.container.querySelector('[data-folder-rail]')).toBeNull();
  });
});

describe('FolderRail without a folder', () => {
  it('shows only the Tools tab, opened and closed by the shell', async () => {
    const session = fakeSession({ folderRail: false });
    const toggles: number[] = [];
    const screen = await render(FolderRail, {
      session,
      showTools: true,
      toolsOnly: true,
      toolsOpen: true,
      onToggle: () => {
        toggles.push(1);
      },
    });
    expect(screen.getByRole('tab', { name: 'Tools' }).query()).not.toBeNull();
    expect(screen.getByRole('tab', { name: 'Folder' }).query()).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Filter files' }).query()).toBeNull();
    await screen.getByRole('button', { name: 'Close folder' }).click();
    expect(toggles).toEqual([1]);
    expect(session.commands).toEqual([]);
  });

  it('lists the A–B export rows under the marks', async () => {
    const session = fakeSession({ folderRail: true });
    const ran: string[] = [];
    const abActions = [
      {
        id: 'export-frames-ab',
        label: 'Export frames A–B…',
        run: () => {
          ran.push('frames');
        },
      },
      {
        id: 'ffmpeg-ab',
        label: 'Copy ffmpeg command for A–B',
        run: () => {
          ran.push('ffmpeg');
        },
      },
    ];
    const screen = await render(FolderRail, {
      session,
      folder: fakeFolder(),
      showTools: true,
      abActions,
      openSection: { tab: 'tools', tool: 'ab', seq: 1 },
    });
    await screen.getByRole('button', { name: 'Export frames A–B…' }).click();
    await screen.getByRole('button', { name: 'Copy ffmpeg command for A–B' }).click();
    expect(ran).toEqual(['frames', 'ffmpeg']);
  });
});

describe('FolderRail keyboard', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  it('keeps every key typed in the filter away from the player hotkeys', async () => {
    const { folder, screen } = await mountRail();
    const input = screen.getByRole('combobox', { name: 'Filter files' });
    await input.click();
    await userEvent.keyboard('m {ArrowLeft}{ArrowRight}kjl.,');
    await expect.element(input).toHaveValue('m kjl.,');
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
    expect(folder.filters.at(-1)).toBe('m kjl.,');
  });

  it('clears the filter on the first Escape and closes the rail on the second, without player Escape', async () => {
    const { session, folder, screen } = await mountRail();
    const input = screen.getByRole('combobox', { name: 'Filter files' });
    await input.click();
    await userEvent.keyboard('city');
    await expect.element(screen.getByRole('option', { name: /city\.mkv/ })).toBeVisible();
    expect(screen.getByRole('option').elements()).toHaveLength(1);
    await userEvent.keyboard('{Escape}');
    await expect.element(input).toHaveValue('');
    expect(folder.filters.at(-1)).toBe('');
    expect(session.commands).toEqual([]);
    await userEvent.keyboard('{Escape}');
    expect(session.commands).toEqual([{ type: 'toggleRail' }]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('moves a cursor with the arrows from the filter and opens the row on Enter', async () => {
    const { folder, screen } = await mountRail();
    const input = screen.getByRole('combobox', { name: 'Filter files' });
    await input.click();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowUp}');
    const cursor = screen.container.querySelector<HTMLElement>('[data-cursor]')!;
    expect(cursor.dataset['row']).toBe('v1');
    await expect.element(input).toHaveAttribute('aria-activedescendant', cursor.id);
    await userEvent.keyboard('{Enter}');
    expect(folder.opened).toEqual(['v1']);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('navigates the focused list with the arrows and Enter, keeping them local', async () => {
    const { folder, screen } = await mountRail();
    (screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');
    expect(folder.opened).toEqual(['v2']);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
    await userEvent.keyboard('m');
    expect(keys.dispatched).toEqual(['mute']);
  });

  it('jumps with Home and End and opens with Space in the focused list, never seeking or playing', async () => {
    const { folder, screen } = await mountRail();
    (screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{End}');
    expect(screen.container.querySelector<HTMLElement>('[data-cursor]')!.dataset['row']).toBe('f1');
    await userEvent.keyboard('{Home}');
    expect(screen.container.querySelector<HTMLElement>('[data-cursor]')!.dataset['row']).toBe('up');
    await userEvent.keyboard('{ArrowDown}{Space}');
    expect(folder.opened).toEqual(['v1']);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('shows a filter the folder already had, and the first Escape clears it instead of closing', async () => {
    const { session, folder, screen } = await mountRail(true, fakeFolder(undefined, 'city'));
    const input = screen.getByRole('combobox', { name: 'Filter files' });
    await expect.element(input).toHaveValue('city');
    (input.element() as HTMLElement).focus();
    await userEvent.keyboard('{Escape}');
    await expect.element(input).toHaveValue('');
    expect(folder.filters).toEqual(['']);
    expect(session.commands).toEqual([]);
    expect(screen.getByRole('option').elements()).toHaveLength(4);
  });

  it('resizes from the keyboard with the arrows kept local', async () => {
    const { session, screen } = await mountRail();
    const handle = screen.getByRole('separator', { name: 'Folder width' });
    await expect.element(handle).toHaveAttribute('aria-valuenow', '240');
    (handle.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}{ArrowLeft}{ArrowLeft}{End}');
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'setRailWidth', width: 256 },
      { type: 'setRailWidth', width: 240 },
      { type: 'setRailWidth', width: 224 },
      { type: 'setRailWidth', width: 480 },
    ]);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('scrolls the active row into view when End jumps to the bottom of a long list', async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      row(`clip-${i}`, `clip-${String(i).padStart(2, '0')}.mp4`, { active: i === 0 }),
    );
    const { screen } = await mountRail(true, fakeFolder(many));
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    rail.style.height = '200px';
    const list = screen.getByRole('listbox', { name: 'Files' });
    const listEl = list.element() as HTMLElement;
    expect(listEl.scrollHeight).toBeGreaterThan(listEl.clientHeight);
    listEl.focus();
    await userEvent.keyboard('{End}');
    const last = screen.getByRole('option', { name: /clip-29\.mp4/ }).element() as HTMLElement;
    const listRect = listEl.getBoundingClientRect();
    const lastRect = last.getBoundingClientRect();
    expect(lastRect.bottom).toBeLessThanOrEqual(listRect.bottom + 1);
    expect(lastRect.top).toBeGreaterThanOrEqual(listRect.top - 1);
  });
});

describe('FolderRail pointer', () => {
  it('opens a clicked row', async () => {
    const { folder, screen } = await mountRail();
    await screen.getByRole('option', { name: /city\.mkv/ }).click();
    expect(folder.opened).toEqual(['v2']);
  });

  it('toggles the list and grid layouts', async () => {
    const { session, screen } = await mountRail();
    await screen.getByRole('button', { name: 'Show as grid' }).click();
    await expect.element(screen.getByRole('button', { name: 'Show as list' })).toBeVisible();
    expect(screen.container.querySelector<HTMLElement>('[data-folder-rail]')!.dataset['folderRail']).toBe('grid');
    await screen.getByRole('button', { name: 'Show as list' }).click();
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'setRailLayout', layout: 'grid' },
      { type: 'setRailLayout', layout: 'list' },
    ]);
  });

  it('drags the resize handle with the pointer that started it only', async () => {
    const { session, screen } = await mountRail();
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    const handle = screen.getByRole('separator', { name: 'Folder width' }).element() as HTMLElement;
    const left = rail.getBoundingClientRect().left;
    const pointer = (type: string, x: number, pointerId = 1): void => {
      handle.dispatchEvent(
        new PointerEvent(type, {
          clientX: left + x,
          clientY: 50,
          button: 0,
          pointerId,
          pointerType: 'mouse',
          isPrimary: pointerId === 1,
          bubbles: true,
          cancelable: true,
        }),
      );
    };
    pointer('pointerdown', 240, 1);
    pointer('pointerdown', 400, 2);
    pointer('pointermove', 400, 2);
    pointer('pointermove', 300, 1);
    pointer('pointermove', 90, 1);
    pointer('pointerup', 90, 1);
    pointer('pointermove', 350, 1);
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'setRailWidth', width: 240 },
      { type: 'setRailWidth', width: 300 },
      { type: 'setRailWidth', width: 160 },
    ]);
    await expect
      .element(screen.getByRole('separator', { name: 'Folder width' }))
      .toHaveAttribute('aria-valuenow', '160');
  });

  it('starts a new drag after the rail closed in the middle of one', async () => {
    const { session, screen } = await mountRail();
    const press = (x: number): void => {
      const handle = screen.container.querySelector<HTMLElement>('[data-rail-resize]')!;
      const left = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!.getBoundingClientRect().left;
      handle.dispatchEvent(
        new PointerEvent('pointerdown', {
          clientX: left + x,
          clientY: 50,
          button: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    };
    press(250);
    session.execute({ type: 'toggleRail' });
    await tick();
    session.execute({ type: 'toggleRail' });
    await tick();
    press(300);
    expect(session.commands.filter((c) => c.type === 'setRailWidth')).toEqual<SessionCommand[]>([
      { type: 'setRailWidth', width: 250 },
      { type: 'setRailWidth', width: 300 },
    ]);
  });
});

describe('FolderRail grid columns', () => {
  it.each([
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 4],
    [0, 1],
    [9, 4],
  ])('chrome.rail.columns %i lays the grid out in %i columns', async (columns, expected) => {
    const session = fakeSession({ folderRail: true, railColumns: columns });
    session.apply({ type: 'setRailLayout', layout: 'grid' });
    session.apply({ type: 'setRailWidth', width: 400 });
    const screen = await render(FolderRail, { session, folder: fakeFolder() });
    const list = screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement;
    expect(getComputedStyle(list).gridTemplateColumns.split(' ')).toHaveLength(expected);
    const tops = [...list.querySelectorAll<HTMLElement>('[role="option"]')].map((o) =>
      Math.round(o.getBoundingClientRect().top),
    );
    expect(tops.filter((t) => t === tops[0])).toHaveLength(Math.min(expected, tops.length));
  });

  it('keeps the list a single column outside grid layout', async () => {
    const session = fakeSession({ folderRail: true, railColumns: 3 });
    const screen = await render(FolderRail, { session, folder: fakeFolder() });
    const list = screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement;
    expect(getComputedStyle(list).display).toBe('flex');
  });
});

async function mountSidebar(tiles = 1, folder: FakeFolder = fakeFolder()) {
  const session = fakeSession({ folderRail: true, tiles });
  const screen = await render(FolderRail, { session, folder, showTools: true });
  return { session, folder, screen };
}

describe('FolderRail Tools tab: Compare', () => {
  it('offers Start Compare over a single video', async () => {
    const { session, screen } = await mountSidebar();
    await screen.getByRole('tab', { name: 'Tools' }).click();
    const start = screen.getByRole('button', { name: /Start Compare/ });
    await expect.element(start).toBeVisible();
    await expect.element(screen.getByRole('radio', { name: 'Split' })).not.toBeInTheDocument();
    await start.click();
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'toggleCapture' }]);
    await expect
      .element(screen.getByRole('button', { name: /Adding to Compare/ }))
      .toHaveAttribute('aria-pressed', 'true');
  });

  it('runs layout, sync, swap, add and exit from the compact Tools Compare drawer', async () => {
    const { session, screen } = await mountSidebar(2);
    await screen.getByRole('tab', { name: 'Tools' }).click();
    const tools = screen.getByRole('tabpanel', { name: 'Tools' });
    await expect.element(tools.getByRole('button', { name: /Start Compare/ })).not.toBeInTheDocument();
    await tools.getByRole('button', { name: /Compare/ }).click();
    await tools.getByRole('radio', { name: 'Grid' }).click();
    await tools.getByRole('switch', { name: 'Edit sync offsets' }).click();
    await tools.getByRole('button', { name: /Swap/ }).click();
    await tools.getByRole('button', { name: /Add videos/ }).click();
    await tools.getByRole('button', { name: 'Exit compare' }).click();
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'setLayout', layout: 'grid' },
      { type: 'toggleSyncMode' },
      { type: 'swapSides' },
      { type: 'toggleCapture' },
      { type: 'leaveCompare' },
    ]);
    await expect.element(tools.getByRole('button', { name: /Adding to Compare/ })).toBeVisible();
  });

  it('puts the Compare actions first, with Add videos as a bordered action and a blue dot while adding', async () => {
    const { session, screen } = await mountSidebar(2);
    await screen.getByRole('tab', { name: 'Tools' }).click();
    const tools = screen.getByRole('tabpanel', { name: 'Tools' });
    await tools.getByRole('button', { name: /Compare/ }).click();
    const card = screen.container.querySelector<HTMLElement>('[data-compare-card]')!;
    const add = card.querySelector<HTMLButtonElement>('[data-add-videos]')!;
    const exit = [...card.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Exit compare',
    )!;
    const layout = card.querySelector<HTMLElement>('[role="radiogroup"]')!;
    const before = (a: Node, b: Node): boolean => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(add, layout)).toBe(true);
    expect(before(exit, layout)).toBe(true);
    expect(card.firstElementChild?.textContent?.trim()).toBe('Actions');
    expect(add.textContent).toContain('Shift+D');
    for (const cls of ['border', 'border-bd-subtle', 'bg-fill-subtle', 'font-medium', 'h-[28px]', 'w-full']) {
      expect(add.classList.contains(cls)).toBe(true);
      expect(exit.classList.contains(cls)).toBe(true);
    }
    expect(add.querySelector('[data-adding-dot]')).toBeNull();
    await add.click();
    await expect.poll(() => add.querySelector('[data-adding-dot]') !== null).toBe(true);
    expect(add.querySelector('[data-adding-dot]')!.classList.contains('bg-focus')).toBe(true);
    expect(add.textContent).toContain('Esc');
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'toggleCapture' }]);
  });

  it('expands A–B Range cleanly inside Tools', async () => {
    const { screen } = await mountSidebar(3);
    await screen.getByRole('tab', { name: 'Tools' }).click();
    const tools = screen.getByRole('tabpanel', { name: 'Tools' });
    await tools.getByRole('button', { name: /A–B Loop/ }).click();
    expect(tools.getByRole('button', { name: /Set A/ }).elements()).toHaveLength(1);
    expect(tools.getByRole('button', { name: /Set B/ }).elements()).toHaveLength(1);
  });

  it('keeps the Folder filter and scroll position across tab switches', async () => {
    const many = Array.from({ length: 40 }, (_, i) => row(`clip-${i}`, `clip-${String(i).padStart(2, '0')}.mp4`));
    const { screen } = await mountSidebar(1, fakeFolder(many));
    screen.container.querySelector<HTMLElement>('[data-folder-rail]')!.style.height = '240px';
    const list = screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement;
    await screen.getByRole('combobox', { name: 'Filter files' }).fill('clip');
    list.scrollTop = 200;
    const scrolled = list.scrollTop;
    expect(scrolled).toBeGreaterThan(0);
    await screen.getByRole('tab', { name: 'Tools' }).click();
    await expect.poll(() => list.checkVisibility()).toBe(false);
    await screen.getByRole('tab', { name: 'Folder' }).click();
    await expect.element(screen.getByRole('combobox', { name: 'Filter files' })).toHaveValue('clip');
    expect(list.isConnected).toBe(true);
    expect(list.scrollTop).toBe(scrolled);
  });
});

describe('FolderRail Folder-to-Compare', () => {
  it('adds a video row through the folder source, and marks rows already in Compare', async () => {
    const added: string[] = [];
    const base = fakeFolder();
    const folder: FakeFolder = {
      ...base,
      compare: (id) => {
        added.push(id);
      },
      inCompare: new Set(['v1']),
    };
    const { session, screen } = await mountRail(true, folder);
    const add = screen.getByRole('button', { name: 'Add city.mkv to Compare' });
    await add.click({ force: true });
    expect(added).toEqual(['v2']);
    expect(folder.opened).toEqual([]);
    expect(session.commands).toEqual([]);
    expect(screen.container.querySelector('[data-row="v1"] [data-in-compare]')).not.toBeNull();
    expect(screen.container.querySelector('[data-row="v1"] [data-add-compare]')).toBeNull();
    expect(screen.container.querySelector('[data-row="up"] [data-add-compare]')).toBeNull();
    expect(screen.container.querySelector('[data-row="f1"] [data-add-compare]')).toBeNull();
  });

  it('says an add is under way, leaving the confirmation to the session', async () => {
    const feedback: string[] = [];
    const folder: FakeFolder = { ...fakeFolder(), compare: () => {} };
    const screen = await render(FolderRail, {
      session: fakeSession({ folderRail: true }),
      folder,
      side: 'left',
      onFeedback: (label: string) => {
        feedback.push(label);
      },
    });
    await screen.getByRole('button', { name: 'Add city.mkv to Compare' }).click({ force: true });
    expect(feedback).toEqual(['Adding city.mkv to Compare…']);
  });

  it('keeps the pending toast up in the player until the session says how the add went', async () => {
    const session = fakeSession({ folderRail: true });
    const folder: FakeFolder = { ...fakeFolder(), compare: () => {} };
    const screen = await render(ShellHarness, { session, surfaces: fakeSurfaces(['clip-0']), folder });
    await screen.getByRole('button', { name: 'Add city.mkv to Compare' }).click({ force: true });
    const toast = () => session.chrome.peek().toast?.text ?? null;
    session.advanceTimers(9_999);
    await tick();
    expect(toast()).toBe('Adding city.mkv to Compare…');
    await expect.element(screen.getByTestId('toast-live')).toHaveTextContent('Adding city.mkv to Compare…');
    session.handleHostEvent({
      type: 'openVideo',
      clip: { id: 'v2', name: 'city.mkv', fps: 24, frames: 240, duration: 10, width: 1920, height: 1080 },
      compare: true,
    });
    await expect.element(screen.getByTestId('toast-live')).toHaveTextContent('Added city.mkv (2 videos)');
    session.advanceTimers(10_000);
    expect(toast()).toBeNull();
    expect(session.pendingTimers()).toBe(0);
    await screen.unmount();
    session.dispose();
  });

  it('asks the session to pick a video when the folder cannot add one, and honours row.inCompare', async () => {
    const rows = [
      row('v1', 'beach.mp4', { active: true }),
      row('v2', 'city.mkv'),
      row('v3', 'dusk.mp4', { inCompare: true }),
    ];
    const { session, screen } = await mountRail(true, fakeFolder(rows));
    await screen.getByRole('button', { name: 'Add city.mkv to Compare' }).click({ force: true });
    expect(session.commands).toEqual<SessionCommand[]>([{ type: 'pickVideo' }]);
    expect(screen.container.querySelector('[data-row="v3"] [data-in-compare]')).not.toBeNull();
    expect(screen.container.querySelector('[data-row="v3"] [data-add-compare]')).toBeNull();
  });

  it('filters out non-playable files with Playable videos only checkbox', async () => {
    const { screen } = await mountRail();
    expect(screen.getByRole('option').elements()).toHaveLength(4);
    const toggle = screen.getByRole('checkbox', { name: 'Playable videos only' });
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    await expect.element(screen.getByRole('option', { name: /notes\.txt/ })).not.toBeInTheDocument();
    expect(screen.getByRole('option').elements()).toHaveLength(3);
    await toggle.click();
    expect(screen.getByRole('option').elements()).toHaveLength(4);
  });
});

describe('FolderRail playable filter', () => {
  it("follows the folder's own Playable videos only switch, so the rows it reports are the rows it lists", async () => {
    const all = [row('v1', 'beach.mp4'), row('f1', 'notes.txt', { kind: 'file', col: null }), row('v2', 'city.mkv')];
    const base = fakeFolder(all);
    const toggles: number[] = [];
    const playableRows = all.filter((r) => r.kind !== 'file');
    const view = signal({ ...base.view.peek(), rows: playableRows, playable: true });
    const folder = Object.assign(base, {
      view,
      togglePlayable: () => {
        toggles.push(1);
        const playable = !view.peek().playable;
        view.value = { ...view.peek(), playable, rows: playable ? playableRows : all };
      },
    });
    const { screen } = await mountRail(true, folder);
    const toggle = screen.getByRole('checkbox', { name: 'Playable videos only' });
    await expect.element(toggle).toBeChecked();
    expect(screen.getByRole('option').elements()).toHaveLength(2);
    await toggle.click();
    await expect.element(toggle).not.toBeChecked();
    expect(toggles).toEqual([1]);
    expect(screen.getByRole('option').elements()).toHaveLength(3);
  });

  it("reports the folder's own row range while it filters locally", async () => {
    const files = Array.from({ length: 40 }, (_, i) =>
      row(`f${i}`, `doc-${String(i).padStart(2, '0')}.txt`, { kind: 'file', col: null }),
    );
    const videos = Array.from({ length: 40 }, (_, i) => row(`v${i}`, `clip-${String(i).padStart(2, '0')}.mp4`));
    const { folder, screen } = await mountRail(true, fakeFolder([...files, ...videos]));
    await tick();
    await screen.getByRole('checkbox', { name: 'Playable videos only' }).click();
    await expect.poll(() => folder.visible.at(-1)?.[0]).toBe(40 * 25);
    const [top, height] = folder.visible.at(-1)!;
    const list = screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement;
    expect(height).toBe(Math.min(40, Math.ceil(list.clientHeight / 25 + 1)) * 25);
    expect(top + height).toBeLessThanOrEqual(80 * 25);
  });
});

describe('FolderRail list keys', () => {
  let keys: KeyRouting;
  beforeEach(() => {
    keys = bindPlayerKeys();
  });
  afterEach(() => keys.dispose());

  it('browses up on Backspace in the focused list, keeping it local', async () => {
    const { folder, screen } = await mountRail();
    (screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement).focus();
    await userEvent.keyboard('{Backspace}');
    expect(folder.opened).toEqual(['up']);
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });

  it('pages the cursor by ten rows with PageDown and PageUp', async () => {
    const many = Array.from({ length: 30 }, (_, i) => row(`clip-${i}`, `clip-${String(i).padStart(2, '0')}.mp4`));
    const { screen } = await mountRail(true, fakeFolder(many));
    (screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement).focus();
    const at = (): string | undefined => screen.container.querySelector<HTMLElement>('[data-cursor]')?.dataset['row'];
    await userEvent.keyboard('{PageDown}');
    expect(at()).toBe('clip-0');
    await userEvent.keyboard('{PageDown}{PageDown}');
    expect(at()).toBe('clip-20');
    await userEvent.keyboard('{PageDown}');
    expect(at()).toBe('clip-29');
    await userEvent.keyboard('{PageUp}');
    expect(at()).toBe('clip-19');
    expect(keys.dispatched).toEqual([]);
    expect(keys.reachedDocument).toEqual([]);
  });
});

describe('FolderRail side and dock', () => {
  it('docks on the right by default, can float over the video, and auto-floats again when narrow', async () => {
    const { screen } = await mountSidebar();
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    screen.container.style.position = 'relative';
    screen.container.style.width = '900px';
    expect(rail.dataset['railSide']).toBe('right');
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(false);
    expect(getComputedStyle(rail).position).toBe('relative');
    expect(getComputedStyle(rail).order).not.toBe('0');
    expect(getComputedStyle(rail).borderLeftWidth).toBe('1px');
    expect(getComputedStyle(rail).borderRightWidth).toBe('0px');
    await screen.getByRole('button', { name: 'Float sidebar over video' }).click();
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(true);
    expect(getComputedStyle(rail).position).toBe('absolute');
    expect(getComputedStyle(rail).zIndex).toBe('15');
    const parent = rail.parentElement!.getBoundingClientRect();
    expect(rail.getBoundingClientRect().right).toBeCloseTo(parent.right, 0);
    await screen.getByRole('button', { name: 'Dock sidebar' }).click();
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(false);
    screen.container.style.width = '500px';
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(true);
    expect(getComputedStyle(rail).position).toBe('absolute');
  });

  it('moves between the right and the left edge, mirroring its border, overlay edge and resize handle', async () => {
    const { screen } = await mountSidebar();
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    screen.container.style.position = 'relative';
    screen.container.style.width = '900px';
    const handle = () => screen.container.querySelector<HTMLElement>('[data-rail-resize]')!.getBoundingClientRect();
    expect(Math.abs(handle().left + 3 - rail.getBoundingClientRect().left)).toBeLessThanOrEqual(1);
    await screen.getByRole('button', { name: 'Move sidebar to the left' }).click();
    await expect.poll(() => rail.dataset['railSide']).toBe('left');
    expect(getComputedStyle(rail).borderRightWidth).toBe('1px');
    expect(getComputedStyle(rail).borderLeftWidth).toBe('0px');
    expect(Math.abs(handle().right - 3 - rail.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
    await screen.getByRole('button', { name: 'Float sidebar over video' }).click();
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(true);
    expect(rail.getBoundingClientRect().left).toBeCloseTo(rail.parentElement!.getBoundingClientRect().left, 0);
    await screen.getByRole('button', { name: 'Move sidebar to the right' }).click();
    await expect.poll(() => rail.dataset['railSide']).toBe('right');
    expect(rail.getBoundingClientRect().right).toBeCloseTo(rail.parentElement!.getBoundingClientRect().right, 0);
  });

  it('resizes a right-side rail from its left edge: dragging left and ArrowLeft widen it', async () => {
    const { session, screen } = await mountRail(true, fakeFolder(), 'right');
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    const handle = screen.getByRole('separator', { name: 'Folder width' }).element() as HTMLElement;
    const right = rail.getBoundingClientRect().right;
    const pointer = (type: string, x: number): void => {
      handle.dispatchEvent(
        new PointerEvent(type, {
          clientX: right - x,
          clientY: 50,
          button: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    };
    pointer('pointerdown', 240);
    pointer('pointermove', 300);
    pointer('pointerup', 300);
    handle.focus();
    await userEvent.keyboard('{ArrowLeft}{ArrowRight}');
    expect(session.commands).toEqual<SessionCommand[]>([
      { type: 'setRailWidth', width: 240 },
      { type: 'setRailWidth', width: 300 },
      { type: 'setRailWidth', width: 316 },
      { type: 'setRailWidth', width: 300 },
    ]);
  });
});

describe('FolderRail hover card and visible rows', () => {
  const pointer = (el: Element, type: 'pointerenter' | 'pointerleave'): void => {
    el.dispatchEvent(new PointerEvent(type, { pointerType: 'mouse', pointerId: 1 }));
  };

  it('asks for the hovered row and shows its card beside the rail, until the pointer leaves', async () => {
    const { folder, screen } = await mountRail(true, fakeFolder(), 'right');
    screen.container.style.width = '900px';
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    const v2 = screen.container.querySelector<HTMLElement>('[data-row="v2"]')!;
    pointer(v2, 'pointerenter');
    await tick();
    expect(folder.hovers).toEqual(['v2']);
    const card = screen.container.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect([...card.querySelectorAll('span')].map((x) => x.textContent)).toEqual([
      'city.mkv',
      '0:10 · 1920×1080',
      'h264 · 24 fps',
    ]);
    const cardBox = card.getBoundingClientRect();
    expect(cardBox.right).toBeLessThanOrEqual(rail.getBoundingClientRect().left);
    expect(cardBox.top).toBeGreaterThanOrEqual(rail.getBoundingClientRect().top);
    expect(Math.abs(cardBox.top - v2.getBoundingClientRect().top)).toBeLessThanOrEqual(8);
    expect(card.classList.contains('vpe-card')).toBe(true);
    pointer(v2, 'pointerleave');
    await tick();
    expect(folder.hovers).toEqual(['v2', null]);
    expect(screen.container.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('places the card right of a left-side rail and shows none for a folder row', async () => {
    const { folder, screen } = await mountRail(true, fakeFolder(), 'left');
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    pointer(screen.container.querySelector('[data-row="up"]')!, 'pointerenter');
    await tick();
    expect(screen.container.querySelector('[role="tooltip"]')).toBeNull();
    pointer(screen.container.querySelector('[data-row="up"]')!, 'pointerleave');
    pointer(screen.container.querySelector('[data-row="v1"]')!, 'pointerenter');
    await tick();
    const card = screen.container.querySelector<HTMLElement>('[role="tooltip"]')!;
    expect(card.getBoundingClientRect().left).toBeGreaterThanOrEqual(rail.getBoundingClientRect().right);
    expect(folder.hovers).toEqual(['up', null, 'v1']);
  });

  it('ends a hover the pointer never left: when the rail closes and when it unmounts', async () => {
    const { session, folder, screen } = await mountRail();
    pointer(screen.container.querySelector('[data-row="v2"]')!, 'pointerenter');
    await tick();
    session.execute({ type: 'toggleRail' });
    await tick();
    expect(folder.hovers).toEqual(['v2', null]);
    session.execute({ type: 'toggleRail' });
    await tick();
    pointer(screen.container.querySelector('[data-row="v1"]')!, 'pointerenter');
    await tick();
    screen.unmount();
    expect(folder.hovers).toEqual(['v2', null, 'v1', null]);
  });

  it('keeps one ResizeObserver while rows are hovered, though each hover rebuilds the rows', async () => {
    const Real = window.ResizeObserver;
    let made = 0;
    window.ResizeObserver = class extends Real {
      override observe(target: Element, options?: ResizeObserverOptions): void {
        if (target.getAttribute('aria-label') === 'Files') made++;
        super.observe(target, options);
      }
    };
    try {
      const base = fakeFolder();
      const enter = base.hoverEnter!;
      const view = signal(base.view.peek());
      base.view.subscribe((v) => {
        view.value = { ...v, rows: [...v.rows] };
      });
      const folder = Object.assign(base, {
        view,
        hoverEnter: (id: string) => {
          enter(id);
        },
      });
      const { screen } = await mountRail(true, folder);
      await tick();
      const before = made;
      const reports = folder.visible.length;
      for (const id of ['v1', 'v2', 'v1']) {
        pointer(screen.container.querySelector(`[data-row="${id}"]`)!, 'pointerenter');
        await tick();
      }
      expect(made).toBe(before);
      expect(folder.visible.length).toBe(reports);
    } finally {
      window.ResizeObserver = Real;
    }
  });

  it('reports the rows on screen when shown and again shortly after a scroll, and stops at unmount', async () => {
    const many = Array.from({ length: 80 }, (_, i) => row(`v${i}`, `clip-${String(i).padStart(2, '0')}.mp4`));
    const { folder, screen } = await mountRail(true, fakeFolder(many));
    await tick();
    const list = screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement;
    expect(folder.visible[0]?.[0]).toBe(0);
    await expect.poll(() => folder.visible.at(-1)).toEqual([0, Math.ceil(list.clientHeight / 25 + 1) * 25]);
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight + 500);
    const before = folder.visible.length;
    list.scrollTop = 500;
    list.dispatchEvent(new Event('scroll'));
    list.dispatchEvent(new Event('scroll'));
    await expect.poll(() => folder.visible.length).toBe(before + 1);
    expect(folder.visible.at(-1)![0]).toBe(500);
    screen.unmount();
    const after = folder.visible.length;
    list.dispatchEvent(new Event('scroll'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(folder.visible.length).toBe(after);
  });
});
