import type { LivePrefs, SavedPage, SharedPlaybackPrefs, StoredValue, TimeMode } from './contracts';

type Rec = { readonly [key: string]: unknown };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;

const storedOf = (v: unknown): StoredValue | undefined => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (Array.isArray(v)) return v.map((x) => storedOf(x) ?? null);
  if (isRec(v)) {
    const out: { [key: string]: StoredValue } = {};
    for (const [k, x] of Object.entries(v)) { const s = storedOf(x); if (s !== undefined) out[k] = s; }
    return out;
  }
  return undefined;
};

export function sharedPrefsOf(v: unknown): SharedPlaybackPrefs {
  const out: Mutable<SharedPlaybackPrefs> = {};
  if (!isRec(v)) return out;
  const vol = Number(v['volume']);
  if (v['volume'] !== undefined && Number.isFinite(vol) && vol >= 0 && vol <= 1) out.volume = Math.round(vol * 100) / 100;
  const rate = Number(v['rate']);
  if (v['rate'] !== undefined && Number.isFinite(rate) && rate > 0) out.rate = rate;
  const timeMode = v['timeMode'];
  if (timeMode === 0 || timeMode === 1 || timeMode === 2) out.timeMode = timeMode satisfies TimeMode;
  if (typeof v['muted'] === 'boolean') out.muted = v['muted'];
  if (v['stepSize'] !== undefined) { const s = storedOf(v['stepSize']); if (s !== undefined) out.stepSize = s; }
  const sub = Number(v['subSize']);
  if (v['subSize'] !== undefined && Number.isFinite(sub) && sub >= 50 && sub <= 250) out.subSize = Math.round(sub / 10) * 10;
  if (v['subBg'] === 'outline' || v['subBg'] === 'box') out.subBg = v['subBg'];
  return out;
}

/** Fields the message leaves out stay out. */
export function livePrefsOf(v: unknown): LivePrefs {
  const out: Mutable<LivePrefs> = {};
  if (!isRec(v)) return out;
  if (typeof v['autoplay'] === 'boolean') out.autoplay = v['autoplay'];
  const jump = storedOf(v['jump']);
  if (isRec(jump) && !Array.isArray(jump)) out.jump = { ...(jump as { readonly [key: string]: StoredValue }) };
  if (v['stepButtons'] !== undefined) out.stepButtons = v['stepButtons'] === 'jump' ? 'jump' : 'frame';
  if (v['transcode']) out.transcode = String(v['transcode']);
  if (v['transcodeMaxBitrate'] !== undefined) out.transcodeMaxBitrate = Number(v['transcodeMaxBitrate']) || 0;
  if (v['transcodeResolution'] !== undefined) out.transcodeResolution = Number(v['transcodeResolution']) || 0;
  return out;
}

/** The prefs as saved page fields: unset ones stay out. */
export function savedOf(prefs: SharedPlaybackPrefs): SavedPage {
  const out: { [key: string]: StoredValue } = {};
  for (const [k, v] of Object.entries(prefs) as [string, StoredValue | undefined][]) if (v !== undefined) out[k] = v;
  return out;
}
