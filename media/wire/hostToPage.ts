import * as v from 'valibot';
import {
  bool,
  bytes,
  drop,
  finite,
  index,
  list,
  looseRecord,
  need,
  opaque,
  openRecord,
  orDefault,
  read,
  record,
  safeInt,
  slots,
  str,
  typeOf,
  u8,
  wireBytes,
  items,
  type Wire,
} from './schema';

/** src/thumbhost.js SWEEP_MAX: a sweep never answers with more pictures. */
export const MAX_THUMB_PICTURES = 240;
/** Grid.clampMax (media/playback/compare-grid.ts): the page has no more tile keys. */
export const MAX_WIRE_CLIPS = 16;
/** src/unified-sources.js cuts each HLS variant's codecs to this. */
export const MAX_CODECS_CHARS = 80;

const lit = <T extends string>(type: T) => v.literal(type);
const tag = { clipId: drop(str), key: drop(str) };

/** A clip as src/unified-session.js clipDescriptor describes it; never its path or URI. */
const clip = looseRecord({
  clipId: drop(str),
  id: drop(str),
  label: drop(str),
  name: drop(str),
  size: drop(finite),
  duration: drop(finite),
  fps: drop(finite),
  frames: drop(finite),
  width: drop(finite),
  height: drop(finite),
  rotation: drop(finite),
  hasAudio: drop(bool),
  native: drop(bool),
  hostPreviews: drop(bool),
  codec: drop(str),
  kind: drop(str),
});

const picture = record({ rel: finite, data: wireBytes });

/** Where a frame link points: a frame (0-based) or a time in seconds; `mode` how it was written. */
export interface GotoTarget {
  readonly mode?: string;
  readonly frame?: number;
  readonly t?: number;
}

/** A subtitle file or track as src/ lists it; media/session/subtitles/TrackCatalog.ts reads each. */
export interface SubtitleFileWire {
  readonly id?: string;
  readonly name: string;
  readonly data: string | Uint8Array | ArrayBuffer;
  readonly lang?: string;
  readonly title?: string;
  readonly flags?: readonly string[];
  readonly exact?: boolean;
  readonly auto?: boolean;
  readonly stream?: boolean;
}

const variant = record({
  id: index,
  width: finite,
  height: finite,
  bandwidth: finite,
  codecs: orDefault(
    v.pipe(
      str,
      v.transform((s) => s.slice(0, MAX_CODECS_CHARS)),
    ),
    '',
  ),
});

const prefsMessage = <T extends string>(type: T) => looseRecord({ type: lit(type), prefs: need(openRecord()) });
const nothing = <T extends string>(type: T) => record({ type: lit(type) });
const numeric = drop(v.union([v.number(), str]));
const nullableNumber = drop(v.nullable(v.number()));

const railEntry = record({ id: str, name: str, kind: str });
const railPatch = record({
  id: str,
  duration: nullableNumber,
  size: nullableNumber,
  mtime: nullableNumber,
  width: nullableNumber,
  height: nullableNumber,
  codec: drop(v.nullable(str)),
});

/**
 * Every message src/ posts to the page (and `open`, from the simulated host), each read field by field from its own
 * keys: a malformed field is dropped, so each reader decides what its message needs.
 */
