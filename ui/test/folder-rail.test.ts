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
    const session = fakeSession({ folderRail: false });
    session.chromeState.value = {
      ...session.chromeState.value, rail: { ...session.chromeState.value.rail, available: true, open: true },
    };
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
      session.chromeState.value = {
        ...session.chromeState.value,
        rail: { ...session.chromeState.value.rail, layout: 'grid', width: 400 },
      };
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
