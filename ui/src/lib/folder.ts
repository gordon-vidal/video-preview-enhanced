import type { ReadonlySignal } from '@preact/signals-core';
import type { FolderRailState } from './session';

/** What the rail lists and opens; `FolderRail` from media/session/FolderRail.ts fits as is. */
export interface FolderRailSource {
  readonly view: ReadonlySignal<Pick<FolderRailState, 'rows' | 'empty' | 'crumb' | 'filter'>>;
  activate(id: string): void;
  setFilter(text: string): void;
  /** Adds a video row to Compare; without it the rail asks the session to pick a video. */
  compare?(id: string): void;
  /** Rows already in Compare, besides each row's own `inCompare`. */
  readonly inCompare?: ReadonlySet<string>;
}

/** The session clamps to these (media/session/PreferencesStore.ts RAIL_WIDTH_MIN / MAX); the handle reports them. */
export const RAIL_WIDTH_MIN = 160;
export const RAIL_WIDTH_MAX = 480;
export const RAIL_WIDTH_STEP = 16;

/** At or below this parent width the open rail floats over the stage instead of pushing it. */
export const RAIL_OVERLAY_MAX = 600;

/** Rows PageUp / PageDown move the cursor by. */
export const RAIL_PAGE_ROWS = 10;