export const HOST_TO_PAGE = {
  // The engine host's replies (media/platform/vscode-host-replies.ts).
  block: record({
    type: lit('block'),
    ...tag,
    page: need(finite),
    pos: need(finite),
    data: need(u8),
    error: drop(str),
  }),
  thumb: record({
    type: lit('thumb'),
    ...tag,
    page: drop(finite),
    id: need(finite),
    rel: drop(finite),
    w: drop(finite),
    h: drop(finite),
    cpu: drop(finite),
    fmt: drop(str),
    gpu: drop(str),
    data: drop(wireBytes),
    next: drop(picture),
    more: drop(slots(picture, MAX_THUMB_PICTURES)),
    end: drop(v.literal(true)),
    kn: drop(v.null()),
  }),
  nd: looseRecord({ type: lit('nd'), ...tag, m: need(looseRecord({ type: str })) }),
  ndv: looseRecord({
    type: lit('ndv'),
    gen: need(finite),
    t: need(finite),
    src: drop(finite),
    w: need(finite),
    h: need(finite),
    ys: need(finite),
    data: need(u8),
  }),
  nda: looseRecord({
    type: lit('nda'),
    gen: need(finite),
    t: need(finite),
    rate: drop(finite),
    n: need(finite),
    data: need(u8),
  }),
  resize: looseRecord({ type: lit('resize'), ...tag, tiles: drop(v.array(v.union([str, v.number()]))) }),

  // The page platform's (media/session/PlatformWire.ts).
  playbackPrefs: prefsMessage('playbackPrefs'),
  prefs: prefsMessage('prefs'),
  goto: record({ type: lit('goto'), clipId: drop(str), frame: drop(finite), t: drop(finite), mode: drop(str) }),
  pauseForTest: nothing('pauseForTest'),
  exportGrab: record({ type: lit('exportGrab'), id: need(finite), frame: need(finite), clipId: drop(str) }),
  abQuery: record({ type: lit('abQuery'), then: drop(str) }),
  exportEnd: nothing('exportEnd'),
  railHandoff: record({
    type: lit('railHandoff'),
    id: need(v.union([finite, str])),
    rail: drop(openRecord()),
    onEnd: drop(str),
    fromAutoNext: drop(bool),
  }),
  railHandoffCancel: record({ type: lit('railHandoffCancel'), id: need(v.union([finite, str])) }),
  rail: record({
    type: lit('rail'),
    op: need(str),
    gen: drop(finite),
    crumb: drop(str),
    root: drop(bool),
    entries: drop(list(railEntry)),
    current: drop(v.nullable(str)),
    error: drop(v.nullable(str)),
    from: drop(v.nullable(str)),
    members: drop(list(str)),
    count: numeric,
    patches: drop(list(railPatch)),
    index: numeric,
    ids: drop(list(str)),
    layout: drop(str),
    open: drop(bool),
  }),
  fullscreenConfirm: record({ type: lit('fullscreenConfirm'), pending: need(bool) }),
  setVisible: record({ type: lit('setVisible'), visible: need(bool), active: drop(bool) }),
  frameCache: record({ type: lit('frameCache'), mb: need(v.union([v.literal('auto'), finite])) }),
  hideReducedResNotice: nothing('hideReducedResNotice'),
  hideSlowPlaybackNotice: nothing('hideSlowPlaybackNotice'),
  status: record({ type: lit('status'), text: need(str) }),
  error: record({
    type: lit('error'),
    message: need(str),
    hint: drop(str),
    action: drop(v.union([str, record({ id: drop(str), label: drop(str) })])),
  }),
  subs: record({
    type: lit('subs'),
    ...tag,
    files: drop(items<SubtitleFileWire>()),
    tracks: drop(items<SubtitleFileWire>()),
    select: drop(bool),
    restore: drop(bool),
  }),

  // The session's own (media/session/VsCodeHostRoute.ts).
  toast: record({ type: lit('toast'), text: need(str), ms: drop(finite) }),
  capture: record({ type: lit('capture'), on: need(bool) }),
  fullscreen: record({ type: lit('fullscreen'), active: need(bool) }),

  // Compare tiles (media/session/VsCodeHostAdapter.ts tileMessageOf).
  openVideo: record({
    type: lit('openVideo'),
    clipId: need(str),
    label: drop(str),
    clip: drop(clip),
    compare: drop(bool),
    replace: drop(bool),
    forceNewTab: drop(bool),
  }),
  replaceTile: record({
    type: lit('replaceTile'),
    oldId: need(str),
    newId: need(str),
    label: drop(str),
    clip: drop(clip),
    reload: drop(bool),
    autoPlay: drop(bool),
  }),
  removeVideo: record({ type: lit('removeVideo'), clipId: need(str) }),

  // The page root's (media/session/VsCodePageWire.ts).
  sessionState: record({
    type: lit('sessionState'),
    clips: need(list(clip, MAX_WIRE_CLIPS)),
    order: need(list(str, MAX_WIRE_CLIPS)),
    capture: need(bool),
    maxVideos: need(finite),
    sourceKind: drop(str),
    goto: drop(opaque<GotoTarget>()),
    savedPos: drop(opaque<{ readonly t: number; readonly d: number }>()),
    railCarry: drop(opaque<unknown>()),
    fromAutoNext: drop(bool),
  }),
  open: record({ type: lit('open'), clips: need(list(clip, MAX_WIRE_CLIPS)) }),
  libav: record({ type: lit('libav'), ...tag, index: drop(index), meta: need(openRecord()) }),
  frame: record({ type: lit('frame'), ...tag, index: need(index), data: need(bytes), req: drop(index) }),
  exactFrame: looseRecord({ type: lit('exactFrame'), ...tag, reqId: need(safeInt), t: drop(finite) }),
  stream: record({
    type: lit('stream'),
    ...tag,
    quality: drop(
      record({ pick: drop(v.union([v.literal('auto'), index])), current: drop(index), variants: list(variant) }),
    ),
  }),

  // Read by no page part: ffmpegState by none, debug by media/debug-probe.js's own window listener.
  ffmpegState: record({ type: lit('ffmpegState'), installed: need(bool), offer: need(bool), mb: drop(finite) }),
  debug: looseRecord({ type: lit('debug'), action: drop(str) }),
  /** Bytes whose way to the page is timed (src/ts/viewer/panel-link.ts); nothing reads them. */
  linkProbe: record({ type: lit('linkProbe'), pad: drop(bytes) }),
} as const;

