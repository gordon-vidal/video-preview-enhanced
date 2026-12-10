import { signal } from '@preact/signals-core';
import type { FolderRailSource } from '../../src/lib/folder';
import type { FolderHoverCard, FolderRailRow } from '../../src/lib/session';

export const row = (id: string, name: string, extra: Partial<FolderRailRow> = {}): FolderRailRow => ({
  id,
  name,
  kind: 'video',
  active: false,
  inCompare: false,
  cursor: false,
  col: '0:10',
  canCompare: false,
  compareTitle: '',
  compareLabel: '',
  ...extra,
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
  /** hoverEnter ids and hoverLeave (null), in order. */
  readonly hovers: (string | null)[];
  /** reportVisible calls: [top, height]. */
  readonly visible: [number, number][];
}

/** Filters by name like FolderRail does; `filter` is a filter it already had (adopted from a carry). */
export function fakeFolder(rows: readonly FolderRailRow[] = ROWS, filter = ''): FakeFolder {
  const opened: string[] = [];
  const filters: string[] = [];
  const matching = (text: string) => rows.filter((r) => r.name.toLowerCase().includes(text.toLowerCase()));
  const hovers: (string | null)[] = [];
  const visible: [number, number][] = [];
  const view = signal({
    rows: matching(filter),
    empty: null as string | null,
    crumb: 'clips',
    filter,
    hover: null as FolderHoverCard | null,
  });
  return {
    view,
    opened,
    filters,
    hovers,
    visible,
    activate: (id) => {
      opened.push(id);
    },
    // Like FolderRail: a card for videos and files only, with the facts the host sent for it.
    hoverEnter: (id) => {
      hovers.push(id);
      const r = rows.find((x) => x.id === id);
      const card =
        r && (r.kind === 'video' || r.kind === 'file')
          ? { id, name: r.name, line1: '0:10 · 1920×1080', line2: 'h264 · 24 fps' }
          : null;
      view.value = { ...view.value, hover: card };
    },
    hoverLeave: () => {
      hovers.push(null);
      view.value = { ...view.value, hover: null };
    },
    reportVisible: (top, height) => {
      visible.push([top, height]);
    },
    setFilter: (text) => {
      filters.push(text);
      view.value = { ...view.value, rows: matching(text), filter: text };
    },
  };
}
