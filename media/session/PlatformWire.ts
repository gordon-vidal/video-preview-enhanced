import type {
  FolderCarry, HandoffId, OnEndMode, OpenErrorAction, PageEvent, RangeRequestKind, StoredValue,
} from './contracts';
import { folderRailEventOf, type FolderRailEvent } from './FolderRailWire';
import { gotoLinkOf } from './OpenLink';
import { livePrefsOf, sharedPrefsOf } from './PagePrefs';
import { hostSubtitleFilesOf } from './subtitles/TrackCatalog';

/** A platform message as src/ posts it, decoded: what the page platform does with it. */
export type PlatformWire =
  | { readonly type: 'event'; readonly event: PageEvent }
  | { readonly type: 'rail'; readonly event: FolderRailEvent }
  | { readonly type: 'handoff'; readonly id: HandoffId; readonly carry: FolderCarry | null; readonly fromAutoNext: boolean }
  | { readonly type: 'handoffCancel'; readonly id: HandoffId };

/** `wire` null: the platform's message, malformed or with nothing to do; it goes nowhere else. */
export type PlatformWireResult = { readonly owned: false } | { readonly owned: true; readonly wire: PlatformWire | null };

type Rec = { readonly [key: string]: unknown };
type Decoder = (m: Rec) => PlatformWire | null;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (m: Rec, key: string): unknown => (Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const ON_END: readonly OnEndMode[] = ['off', 'loop', 'next'];
const event = (e: PageEvent): PlatformWire => ({ type: 'event', event: e });
const NOT_OWNED: PlatformWireResult = Object.freeze({ owned: false });

export function folderCarryOf(rail: unknown, onEnd: unknown): FolderCarry | null {
  const end = ON_END.find((m) => m === onEnd) ?? null;
  const carry = isRec(rail) ? (rail as { readonly [key: string]: StoredValue }) : null;
  return carry || end ? { onEnd: end, rail: carry } : null;
}

/** src/ matches the answer by this token: a finite number or a non-empty string. */
function handoffIdOf(v: unknown): HandoffId | null {
  return finite(v) || (typeof v === 'string' && v !== '') ? v : null;
}

function actionOf(v: unknown): OpenErrorAction | null {
  if (typeof v === 'string') return v ? { id: v, label: null } : null;
  if (!isRec(v)) return null;
  const id = own(v, 'id');
  const label = own(v, 'label');
  return typeof id === 'string' && id ? { id, label: typeof label === 'string' && label ? label : null } : null;
}

const RANGE_THEN: { readonly [then: string]: RangeRequestKind } = { clip: 'clipRange', ffmpeg: 'ffmpegRange' };

const DECODERS = {
  playbackPrefs: (m) => {
    const prefs = sharedPrefsOf(own(m, 'prefs'));
    return Object.keys(prefs).length ? event({ type: 'sharedPrefs', prefs }) : null;
  },
  prefs: (m) => {
    const prefs = livePrefsOf(own(m, 'prefs'));
    return Object.keys(prefs).length ? event({ type: 'livePrefs', prefs }) : null;
  },
  goto: (m) => {
    const link = gotoLinkOf(m);
    return link ? event({ type: 'goto', link }) : null;
  },
  pauseForTest: () => event({ type: 'pauseForTest' }),
  exportGrab: (m) => {
    const id = own(m, 'id');
    const frame = own(m, 'frame');
    const clip = own(m, 'clipId');
    if (!finite(id) || !finite(frame)) return null;
    return event({ type: 'exportGrab', id, frame, clipId: typeof clip === 'string' && clip ? clip : null });
  },
  abQuery: (m) => {
    const then = own(m, 'then');
    return event({ type: 'abQuery', then: (typeof then === 'string' && Object.prototype.hasOwnProperty.call(RANGE_THEN, then) && RANGE_THEN[then]) || 'exportRange' });
  },
  exportEnd: () => null,
  railHandoff: (m) => {
    const id = handoffIdOf(own(m, 'id'));
    if (id === null) return null;
    return { type: 'handoff', id, carry: folderCarryOf(own(m, 'rail'), own(m, 'onEnd')), fromAutoNext: own(m, 'fromAutoNext') === true };
  },
  railHandoffCancel: (m) => {
    const id = handoffIdOf(own(m, 'id'));
    return id === null ? null : { type: 'handoffCancel', id };
  },
  rail: (m) => {
    const e = folderRailEventOf(m);
    return e ? { type: 'rail', event: e } : null;
  },
  fullscreenConfirm: (m) => {
    const pending = own(m, 'pending');
    return typeof pending === 'boolean' ? event({ type: 'fullscreenConfirm', pending }) : null;
  },
  setVisible: (m) => {
    const visible = own(m, 'visible');
    if (typeof visible !== 'boolean') return null;
    return event({ type: 'visibility', visible, active: own(m, 'active') !== false });
  },
  hideReducedResNotice: () => event({ type: 'noticeDismissed', kind: 'reducedRes' }),
  hideSlowPlaybackNotice: () => event({ type: 'noticeDismissed', kind: 'slowPlayback' }),
  status: (m) => {
    const text = own(m, 'text');
    return typeof text === 'string' ? event({ type: 'openStatus', text }) : null;
  },
  error: (m) => {
    const message = own(m, 'message');
    const hint = own(m, 'hint');
    if (typeof message !== 'string') return null;
    return event({ type: 'openError', message, hint: typeof hint === 'string' ? hint : '', action: actionOf(own(m, 'action')) });
  },
  subs: (m) => {
    const files = hostSubtitleFilesOf(m);
    return files ? event({ type: 'subtitleFiles', ...files }) : null;
  },
} satisfies Record<string, Decoder>;

export type PlatformWireType = keyof typeof DECODERS;

export const PLATFORM_WIRE_TYPES = Object.freeze(Object.keys(DECODERS) as PlatformWireType[]);

export const isPlatformWireType = (type: unknown): type is PlatformWireType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(DECODERS, type);

/** A raw host message, as the page platform takes it: never throws. */
export function platformWireOf(message: unknown): PlatformWireResult {
  if (!isRec(message)) return NOT_OWNED;
  const type = own(message, 'type');
  return isPlatformWireType(type) ? { owned: true, wire: DECODERS[type](message) } : NOT_OWNED;
}