type Schemas = typeof HOST_TO_PAGE;
export type HostToPageType = keyof Schemas;
/** A message as src/ posts it. */
export type HostToPage<T extends HostToPageType = HostToPageType> = { [K in T]: v.InferInput<Schemas[K]> }[T];
/** A message as a page reader gets it: own keys, each field well-formed or absent. */
export type HostToPageRead<T extends HostToPageType = HostToPageType> = { [K in T]: v.InferOutput<Schemas[K]> }[T];
export type WireClipRecord = v.InferOutput<typeof clip>;

export const HOST_TO_PAGE_TYPES = Object.freeze(Object.keys(HOST_TO_PAGE) as HostToPageType[]);
/** The notices src/ hides by posting their id as the type (src/ts/activation/viewer-deps.ts NOTICE_KEYS, src/ts/viewer/viewer-prefs.ts NOTICES). */
export const HIDE_NOTICE_TYPES = Object.freeze([
  'hideReducedResNotice',
  'hideSlowPlaybackNotice',
] as const satisfies readonly HostToPageType[]);

export type HideNoticeType = (typeof HIDE_NOTICE_TYPES)[number];

export const isHostToPageType = (type: unknown): type is HostToPageType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(HOST_TO_PAGE, type);

/** A raw message of type `type`, read by its schema; null when it is another type or malformed. Never throws. */
export function readHostToPage<T extends HostToPageType>(type: T, message: unknown): HostToPageRead<T> | null {
  if (typeOf(message) !== type) return null;
  return read(HOST_TO_PAGE[type] as Wire<unknown, HostToPageRead<T>>, message);
}

/** A decoder for one type: the raw message read by its schema, then by `then`; null when either finds it malformed. */
export function decoderFor<T extends HostToPageType, R>(type: T, then: (m: HostToPageRead<T>) => R | null) {
  return (message: unknown): R | null => {
    const m = readHostToPage(type, message);
    return m === null ? null : then(m);
  };
}
