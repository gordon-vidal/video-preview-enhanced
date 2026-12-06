import * as v from 'valibot';
import { bool, drop, finite, items, looseRecord, opaque, openRecord, read, str, typeOf, type Wire } from './schema';

const lit = <T extends string>(type: T) => v.literal(type);
/** What the page's adapter adds to every message: the page it answers for and its boot. */
const envelope = { page: drop(finite), boot: drop(str) };
const tag = { clipId: drop(str), key: drop(str) };
const message = <T extends string, const E extends v.ObjectEntries>(type: T, entries: E) =>
  looseRecord({ type: lit(type), ...envelope, ...entries });
const tagged = <T extends string>(type: T) => message(type, tag);

/** A Compare tile reference in a tile list: its id, or older pages' `{ clipId }` / `{ id }`. */
type TileRef = string | { readonly clipId?: string; readonly id?: string };

const tileSize = looseRecord({
  w: drop(finite), h: drop(finite), n: drop(finite), cols: drop(finite), rows: drop(finite), layout: drop(str),
  zoom: drop(finite), rate: drop(finite), factor: drop(finite), aspect: drop(finite), actual: drop(bool),
  tiles: drop(items<{ readonly clipId: string; readonly w: number; readonly h: number }>()),
});
const tileList = drop(items<TileRef>());
const ids = drop(items<string>());
const prefs = {
  prefs: drop(openRecord()), volume: drop(finite), rate: drop(finite), timeMode: drop(v.union([v.number(), str])),
  stepSize: drop(v.nullable(str)), muted: drop(bool),
};
const range = { ...tag, range: drop(openRecord()) };

/**
 * Every message the page posts that src/unified-session.js (or src/extension.js onPageMessage) reads. Each field is
 * read from the message's own keys and dropped when malformed; other own, safe keys ride along to the handler.
 */
export const PAGE_TO_HOST = {
  ready: message('ready', { tile: drop(tileSize), origin: drop(str), view: drop(looseRecord({ w: finite, h: finite })) }),
  tiles: message('tiles', { tabId: drop(str), tiles: tileList, order: tileList, clips: tileList, current: drop(v.nullable(str)), capture: drop(bool) }),
  tileOrder: message('tileOrder', { order: ids, current: drop(v.nullable(str)) }),
  tileSize: message('tileSize', { ...tag, tile: drop(tileSize), w: drop(finite), h: drop(finite) }),
  capture: message('capture', { on: drop(bool), capture: drop(bool) }),
  pickVideo: message('pickVideo', { exclude: ids, t: drop(finite) }),
  comparePick: message('comparePick', { exclude: ids, t: drop(finite) }),
  replaceVideo: message('replaceVideo', { oldId: drop(str), clipId: drop(str), exclude: ids }),
  leaveCompare: message('leaveCompare', { keepId: drop(str), clipId: drop(str), t: drop(finite) }),
  playbackPrefs: message('playbackPrefs', prefs),
  copyText: message('copyText', { text: drop(str) }),
  copyFrame: tagged('copyFrame'),
  copyLink: message('copyLink', { ...tag, frame: drop(finite), t: drop(finite), id: drop(finite) }),
  saveFrame: message('saveFrame', { ...tag, frame: drop(finite), data: drop(opaque<unknown>()) }),
  exportFrame: message('exportFrame', {
    ...tag, id: drop(finite), frame: drop(finite), data: drop(opaque<unknown>()), error: drop(str),
  }),
  exportRange: message('exportRange', range),
  clipRange: message('clipRange', range),
  ffmpegRange: message('ffmpegRange', range),
  grabExactFrame: message('grabExactFrame', { ...tag, reqId: drop(finite), t: drop(finite), frame: drop(finite) }),
  pos: message('pos', { ...tag, t: drop(finite), d: drop(finite) }),
  loadSubs: tagged('loadSubs'),
  openSettings: tagged('openSettings'),
  openUrl: tagged('openUrl'),
  external: tagged('external'),
  fullscreen: message('fullscreen', {}),
  fullscreenAnswer: message('fullscreenAnswer', { answer: drop(v.picklist(['remember', 'once', 'cancel'])) }),
  action: message('action', { id: drop(str), noticeId: drop(str) }),
  whenSlow: message('whenSlow', { value: drop(str) }),
  transcodePref: message('transcodePref', { mode: drop(str), maxBitrateMbps: drop(finite) }),
  transcodeResolution: message('transcodeResolution', { ...tag, height: drop(finite), pick: drop(bool) }),
  originalTile: tagged('originalTile'),
  quality: message('quality', { ...tag, pick: drop(v.union([v.literal('auto'), finite])) }),
  railAdopted: message('railAdopted', { id: drop(finite), ok: drop(bool) }),
  rail: message('rail', { op: drop(str) }),
  neighbour: message('neighbour', { d: drop(finite), auto: drop(bool), rail: drop(openRecord()) }),
  readBlock: message('readBlock', { ...tag, pos: drop(finite), len: drop(finite) }),
  frames: message('frames', { ...tag, indices: drop(items<number>()), req: drop(finite) }),
  thumb: message('thumb', { ...tag, id: drop(finite), cancel: drop(bool) }),
  nd: message('nd', { ...tag, m: drop(looseRecord({ type: str })) }),
  log: message('log', { ...tag, msg: drop(str) }),

  // src/extension.js onPageMessage.
  wcFailed: message('wcFailed', { codec: drop(str), reason: drop(str) }),
  decodeSpeed: message('decodeSpeed', {
    clipId: drop(str), codec: drop(str), depth: drop(finite), width: drop(finite), height: drop(finite), fps: drop(finite),
    ratio: drop(finite), realtime: drop(bool), native: drop(bool), remoteStream: drop(bool),
  }),
  pref: message('pref', { key: drop(str), value: drop(v.union([str, finite, bool])) }),
  compareDrop: message('compareDrop', { uris: ids }),
  addMode: message('addMode', {}),
  stopAddMode: message('stopAddMode', {}),
} as const;

type Schemas = typeof PAGE_TO_HOST;
export type PageToHostType = keyof Schemas;
/** A message as the page posts it. */
export type PageToHost<T extends PageToHostType = PageToHostType> = { [K in T]: v.InferInput<Schemas[K]> }[T];
/** A message as the host reads it: own, safe keys, each declared field well-formed or absent. */
export type PageToHostRead<T extends PageToHostType = PageToHostType> = { [K in T]: v.InferOutput<Schemas[K]> }[T];

export const PAGE_TO_HOST_TYPES = Object.freeze(Object.keys(PAGE_TO_HOST) as PageToHostType[]);

export const isPageToHostType = (type: unknown): type is PageToHostType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(PAGE_TO_HOST, type);

/** A raw page message, read by its type's schema; null for a type the host does not read or a malformed one. */
export function readPageToHost(message: unknown): PageToHostRead | null {
  const type = typeOf(message);
  return isPageToHostType(type) ? read(PAGE_TO_HOST[type] as Wire<unknown, PageToHostRead>, message) : null;
}
