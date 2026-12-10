export const LIVE_MESSAGE =
  'Video Preview: Live transcode re-times the picture, so A and B cannot be used for an exact clip. ' +
  'Switch to the original video and set A and B again.';
export const NATIVE_MESSAGE =
  "Video Preview: this ffmpeg cannot report the picture's own times, so A and B cannot be used for an exact clip. " +
  'Switch to the built-in decoder (setting videoPreviewEnhanced.decoder) and set A and B again.';

/** An A-B range in player time; `native` marks one set on pictures re-timed by the native ffmpeg. */
export interface JobRange {
  readonly a: number;
  readonly b: number;
  readonly early: number;
  readonly native?: boolean;
}

/** A clip job as far as the refusal check reads it. */
export interface RangedJob {
  readonly tile?: number;
  readonly range?: Partial<JobRange> | null;
}

/** Why the marks cannot make an exact clip: `label` is the fix button (null: none), `tiles` the live-transcoded tiles. */
export interface ClipRefusal {
  message: string;
  label: string | null;
  tiles: number[];
}

export interface CompareClip<U> {
  readonly id: string;
  readonly uri: U;
}

export interface CompareClipJob<U> {
  uri: U;
  letter: string;
  tile: number;
  range: JobRange;
}

type Ranged = RangedJob & { readonly range: Partial<JobRange> };

const hasRange = (j: RangedJob): j is Ranged => !!j.range;

export function syntheticRefusal(
  jobs: readonly RangedJob[],
  liveTiles: readonly number[] = [],
  compare = false,
): ClipRefusal | null {
  const ranged = jobs.filter(hasRange);
  if (!ranged.length || !ranged.every((j) => j.range.native)) return null;
  const tiles = ranged.map((j) => j.tile ?? 0).filter((i) => liveTiles.includes(i));
  if (tiles.length) return { message: LIVE_MESSAGE, label: 'Use original video', tiles };
  return { message: NATIVE_MESSAGE, label: compare ? null : 'Switch to built-in decoder', tiles: [] };
}

const field = (value: unknown, key: string): unknown =>
  (typeof value === 'object' || typeof value === 'function') && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** One job per clip that has a valid A-B range in `ranges` (the page's `{ clipId, range }` entries). */
export function compareClipJobs<U>(
  clips: readonly CompareClip<U>[],
  ranges: unknown,
  letters: readonly string[],
): CompareClipJob<U>[] {
  const list: readonly unknown[] = Array.isArray(ranges) ? ranges : [];
  const jobs: CompareClipJob<U>[] = [];
  clips.forEach((c, tile) => {
    const e = list.find((x) => !!x && typeof x === 'object' && field(x, 'clipId') === c.id);
    const r = e && field(e, 'range');
    if (!r) return;
    const a = field(r, 'a');
    const b = field(r, 'b');
    if (!finite(a) || !finite(b) || b < a) return;
    const rawEarly = field(r, 'early');
    const early = finite(rawEarly) && rawEarly >= 0 ? rawEarly : 0;
    jobs.push({
      uri: c.uri,
      letter: letters[tile] || String(tile + 1),
      tile,
      range: { a, b, early, ...(field(r, 'native') ? { native: true } : {}) },
    });
  });
  return jobs;
}
