import type { ReadonlySignal } from '@preact/signals-core';
import type { FolderHoverCard, FolderRailState } from './session';

/** What the rail lists and opens; `FolderRail` from media/session/FolderRail.ts fits as is. */
export interface FolderRailSource {
  /** `hover`: the card of the row under the pointer, once hoverEnter named it. */
  readonly view: ReadonlySignal<
    Pick<FolderRailState, 'rows' | 'empty' | 'crumb' | 'filter'> & {
      readonly hover?: FolderHoverCard | null;
      /** The folder's own "Playable videos only" switch: its `rows` are already filtered by it. */
      readonly playable?: boolean;
    }
  >;
  activate(id: string): void;
  setFilter(text: string): void;
  /** Production FolderRail method: flips the folder's own playable-only filter (`view.playable`). */
  togglePlayable?(): void;
  /** The pointer is over a row: the host looks its facts up for the hover card. */
  hoverEnter?(id: string): void;
  hoverLeave?(): void;
  /** The list, scrolled to `top` and `height` px tall in 25 px list rows, shows these rows: the host reads their facts. */
  reportVisible?(top: number, height: number): void;
  /** Production FolderRail method: adds a video or folder row to Compare. */
  compareRow?(id: string): void;
  /** Test/workbench shorthand: adds a video row to Compare; without either, asks session to pick a video. */
  compare?(id: string): void;
  /** The previous (-1) or next (1) video of the folder; the sidebar's state goes with the switch. */
  go?(direction: 1 | -1): void;
  /** Rows already in Compare (Set in tests), or production FolderRail's boolean inCompare signal. */
  readonly inCompare?: ReadonlySet<string> | unknown;
}

/** The session clamps to these (media/session/PreferencesStore.ts RAIL_WIDTH_MIN / MAX); the handle reports them. */
export const RAIL_WIDTH_MIN = 160;
export const RAIL_WIDTH_MAX = 480;
export const RAIL_WIDTH_STEP = 16;

/** Minimum stage width kept clear when the sidebar is docked; narrower falls back to float overlay. */
export const RAIL_MIN_STAGE_WIDTH = 320;

/** One list row and its gap (media/session/FolderRail.ts ROW_PX): reportVisible counts in these. */
export const RAIL_ROW_PX = 25;

export type RailSide = 'left' | 'right';
export type RailDock = 'dock' | 'float';

/** Rows PageUp / PageDown move the cursor by. */
export const RAIL_PAGE_ROWS = 10;

/** A Tools section the shell can open: Compare, A–B Loop or Media info. */
export type SidebarTool = 'compare' | 'ab' | 'info';
export type SidebarTab = 'tools' | 'folder';

export interface SidebarToolAction {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly active?: boolean;
  readonly run: () => void;
}
