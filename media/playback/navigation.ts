/**
 * Paused picture steps in the order asked. Adjacent runs go opposite ways: only steps the same way merge, because
 * clamping at the first or last picture cannot tell +1 +1 from +2, but it can tell +1 -1 from nothing.
 */
export type StepRuns = readonly number[];

export const NO_STEPS: StepRuns = Object.freeze([]);

/** What a tile is still asked to move to: the latest seek (it supersedes all before it), then the steps after it. */
export interface Navigation<S> {
  readonly seek: S | null;
  readonly steps: StepRuns;
}

export type Move<S> = { readonly kind: 'seek'; readonly seek: S } | { readonly kind: 'step'; readonly steps: number };

export const IDLE: Navigation<never> = Object.freeze({ seek: null, steps: NO_STEPS });

export function appendStep(runs: StepRuns, k: number): StepRuns {
  if (!Number.isSafeInteger(k)) throw new RangeError('A step is a whole number of pictures');
  if (k === 0) return runs;
  const last = runs[runs.length - 1];
  if (last !== undefined && Math.sign(last) === Math.sign(k)) return Object.freeze([...runs.slice(0, -1), last + k]);
  return Object.freeze([...runs, k]);
}

export function appendSteps(runs: StepRuns, more: StepRuns): StepRuns {
  return more.reduce(appendStep, runs);
}

export function navigate<S>(nav: Navigation<S>, move: Move<S>): Navigation<S> {
  if (move.kind === 'seek') return Object.freeze({ seek: move.seek, steps: NO_STEPS });
  return Object.freeze({ seek: nav.seek, steps: appendStep(nav.steps, move.steps) });
}

export function idle<S>(nav: Navigation<S>): boolean {
  return nav.seek === null && nav.steps.length === 0;
}

/** The next move to attempt and what remains after it lands; null when there is nothing to move. */
export function nextMove<S>(nav: Navigation<S>): { readonly move: Move<S>; readonly rest: Navigation<S> } | null {
  if (nav.seek !== null) {
    return { move: { kind: 'seek', seek: nav.seek }, rest: Object.freeze({ seek: null, steps: nav.steps }) };
  }
  const [first, ...rest] = nav.steps;
  if (first === undefined) return null;
  return { move: { kind: 'step', steps: first }, rest: Object.freeze({ seek: null, steps: Object.freeze(rest) }) };
}
