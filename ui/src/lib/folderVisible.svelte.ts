import { untrack } from 'svelte';
import { RAIL_ROW_PX, type FolderRailSource } from './folder';
import type { FolderRailRow } from './session';

/** Getters, so each effect tracks only the fields it reads. */
export interface VisibleRowsSource {
  readonly list: HTMLElement | undefined;
  readonly folder: FolderRailSource | undefined;
  readonly shown: boolean;
  readonly grid: boolean;
  readonly columns: number;
  /** The listed rows, and the folder's own rows a local "Playable videos only" hides some of. */
  readonly rows: readonly FolderRailRow[];
  readonly allRows: readonly FolderRailRow[];
  /** Read only to resend when the listing changes (crumb, filter, playable-only, tab). */
  readonly listing: () => void;
}

// The host reads the facts (duration, size) of the rows on screen only; like the legacy rail, 60 ms after a scroll.
const VISIBLE_MS = 60;

/** Tells the folder which rows the list shows. Construct it during component init: it owns two `$effect`s. */
export class VisibleRowsReporter {
  #send = $state<(() => void) | null>(null);

  constructor(src: VisibleRowsSource) {
    $effect(() => {
      const list = src.list;
      const port = src.folder;
      if (!list || !port?.reportVisible || !src.shown) return;
      const perRow = src.grid ? 60 : RAIL_ROW_PX;
      const perLine = src.grid ? src.columns : 1;
      const send = (): void => {
        // Counted in the folder's own rows, as FolderRail.reportVisible reads them: a grid line holds `columns` of them.
        const listed = untrack(() => src.rows);
        const all = untrack(() => src.allRows);
        const first = Math.floor(list.scrollTop / perRow) * perLine;
        const count = Math.ceil(list.clientHeight / perRow + 1) * perLine;
        const last = Math.min(listed.length, first + count) - 1;
        // A local filter hides rows the folder still counts: report the folder's range that holds the listed ones.
        const from = listed === all || last < first ? first : Math.max(0, all.indexOf(listed[first]!));
        const to = listed === all || last < first ? first + count - 1 : Math.max(from, all.indexOf(listed[last]!));
        port.reportVisible?.(from * RAIL_ROW_PX, (to - from + 1) * RAIL_ROW_PX);
      };
      let timer: ReturnType<typeof setTimeout> | null = null;
      const soon = (): void => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          send();
        }, VISIBLE_MS);
      };
      this.#send = send;
      list.addEventListener('scroll', soon, { passive: true });
      const observer = new ResizeObserver(soon);
      observer.observe(list);
      return () => {
        if (this.#send === send) this.#send = null;
        if (timer !== null) clearTimeout(timer);
        list.removeEventListener('scroll', soon);
        observer.disconnect();
      };
    });
    // Resent when the listed rows change, not on every new rows array: a hover rebuilds them (FolderRail.project).
    const rowCount = $derived(src.rows.length);
    $effect(() => {
      void rowCount;
      src.listing();
      const send = this.#send;
      if (send) untrack(send);
    });
  }
}
