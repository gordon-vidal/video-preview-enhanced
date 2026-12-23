export interface Drawn<S> {
  readonly n: number | null;
  readonly ms: number;
  readonly windowMs: number;
  readonly loudest: S;
}

export function judgeLoop<S>(o: {
  a: number;
  b: number;
  passes: number;
  presented: readonly Drawn<S>[];
  screen: readonly number[];
  heard: (loudest: S) => boolean;
}): Drawn<S>[][];
