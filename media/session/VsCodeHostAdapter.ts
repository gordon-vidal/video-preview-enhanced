import { decoderFor, type HostToPageRead, type WireClipRecord } from '../wire/hostToPage';
import { hasKey, isRec, typeOf, type Rec } from '../wire/schema';
import type {
  ClipInput,
  Direction,
  HostCommand,
  HostEvent,
  IMessageHost,
  IStateStorage,
  PlatformCapabilities,
  SessionPrefs,
  StoredValue,
  TileMessage,
  TranscodeMode,
} from './contracts';
import { checkedHostEvent } from './HostEventCheck';

export type WireMessage = { readonly type: string; readonly [field: string]: unknown };

export interface WebviewState {
  getState(): unknown;
  setState(state: unknown): void;
}

export interface WirePort {
  post(message: WireMessage): void;
  readonly storage?: WebviewState | null | undefined;
}

export interface VsCodeHostOptions {
  readonly port: WirePort;
  readonly capabilities?: Partial<PlatformCapabilities>;
  /** 'page': the page's boot says `ready` itself (it carries the page's origin), so the session's stays here. */
  readonly ready?: 'session' | 'page';
}

export const VSCODE_DESKTOP: Readonly<PlatformCapabilities> = Object.freeze({
  folderRail: true,
  nativeFfmpeg: true,
  liveTranscode: true,
  fullscreen: true,
  clipboard: true,
  maxVideos: 8,
  hostCommands: true,
  detailRuler: false,
});

type TileEvent<T extends HostEvent['type']> = Extract<HostEvent, { readonly type: T }>;

