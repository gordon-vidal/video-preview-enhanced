import { signal } from '@preact/signals-core';
import { tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import FolderRail from '../src/features/FolderRail.svelte';
import type { FolderRailSource } from '../src/lib/folder';
import type { FolderRailRow, SessionCommand } from '../src/lib/session';
import { fakeSession } from './fixtures/fakeSession';
import { bindPlayerKeys, type KeyRouting } from './fixtures/keyRouting';

const row = (id: string, name: string, extra: Partial<FolderRailRow> = {}): FolderRailRow => ({
  id, name, kind: 'video', active: false, inCompare: false, cursor: false, col: '0:10', canCompare: false,
  compareTitle: '', compareLabel: '', ...extra,
});

const ROWS: readonly FolderRailRow[] = [
  row('up', '..', { kind: 'up', col: null }),
  row('v1', 'beach.mp4', { active: true }),
  row('v2', 'city.mkv'),
  row('f1', 'notes.txt', { kind: 'file', col: null }),
];

interface FakeFolder extends FolderRailSource {
  readonly opened: string[];
  readonly filters: string[];
}

function fakeFolder(rows: readonly FolderRailRow[] = ROWS): FakeFolder {
  const opened: string[] = [];
  const filters: string[] = [];
  const view = signal({ rows, empty: null as string | null, crumb: 'clips' });
  return {
    view,
    opened,
    filters,
    activate: (id) => { opened.push(id); },
    setFilter: (text) => {
      filters.push(text);
      const q = text.toLowerCase();
      view.value = { ...view.value, rows: rows.filter((r) => r.name.toLowerCase().includes(q)) };
    },
  };
}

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
});
