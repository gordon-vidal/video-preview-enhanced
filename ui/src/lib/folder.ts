import type { ReadonlySignal } from '@preact/signals-core';
import type { FolderRailState } from './session';

/** What the rail lists and opens; `FolderRail` from media/session/FolderRail.ts fits as is. */
export interface FolderRailSource {
  readonly view: ReadonlySignal<Pick<FolderRailState, 'rows' | 'empty' | 'crumb' | 'filter'>>;
  activate(id: string): void;
  setFilter(text: string): void;
}

/** The session clamps to these (media/session/PreferencesStore.ts RAIL_WIDTH_MIN / MAX); the handle reports them. */
export const RAIL_WIDTH_MIN = 160;
export const RAIL_WIDTH_MAX = 480;
export const RAIL_WIDTH_STEP = 16;