const toStored = (v: unknown): StoredValue | undefined => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (Array.isArray(v)) return v.map((x) => toStored(x) ?? null);
  if (isRec(v)) {
    const out: { [key: string]: StoredValue } = {};
    for (const [k, x] of Object.entries(v)) {
      const s = toStored(x);
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return undefined;
};

/** Never throws: a closing panel has no state. */
export class WebviewStateStorage implements IStateStorage {
  constructor(
    private readonly state: WebviewState | null | undefined,
    private readonly field = 'session',
  ) {}

  read(key: string): StoredValue | undefined {
    const own = this.own();
    return own[key];
  }

  write(key: string, value: StoredValue): void {
    if (!this.state) return;
    try {
      const all = this.all();
      this.state.setState({ ...all, [this.field]: { ...this.own(all), [key]: value } });
    } catch {
      /* the panel is closing */
    }
  }

  private all(): Rec {
    try {
      const s = this.state ? this.state.getState() : undefined;
      return isRec(s) ? s : {};
    } catch {
      return {};
    }
  }

  private own(all: Rec = this.all()): { readonly [key: string]: StoredValue } {
    const v = toStored(all[this.field]);
    return isRec(v) ? (v as { readonly [key: string]: StoredValue }) : {};
  }
}

const text = (s: string | undefined): string | null => s || null;
const count = (n: number | undefined): number | undefined => (n !== undefined && n >= 0 ? n : undefined);

function clipOf(id: string | undefined, label: string | undefined, d: WireClipRecord = {}): ClipInput | null {
  const clipId = text(id) ?? text(d.clipId) ?? text(d.id);
  if (clipId === null) return null;
  const out: { -readonly [K in keyof ClipInput]: ClipInput[K] } = {
    id: clipId,
    name: text(label) ?? text(d.label) ?? text(d.name) ?? clipId,
  };
  for (const k of ['fps', 'frames', 'duration', 'width', 'height'] as const) {
    const n = count(d[k]);
    if (n !== undefined) out[k] = n;
  }
  if (d.hasAudio !== undefined) out.hasAudio = d.hasAudio;
  const codec = text(d.codec);
  if (codec !== null) out.codec = codec;
  return out;
}

const PREF_NAMES: readonly (readonly [wire: string, pref: keyof SessionPrefs])[] = [
  ['rate', 'rate'],
  ['volume', 'volume'],
  ['muted', 'muted'],
  ['onEnd', 'onEnd'],
  ['picture', 'picture'],
  ['picMode', 'picture'],
  ['transcode', 'transcode'],
  ['transcodeMode', 'transcode'],
  ['railWidth', 'railWidth'],
  ['railColumns', 'railColumns'],
  ['railLayout', 'railLayout'],
  ['subSize', 'subSize'],
  ['subBg', 'subBg'],
];

function prefsOf(m: HostToPageRead<'prefs' | 'playbackPrefs'>): HostEvent | null {
  const src: Rec = m.prefs ?? m;
  const out: Record<string, unknown> = {};
  for (const [wire, pref] of PREF_NAMES) if (src[wire] !== undefined && out[pref] === undefined) out[pref] = src[wire];
  return Object.keys(out).length ? { type: 'prefs', prefs: out as Partial<SessionPrefs> } : null;
}

const openVideo = (m: HostToPageRead<'openVideo'>): TileEvent<'openVideo'> | null => {
  const clip = clipOf(m.clipId, m.label, m.clip);
  return clip ? { type: 'openVideo', clip, compare: m.compare === true } : null;
};

const replaceTile = (m: HostToPageRead<'replaceTile'>): TileEvent<'replaceTile'> | null => {
  const oldId = text(m.oldId);
  const clip = clipOf(m.newId, m.label, m.clip);
  if (oldId === null || !clip) return null;
  return { type: 'replaceTile', oldId, clip, autoPlay: m.autoPlay === true, reload: m.reload === true };
};

const removeVideo = (m: HostToPageRead<'removeVideo'>): TileEvent<'removeVideo'> | null => {
  const clipId = text(m.clipId);
  return clipId !== null ? { type: 'removeVideo', clipId } : null;
};

/** The session's own notices, posted by no host yet: the session contract's check, with a text and labels. */
function noticeEvent(message: unknown): HostEvent | null {
  const e = checkedHostEvent(message);
  if (e?.type === 'hideNotice') return e;
  if (e?.type !== 'notice' || !e.notice.text) return null;
  return { type: 'notice', notice: { ...e.notice, actions: e.notice.actions.filter((a) => a.label) } };
}

const HOST_EVENTS = {
  sessionState: decoderFor('sessionState', (m): HostEvent => {
    const clips = (m.clips ?? []).map((c) => clipOf(c.clipId, c.label, c)).filter((c): c is ClipInput => c !== null);
    const max = count(m.maxVideos);
    return {
      type: 'sessionState',
      clips,
      order: m.order ?? [],
      capture: m.capture === true,
      maxVideos: max !== undefined && Number.isInteger(max) ? max : VSCODE_DESKTOP.maxVideos,
    };
  }),
  openVideo: decoderFor('openVideo', openVideo),
  replaceTile: decoderFor('replaceTile', replaceTile),
  removeVideo: decoderFor('removeVideo', removeVideo),
  capture: decoderFor('capture', (m): HostEvent | null => (m.on === undefined ? null : { type: 'capture', on: m.on })),
  toast: decoderFor('toast', (m): HostEvent | null => {
    if (!m.text) return null;
    const ms = count(m.ms);
    return ms !== undefined && ms > 0 ? { type: 'toast', text: m.text, ms } : { type: 'toast', text: m.text };
  }),
  notice: noticeEvent,
  hideNotice: noticeEvent,
  fullscreen: decoderFor('fullscreen', (m): HostEvent => ({ type: 'fullscreen', active: m.active === true })),
  goto: decoderFor('goto', (m): HostEvent | null => {
    // A frame link counts from 1.
    const link = count(m.frame);
    if (link === undefined || !Number.isInteger(link) || link < 1) return null;
    const clipId = text(m.clipId);
    return clipId !== null ? { type: 'goto', clipId, frame: link - 1 } : { type: 'goto', frame: link - 1 };
  }),
  prefs: decoderFor('prefs', prefsOf),
  playbackPrefs: decoderFor('playbackPrefs', prefsOf),
} satisfies { readonly [type: string]: (message: unknown) => HostEvent | null };

export function hostEventOf(message: unknown): HostEvent | null {
  const type = typeOf(message);
  return hasKey(HOST_EVENTS, type) ? HOST_EVENTS[type](message) : null;
}

const TILE_MESSAGES = {
  openVideo: decoderFor('openVideo', (m): TileMessage | null => {
    const event = openVideo(m);
    return (
      event && {
        type: 'openVideo',
        event,
        label: text(m.label),
        replace: m.replace === true,
        forceNewTab: m.forceNewTab === true,
      }
    );
  }),
  replaceTile: decoderFor('replaceTile', (m): TileMessage | null => {
    const event = replaceTile(m);
    return event && { type: 'replaceTile', event, label: text(m.label) };
  }),
  removeVideo: decoderFor('removeVideo', (m): TileMessage | null => {
    const event = removeVideo(m);
    return event && { type: 'removeVideo', event };
  }),
} satisfies { readonly [T in TileMessage['type']]: (message: unknown) => TileMessage | null };

export const TILE_MESSAGE_TYPES = Object.freeze(Object.keys(TILE_MESSAGES) as TileMessage['type'][]);

export function tileMessageOf(message: unknown): TileMessage | null {
  const type = typeOf(message);
  return hasKey(TILE_MESSAGES, type) ? TILE_MESSAGES[type](message) : null;
}

export function wireMessageOf(command: HostCommand): WireMessage {
  switch (command.type) {
    case 'ready':
      return { type: 'ready' };
    case 'tiles':
      return { type: 'tiles', tiles: [...command.tiles], current: command.current };
    case 'pickVideo':
      return { type: 'pickVideo', exclude: [...command.exclude] };
    case 'tileOrder':
      return { type: 'tileOrder', order: [...command.order], current: command.current };
    case 'replaceVideo':
      return { type: 'replaceVideo', oldId: command.oldId, exclude: [...command.exclude] };
    case 'capture':
      return { type: 'capture', on: command.on };
    case 'leaveCompare':
      return { type: 'leaveCompare', keepId: command.keepId, t: command.t };
    // src/unified-viewer.js onRailMessage reads `d` and `auto`.
    case 'neighbour':
      return { type: 'neighbour', d: command.direction satisfies Direction, auto: command.auto };
    case 'fullscreen':
      return { type: 'fullscreen' };
    case 'transcodePref':
      return { type: 'transcodePref', mode: command.mode satisfies TranscodeMode };
    case 'setupFfmpeg':
      return { type: 'action', id: 'setupFfmpeg' };
    case 'copyText':
      return { type: 'copyText', text: command.text };
    case 'noticeAction':
      return {
        type: 'action',
        id: command.actionId,
        ...(command.noticeId !== undefined ? { noticeId: command.noticeId } : {}),
        ...(command.value !== undefined ? { value: command.value } : {}),
      };
    case 'position':
      return { type: 'pos', clipId: command.clipId, t: command.seconds, d: command.duration };
    default: {
      const never: never = command;
      throw new Error(`Unhandled ${JSON.stringify(never)}`);
    }
  }
}

export class VsCodeHostAdapter implements IMessageHost {
  readonly capabilities: Readonly<PlatformCapabilities>;
  readonly storage: IStateStorage;
  private readonly port: WirePort;
  private readonly readyFromPage: boolean;
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private disposed = false;

  constructor(options: VsCodeHostOptions) {
    this.port = options.port;
    this.readyFromPage = options.ready === 'page';
    this.capabilities = Object.freeze({ ...VSCODE_DESKTOP, ...(options.capabilities ?? {}) });
    this.storage = new WebviewStateStorage(options.port.storage);
  }

  send(command: HostCommand): void {
    if (this.disposed || (command.type === 'ready' && this.readyFromPage)) return;
    try {
      this.port.post(wireMessageOf(command));
    } catch {
      /* the panel is closing */
    }
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  receive(message: unknown): HostEvent | null {
    if (this.disposed) return null;
    const event = hostEventOf(message);
    if (event) for (const l of [...this.listeners]) l(event);
    return event;
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}
