export interface BarItem<Id extends string> {
  readonly id: Id;
  readonly width: number;
  /** Items that may move up to the readout row when one row is not enough. */
  readonly upper: boolean;
}

export interface BarPlan<Id extends string> {
  readonly oneRow: boolean;
  readonly upper: readonly Id[];
  readonly lower: readonly Id[];
  /** What fits in neither row, in priority order: the sheet offers it. */
  readonly more: readonly Id[];
}

/**
 * Places the bar's optional controls by their measured widths. `items` come most important first and `fixed` is what
 * the lower row always holds, so the least important control is the first to move to the sheet at any width.
 */
export function planBar<Id extends string>(
  room: number,
  fixed: number,
  gap: number,
  items: readonly BarItem<Id>[],
): BarPlan<Id> {
  const ids = items.map((i) => i.id);
  const all = items.reduce((sum, i) => sum + i.width + gap, fixed);
  if (!room || all <= room) return { oneRow: true, upper: [], lower: ids, more: [] };
  const more: Id[] = [];
  const fill = (row: readonly BarItem<Id>[], start: number): Id[] => {
    let used = start;
    let full = false;
    return row.flatMap(({ id, width }) => {
      full ||= used + width > room;
      if (full) {
        more.push(id);
        return [];
      }
      used += width + gap;
      return [id];
    });
  };
  const upper = fill(
    items.filter((i) => i.upper),
    0,
  );
  const lower = fill(
    items.filter((i) => !i.upper),
    fixed + gap,
  );
  return { oneRow: false, upper, lower, more: ids.filter((id) => more.includes(id)) };
}
