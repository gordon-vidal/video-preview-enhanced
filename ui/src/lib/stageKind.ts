import type { LayoutView } from './session';

export type StageKind = 'empty' | 'single' | 'grid' | 'spotlight' | 'split';

/** How the stage lays out its tiles: Split Wipe stacks exactly two full-frame tiles, Grid and Spotlight give each its own cell. */
export function stageKind(view: LayoutView): StageKind {
  const comparing = view.mode === 'compare' && view.tiles.length >= 2;
  if (view.mode === 'empty' || !view.tiles.length) return 'empty';
  if (!comparing) return 'single';
  if (view.layout === 'split' && view.tiles.length === 2) return 'split';
  return view.layout === 'spotlight' ? 'spotlight' : 'grid';
}

/** Grid and Spotlight cells each carry their own loading ring; Single and Split Wipe use one ring over the stage. */
export function ringsPerTile(kind: StageKind): boolean {
  return kind === 'grid' || kind === 'spotlight';
}

/** Clips still owing their exact frame with no quick preview of the target on screen. */
export function unpreviewed(t: {
  readonly loading: readonly string[];
  readonly previewed: readonly string[];
}): readonly string[] {
  return t.loading.filter((id) => !t.previewed.includes(id));
}
