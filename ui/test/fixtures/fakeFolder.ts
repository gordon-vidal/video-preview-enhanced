import { signal } from '@preact/signals-core';
import type { FolderRailSource } from '../../src/lib/folder';
import type { FolderRailRow } from '../../src/lib/session';

export const row = (id: string, name: string, extra: Partial<FolderRailRow> = {}): FolderRailRow => ({
  id, name, kind: 'video', active: false, inCompare: false, cursor: false, col: '0:10', canCompare: false,
  compareTitle: '', compareLabel: '', ...extra,
});

export const ROWS: readonly FolderRailRow[] = [
  row('up', '..', { kind: 'up', col: null }),
  row('v1', 'beach.mp4', { active: true }),
  row('v2', 'city.mkv'),
  row('f1', 'notes.txt', { kind: 'file', col: null }),
];

export interface FakeFolder extends FolderRailSource {
  readonly opened: string[];
  readonly filters: string[];
}

/** Filters by name like FolderRail does; `filter` is a filter it already had (adopted from a carry). */
export function fakeFolder(rows: readonly FolderRailRow[] = ROWS, filter = ''): FakeFolder {
  const opened: string[] = [];
  const filters: string[] = [];
  const matching = (text: string) => rows.filter((r) => r.name.toLowerCase().includes(text.toLowerCase()));
  const view = signal({ rows: matching(filter), empty: null as string | null, crumb: 'clips', filter });
  return {
    view,
    opened,
    filters,
    activate: (id) => { opened.push(id); },
    setFilter: (text) => {
      filters.push(text);
      view.value = { ...view.value, rows: matching(text), filter: text };
    },
  };
}
