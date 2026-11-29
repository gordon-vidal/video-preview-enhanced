import { signal, type ReadonlySignal, type Signal } from '@preact/signals-core';
import type { IStateStorage, OnEndMode, PictureMode, RailLayout, SessionPrefs, StoredValue, TranscodeMode } from './contracts';
import { SUB_SIZE_DEFAULT, subtitleBackgroundOf, subtitleSizeOf } from './subtitles/SubtitleSettings';

export const RATE_MIN = 0.25;
export const RATE_MAX = 4;
export const RAIL_WIDTH_MIN = 160;
export const RAIL_WIDTH_MAX = 480;
export const RAIL_COLUMNS_MAX = 4;

const STORAGE_KEY = 'vpe.session.prefs';
const ON_END: readonly OnEndMode[] = ['off', 'loop', 'next'];
const PICTURE: readonly PictureMode[] = ['fit', 'fill', 'stretch', 'actual'];
const TRANSCODE: readonly TranscodeMode[] = ['auto', 'always', 'off'];
const RAIL_LAYOUT: readonly RailLayout[] = ['list', 'grid'];

export const DEFAULT_PREFS: SessionPrefs = {
  rate: 1, volume: 0.85, muted: false, onEnd: 'off', picture: 'fit', transcode: 'auto',
  railWidth: 240, railColumns: 1, railLayout: 'list', subSize: SUB_SIZE_DEFAULT, subBg: 'outline',
};

const oneOf = <T extends string>(list: readonly T[], v: unknown, fallback: T): T =>
  (list as readonly unknown[]).includes(v) ? (v as T) : fallback;

const num = (v: unknown, lo: number, hi: number, fallback: number): number =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback);

/** The 0.05 steps of the speed slider (media/controls.js clampRate). */
export const clampRate = (r: number): number => Math.min(RATE_MAX, Math.max(RATE_MIN, Math.round(r * 20) / 20));

function sanitize(raw: Readonly<Record<string, unknown>>, base: SessionPrefs): SessionPrefs {
  return {
    rate: typeof raw['rate'] === 'number' && Number.isFinite(raw['rate']) ? clampRate(raw['rate']) : base.rate,
    volume: num(raw['volume'], 0, 1, base.volume),
    muted: typeof raw['muted'] === 'boolean' ? raw['muted'] : base.muted,
    onEnd: oneOf(ON_END, raw['onEnd'], base.onEnd),
    picture: oneOf(PICTURE, raw['picture'], base.picture),
    transcode: oneOf(TRANSCODE, raw['transcode'], base.transcode),
    railWidth: Math.round(num(raw['railWidth'], RAIL_WIDTH_MIN, RAIL_WIDTH_MAX, base.railWidth)),
    railColumns: Math.round(num(raw['railColumns'], 1, RAIL_COLUMNS_MAX, base.railColumns)),
    railLayout: oneOf(RAIL_LAYOUT, raw['railLayout'], base.railLayout),
    subSize: typeof raw['subSize'] === 'number' ? subtitleSizeOf(raw['subSize']) ?? base.subSize : base.subSize,
    subBg: subtitleBackgroundOf(raw['subBg']) ?? base.subBg,
  };
}

const isRecord = (v: StoredValue | undefined): v is { readonly [key: string]: StoredValue } =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Shared viewer preferences: every write is sanitized, so no caller can store an out-of-range value. */
export class PreferencesStore {
  private readonly state: Signal<SessionPrefs>;

  constructor(private readonly storage: IStateStorage) {
    const stored = storage.read(STORAGE_KEY);
    this.state = signal(isRecord(stored) ? sanitize(stored, DEFAULT_PREFS) : DEFAULT_PREFS);
  }

  get prefs(): ReadonlySignal<SessionPrefs> {
    return this.state;
  }

  update(patch: Partial<SessionPrefs>): void {
    const next = sanitize(patch, this.state.peek());
    const prev = this.state.peek();
    if ((Object.keys(next) as (keyof SessionPrefs)[]).every((k) => next[k] === prev[k])) return;
    this.state.value = next;
    this.storage.write(STORAGE_KEY, { ...next });
  }
}
