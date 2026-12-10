import { decoderFor, type HostToPageRead } from '../wire/hostToPage';
import { hasKey, isRec, typeOf } from '../wire/schema';
import type {
  FolderCarry,
  HandoffId,
  OnEndMode,
  OpenErrorAction,
  PageEvent,
  RangeRequestKind,
  StoredValue,
} from './contracts';
import { folderRailEventOf, type FolderRailEvent } from './FolderRailWire';
import { gotoLinkOf } from './OpenLink';
import { livePrefsOf, sharedPrefsOf } from './PagePrefs';
import { hostSubtitleFilesOf } from './subtitles/TrackCatalog';

/** A platform message as src/ posts it, decoded: what the page platform does with it. */
export type PlatformWire =
  | { readonly type: 'event'; readonly event: PageEvent }
  | { readonly type: 'rail'; readonly event: FolderRailEvent }
  | {
      readonly type: 'handoff';
      readonly id: HandoffId;
      readonly carry: FolderCarry | null;
      readonly fromAutoNext: boolean;
    }
  | { readonly type: 'handoffCancel'; readonly id: HandoffId };

/** `wire` null: the platform's message, malformed or with nothing to do; it goes nowhere else. */
export type PlatformWireResult =
  | { readonly owned: false }
  | { readonly owned: true; readonly wire: PlatformWire | null };

const ON_END: readonly OnEndMode[] = ['off', 'loop', 'next'];
const event = (e: PageEvent): PlatformWire => ({ type: 'event', event: e });
const NOT_OWNED: PlatformWireResult = Object.freeze({ owned: false });

export function folderCarryOf(rail: unknown, onEnd: unknown): FolderCarry | null {
  const end = ON_END.find((m) => m === onEnd) ?? null;
  const carry = isRec(rail) ? (rail as { readonly [key: string]: StoredValue }) : null;
  return carry || end ? { onEnd: end, rail: carry } : null;
}

/** src/ matches the answer by this token: a finite number or a non-empty string. */
const handoffIdOf = (id: number | string | undefined): HandoffId | null => (id === undefined || id === '' ? null : id);

function actionOf(action: HostToPageRead<'error'>['action']): OpenErrorAction | null {
  if (typeof action === 'string') return action ? { id: action, label: null } : null;
  return action?.id ? { id: action.id, label: action.label || null } : null;
}

const RANGE_THEN: { readonly [then: string]: RangeRequestKind } = { clip: 'clipRange', ffmpeg: 'ffmpegRange' };

const DECODERS = {
  playbackPrefs: decoderFor('playbackPrefs', (m) => {
    const prefs = sharedPrefsOf(m.prefs);
    return Object.keys(prefs).length ? event({ type: 'sharedPrefs', prefs }) : null;
  }),
  prefs: decoderFor('prefs', (m) => {
    const prefs = livePrefsOf(m.prefs);
    return Object.keys(prefs).length ? event({ type: 'livePrefs', prefs }) : null;
  }),
  goto: decoderFor('goto', (m) => {
    const link = gotoLinkOf(m);
    return link ? event({ type: 'goto', link }) : null;
  }),
  pauseForTest: decoderFor('pauseForTest', () => event({ type: 'pauseForTest' })),
  exportGrab: decoderFor('exportGrab', (m) => {
    if (m.id === undefined || m.frame === undefined) return null;
    return event({ type: 'exportGrab', id: m.id, frame: m.frame, clipId: m.clipId || null });
  }),
  abQuery: decoderFor('abQuery', (m) =>
    event({ type: 'abQuery', then: (hasKey(RANGE_THEN, m.then) && RANGE_THEN[m.then]) || 'exportRange' }),
  ),
  exportEnd: decoderFor('exportEnd', () => null),
  railHandoff: decoderFor('railHandoff', (m) => {
    const id = handoffIdOf(m.id);
    if (id === null) return null;
    return { type: 'handoff', id, carry: folderCarryOf(m.rail, m.onEnd), fromAutoNext: m.fromAutoNext === true };
  }),
  railHandoffCancel: decoderFor('railHandoffCancel', (m) => {
    const id = handoffIdOf(m.id);
    return id === null ? null : { type: 'handoffCancel', id };
  }),
  rail: (m: unknown): PlatformWire | null => {
    const e = folderRailEventOf(m);
    return e ? { type: 'rail', event: e } : null;
  },
  fullscreenConfirm: decoderFor('fullscreenConfirm', (m) =>
    m.pending === undefined ? null : event({ type: 'fullscreenConfirm', pending: m.pending }),
  ),
  setVisible: decoderFor('setVisible', (m) =>
    m.visible === undefined ? null : event({ type: 'visibility', visible: m.visible, active: m.active !== false }),
  ),
  frameCache: decoderFor('frameCache', (m) => (m.mb === undefined ? null : event({ type: 'frameCache', mb: m.mb }))),
  hideReducedResNotice: decoderFor('hideReducedResNotice', () =>
    event({ type: 'noticeDismissed', kind: 'reducedRes' }),
  ),
  hideSlowPlaybackNotice: decoderFor('hideSlowPlaybackNotice', () =>
    event({ type: 'noticeDismissed', kind: 'slowPlayback' }),
  ),
  status: decoderFor('status', (m) => (m.text === undefined ? null : event({ type: 'openStatus', text: m.text }))),
  error: decoderFor('error', (m) => {
    if (m.message === undefined) return null;
    return event({ type: 'openError', message: m.message, hint: m.hint ?? '', action: actionOf(m.action) });
  }),
  subs: decoderFor('subs', (m) => {
    const files = hostSubtitleFilesOf(m);
    return files ? event({ type: 'subtitleFiles', ...files }) : null;
  }),
} satisfies Record<string, (m: unknown) => PlatformWire | null>;

export type PlatformWireType = keyof typeof DECODERS;

export const PLATFORM_WIRE_TYPES = Object.freeze(Object.keys(DECODERS) as PlatformWireType[]);

export const isPlatformWireType = (type: unknown): type is PlatformWireType => hasKey(DECODERS, type);

/** A raw host message, as the page platform takes it: never throws. */
export function platformWireOf(message: unknown): PlatformWireResult {
  const type = typeOf(message);
  return isPlatformWireType(type) ? { owned: true, wire: DECODERS[type](message) } : NOT_OWNED;
}
