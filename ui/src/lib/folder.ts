import type { ReadonlySignal } from '@preact/signals-core';
import type { FolderRailState } from './session';

/** What the rail lists and opens; `FolderRail` from media/session/FolderRail.ts fits as is. */
export interface FolderRailSource {
  readonly view: ReadonlySignal<Pick<FolderRailState, 'rows' | 'empty' | 'crumb' | 'filter'>>;
  activate(id: string): void;
  setFilter(text: string): void;
  /** Production FolderRail method: adds a video or folder row to Compare. */
  compareRow?(id: string): void;
  /** Test/workbench shorthand: adds a video row to Compare; without either, asks session to pick a video. */
  compare?(id: string): void;
  /** Rows already in Compare (Set in tests), or production FolderRail's boolean inCompare signal. */
  readonly inCompare?: ReadonlySet<string> | unknown;
}

/** The session clamps to these (media/session/PreferencesStore.ts RAIL_WIDTH_MIN / MAX); the handle reports them. */
export const RAIL_WIDTH_MIN = 160;
export const RAIL_WIDTH_MAX = 480;
export const RAIL_WIDTH_STEP = 16;

/** Minimum stage width kept clear when the sidebar is docked; narrower falls back to float overlay. */
export const RAIL_MIN_STAGE_WIDTH = 320;

/** Rows PageUp / PageDown move the cursor by. */
export const RAIL_PAGE_ROWS = 10;
