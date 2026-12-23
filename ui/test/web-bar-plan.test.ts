import { describe, expect, it } from 'vitest';
import { planBar } from '../src/workbench/web/barPlan';

const ITEMS = [
  { id: 'time', width: 140, upper: true },
  { id: 'volume', width: 44, upper: false },
  { id: 'full', width: 44, upper: false },
  { id: 'speed', width: 44, upper: true },
  { id: 'ruler', width: 44, upper: false },
] as const;
const FIXED = 178;
const GAP = 2;
const ALL = FIXED + ITEMS.reduce((sum, i) => sum + i.width + GAP, 0);

describe('touch bar plan', () => {
  it('uses one row exactly as long as everything fits it', () => {
    expect(planBar(ALL, FIXED, GAP, ITEMS)).toMatchObject({ oneRow: true, more: [] });
    expect(planBar(ALL - 1, FIXED, GAP, ITEMS)).toEqual({
      oneRow: false,
      upper: ['time', 'speed'],
      lower: ['volume', 'full', 'ruler'],
      more: [],
    });
  });

  it('moves the least important control out first, and never a more important one before it', () => {
    const lowerRow = FIXED + 3 * (44 + GAP);
    expect(planBar(lowerRow - 1, FIXED, GAP, ITEMS).more).toEqual(['ruler']);
    expect(planBar(lowerRow - 47, FIXED, GAP, ITEMS).more).toEqual(['full', 'ruler']);
    expect(planBar(180, FIXED, GAP, ITEMS).more).toEqual(['volume', 'full', 'speed', 'ruler']);
  });

  it('keeps one row before the first measurement', () => {
    expect(planBar(0, FIXED, GAP, ITEMS).oneRow).toBe(true);
  });
});
