import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import FolderRail from '../src/features/FolderRail.svelte';
import type { SessionCommand } from '../src/lib/session';
import { fakeFolder, row, type FakeFolder } from './fixtures/fakeFolder';
import { fakeSession } from './fixtures/fakeSession';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

async function mountRail(folderRail = true, folder: FakeFolder = fakeFolder()) {
  const session = fakeSession({ folderRail });
  const screen = await render(FolderRail, { session, folder });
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

describe('FolderRail keyboard', () => {
  let keys: KeyRouting;
  beforeEach(() => { keys = bindPlayerKeys(); });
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
    const many = Array.from({ length: 30 }, (_, i) => row(`clip-${i}`, `clip-${String(i).padStart(2, '0')}.mp4`, { active: i === 0 }));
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
      { type: 'setRailLayout', layout: 'grid' }, { type: 'setRailLayout', layout: 'list' },
    ]);
  });

  it('drags the resize handle with the pointer that started it only', async () => {
    const { session, screen } = await mountRail();
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    const handle = screen.getByRole('separator', { name: 'Folder width' }).element() as HTMLElement;
    const left = rail.getBoundingClientRect().left;
    const pointer = (type: string, x: number, pointerId = 1): void => {
      handle.dispatchEvent(new PointerEvent(type, {
        clientX: left + x, clientY: 50, button: 0, pointerId, pointerType: 'mouse', isPrimary: pointerId === 1,
        bubbles: true, cancelable: true,
      }));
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
    await expect.element(screen.getByRole('separator', { name: 'Folder width' })).toHaveAttribute('aria-valuenow', '160');
  });

  it('starts a new drag after the rail closed in the middle of one', async () => {
    const { session, screen } = await mountRail();
    const press = (x: number): void => {
      const handle = screen.container.querySelector<HTMLElement>('[data-rail-resize]')!;
      const left = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!.getBoundingClientRect().left;
      handle.dispatchEvent(new PointerEvent('pointerdown', {
        clientX: left + x, clientY: 50, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true,
        bubbles: true, cancelable: true,
      }));
    };
    press(250);
    session.execute({ type: 'toggleRail' });
    await tick();
    session.execute({ type: 'toggleRail' });
    await tick();
    press(300);
    expect(session.commands.filter((c) => c.type === 'setRailWidth')).toEqual<SessionCommand[]>([
      { type: 'setRailWidth', width: 250 }, { type: 'setRailWidth', width: 300 },
    ]);
  });
});

describe('FolderRail grid columns', () => {
  it.each([[1, 1], [2, 2], [3, 3], [4, 4], [0, 1], [9, 4]])(
    'chrome.rail.columns %i lays the grid out in %i columns',
    async (columns, expected) => {
      const session = fakeSession({ folderRail: true, railColumns: columns });
      session.apply({ type: 'setRailLayout', layout: 'grid' });
      session.apply({ type: 'setRailWidth', width: 400 });
      const screen = await render(FolderRail, { session, folder: fakeFolder() });
      const list = screen.getByRole('listbox', { name: 'Files' }).element() as HTMLElement;
      expect(getComputedStyle(list).gridTemplateColumns.split(' ')).toHaveLength(expected);
      const tops = [...list.querySelectorAll<HTMLElement>('[role="option"]')].map((o) => Math.round(o.getBoundingClientRect().top));
      expect(tops.filter((t) => t === tops[0])).toHaveLength(Math.min(expected, tops.length));
    },
  );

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
    await expect.element(screen.getByRole('button', { name: /Adding to Compare/ })).toHaveAttribute('aria-pressed', 'true');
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
    const folder: FakeFolder = { ...base, compare: (id) => { added.push(id); }, inCompare: new Set(['v1']) };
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

  it('asks the session to pick a video when the folder cannot add one, and honours row.inCompare', async () => {
    const rows = [row('v1', 'beach.mp4', { active: true }), row('v2', 'city.mkv'), row('v3', 'dusk.mp4', { inCompare: true })];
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

describe('FolderRail list keys', () => {
  let keys: KeyRouting;
  beforeEach(() => { keys = bindPlayerKeys(); });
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

describe('FolderRail narrow overlay', () => {
  it('floats by default, can dock inside a wide parent, and auto-floats again when narrow', async () => {
    const { screen } = await mountSidebar();
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    screen.container.style.width = '900px';
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(true);
    expect(getComputedStyle(rail).position).toBe('absolute');
    expect(getComputedStyle(rail).zIndex).toBe('15');
    await screen.getByRole('button', { name: 'Dock sidebar' }).click();
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(false);
    expect(getComputedStyle(rail).position).toBe('relative');
    screen.container.style.width = '500px';
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(true);
    expect(getComputedStyle(rail).position).toBe('absolute');
  });

  it('lets the user toggle between Float (overlay) and Dock (push) when wide', async () => {
    const { screen } = await mountSidebar();
    const rail = screen.container.querySelector<HTMLElement>('[data-folder-rail]')!;
    screen.container.style.width = '900px';
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(true);
    await screen.getByRole('button', { name: 'Dock sidebar' }).click();
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(false);
    expect(getComputedStyle(rail).position).toBe('relative');
    await screen.getByRole('button', { name: 'Float sidebar over video' }).click();
    await expect.poll(() => rail.hasAttribute('data-overlay')).toBe(true);
    expect(getComputedStyle(rail).position).toBe('absolute');
  });
});
