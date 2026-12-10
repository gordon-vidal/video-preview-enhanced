import type { Tried } from './bench-args';

export const STATE_KEY = 'videoPreviewEnhanced.probe';

/** One decode class's outcome: the chosen method (null: none works) and every method tried. */
export interface ClassResult {
  readonly method: string | null;
  readonly fps: number;
  readonly realtimeFactor: number;
  readonly sw: number;
  readonly bpp: number;
  readonly tried: readonly Tried[];
}

/** A whole benchmark run as globalState keeps it. */
export interface BenchRecord {
  /** fingerprint(): ffmpeg, GPUs, drivers, OS and the GPU switch; a change means testing again. */
  readonly fp: string;
  readonly ffmpeg: string | undefined;
  readonly ffmpegPath: string;
  readonly gpus: readonly string[];
  readonly at: number;
  readonly secs: number;
  readonly maxHeight: number;
  /** False when cancelled: such a record is shown but never used. */
  readonly complete: boolean;
  readonly results: Readonly<Record<string, ClassResult>>;
  /** Run with GPU decoding switched off (the record then only counts while it stays off). */
  readonly cpuOnly?: boolean;
}

/** The slice of a VS Code Memento the records need. */
export interface RecordState {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

const asRecord = (value: unknown): BenchRecord | null =>
  value && typeof value === 'object' ? (value as BenchRecord) : null;

/** The stored record when it was a complete run on this machine and ffmpeg (`fp`); else null. */
export function stored(state: RecordState, fp: string): BenchRecord | null {
  const r = asRecord(state.get(STATE_KEY));
  return r && r.fp === fp && r.complete ? r : null;
}

export function latest(state: RecordState): BenchRecord | null {
  return asRecord(state.get(STATE_KEY));
}

export function save(state: RecordState, record: BenchRecord): PromiseLike<void> {
  return state.update(STATE_KEY, record);
}

type TableRow = Pick<ClassResult, 'method' | 'fps' | 'realtimeFactor'> & {
  readonly tried: readonly Pick<Tried, 'method' | 'ok' | 'fps' | 'fallback'>[];
};

/** The record as a text table for the output channel. */
export function table(
  record: Pick<BenchRecord, 'gpus'> &
    Partial<Pick<BenchRecord, 'ffmpeg' | 'secs'>> & { readonly results: Readonly<Record<string, TableRow>> },
): string {
  const rows = [
    `ffmpeg probe (${record.ffmpeg ? record.ffmpeg.replace(/ Copyright.*/, '') : '?'}; ${record.gpus.join(', ') || 'no GPU found'}${record.secs ? `; ${record.secs} s` : ''})`,
  ];
  rows.push('class            method     fps  x real time  (all tried)');
  for (const [cls, r] of Object.entries(record.results)) {
    rows.push(
      `${cls.padEnd(16)} ${String(r.method || '-').padEnd(9)} ${String(r.fps).padStart(5)}  ${String(r.realtimeFactor).padStart(5)}×  ` +
        `(${r.tried.map((t) => `${t.method} ${t.ok ? t.fps : t.fallback ? 'fallback' : 'fail'}`).join(', ')})`,
    );
  }
  return rows.join('\n');
}
