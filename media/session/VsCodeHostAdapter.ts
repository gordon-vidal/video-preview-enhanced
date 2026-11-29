import type {
  ClipId, ClipInput, Direction, HostCommand, HostEvent, IPlatformHost, IStateStorage, NoticeSpec, PlatformCapabilities,
  SessionPrefs, StoredValue, TranscodeMode,
} from './contracts';

/** A message on the webview wire (src/unified-session.js reads and writes these). */
export type WireMessage = { readonly type: string; readonly [field: string]: unknown };

/** The webview's saved state (`vscode.getState` / `setState`): it survives a reload of the page. */
export interface WebviewState {
  getState(): unknown;
  setState(state: unknown): void;
}

/** The page's link to the extension host: media/player-host-adapter.js in VS Code, tools/mockup/fake-host.js. */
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

/** What the VS Code desktop host offers (folder rail, native ffmpeg, transcode, Zen Mode, clipboard, 8 videos). */
export const VSCODE_DESKTOP: Readonly<PlatformCapabilities> = Object.freeze({
  folderRail: true, nativeFfmpeg: true, liveTranscode: true, focusMode: true, clipboard: true, maxVideos: 8,
});

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const ids = (v: unknown): ClipId[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

const toStored = (v: unknown): StoredValue | undefined => {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (Array.isArray(v)) return v.map((x) => toStored(x) ?? null);
  if (isRec(v)) {
    const out: { [key: string]: StoredValue } = {};
    for (const [k, x] of Object.entries(v)) { const s = toStored(x); if (s !== undefined) out[k] = s; }
    return out;
  }
  return undefined;
};

/**
 * The session's keys inside the webview's saved state, under one field so the page's own fields (position, notice
 * dismissals) stay as they are. Never throws: a closing panel has no state.
 */
export class WebviewStateStorage implements IStateStorage {
  constructor(private readonly state: WebviewState | null | undefined, private readonly field = 'session') {}

  read(key: string): StoredValue | undefined {
    const own = this.own();
    return own[key];
  }

  write(key: string, value: StoredValue): void {
    if (!this.state) return;
    try {
      const all = this.all();
      this.state.setState({ ...all, [this.field]: { ...this.own(all), [key]: value } });
    } catch { /* the panel is closing */ }
  }

  private all(): Rec {
    try { const s = this.state ? this.state.getState() : undefined; return isRec(s) ? s : {}; } catch { return {}; }
  }

  private own(all: Rec = this.all()): { readonly [key: string]: StoredValue } {
    const v = toStored(all[this.field]);
    return isRec(v) ? (v as { readonly [key: string]: StoredValue }) : {};
  }
}

/** A clip as the wire describes it (src/unified-session.js clipDescriptor, or an openVideo's clipId / label). */
function clipOf(id: unknown, label: unknown, descriptor: unknown): ClipInput | null {
  const d: Rec = isRec(descriptor) ? descriptor : {};
  const clipId = str(id) ?? str(d['clipId']) ?? str(d['id']);
  if (clipId === null) return null;
  const name = str(label) ?? str(d['label']) ?? str(d['name']) ?? clipId;
  const out: { -readonly [K in keyof ClipInput]: ClipInput[K] } = { id: clipId, name };
  for (const k of ['fps', 'frames', 'duration', 'width', 'height'] as const) {
    const n = num(d[k]);
    if (n !== undefined) out[k] = n;
  }
  if (typeof d['hasAudio'] === 'boolean') out.hasAudio = d['hasAudio'];
  const codec = str(d['codec']);
  if (codec !== null) out.codec = codec;
  return out;
}

const PREF_NAMES: readonly (readonly [wire: string, pref: keyof SessionPrefs])[] = [
  ['rate', 'rate'], ['volume', 'volume'], ['muted', 'muted'], ['onEnd', 'onEnd'], ['picture', 'picture'],
  ['picMode', 'picture'], ['transcode', 'transcode'], ['transcodeMode', 'transcode'], ['railWidth', 'railWidth'],
  ['railColumns', 'railColumns'], ['railLayout', 'railLayout'], ['subSize', 'subSize'], ['subBg', 'subBg'],
];

/** The shared preferences a `prefs` / `playbackPrefs` message carries; the store sanitizes the values. */
function prefsOf(m: Rec): Partial<SessionPrefs> | null {
  const src = isRec(m['prefs']) ? m['prefs'] : m;
  const out: Record<string, unknown> = {};
  for (const [wire, pref] of PREF_NAMES) if (src[wire] !== undefined && out[pref] === undefined) out[pref] = src[wire];
  return Object.keys(out).length ? (out as Partial<SessionPrefs>) : null;
}

function noticeOf(v: unknown): NoticeSpec | null {
  if (!isRec(v)) return null;
  const id = str(v['id']);
  const text = str(v['text']);
  if (id === null || text === null) return null;
  const priority = v['priority'] === 'error' || v['priority'] === 'warning' ? v['priority'] : 'info';
  const actions = Array.isArray(v['actions'])
    ? v['actions'].filter(isRec).flatMap((a) => {
      const aid = str(a['id']);
      const label = str(a['label']);
      return aid !== null && label !== null ? [{ id: aid, label }] : [];
    })
    : [];
  return { id, priority, text, actions, dismissible: v['dismissible'] !== false };
}

/** Host -> page: the wire message as a typed HostEvent, or null when it is not one the session reads. */
export function hostEventOf(message: unknown): HostEvent | null {
  if (!isRec(message) || typeof message['type'] !== 'string') return null;
  const m = message;
  switch (m['type']) {
    case 'sessionState': {
      const clips = (Array.isArray(m['clips']) ? m['clips'] : [])
        .map((c) => (isRec(c) ? clipOf(c['clipId'] ?? c['id'], c['label'], c) : clipOf(c, null, null)))
        .filter((c): c is ClipInput => c !== null);
      const max = num(m['maxVideos']);
      return {
        type: 'sessionState', clips, order: ids(m['order']), capture: m['capture'] === true,
        maxVideos: max !== undefined && Number.isInteger(max) ? max : VSCODE_DESKTOP.maxVideos,
      };
    }
    case 'openVideo': {
      const clip = clipOf(m['clipId'], m['label'], m['clip']);
      return clip ? { type: 'openVideo', clip, compare: m['compare'] === true } : null;
    }
    case 'replaceTile': {
      const oldId = str(m['oldId']);
      const clip = clipOf(m['newId'], m['label'], m['clip']);
      return oldId !== null && clip ? { type: 'replaceTile', oldId, clip, autoPlay: m['autoPlay'] === true } : null;
    }
    case 'removeVideo': {
      const clipId = str(m['clipId']);
      return clipId !== null ? { type: 'removeVideo', clipId } : null;
    }
    case 'capture': return typeof m['on'] === 'boolean' ? { type: 'capture', on: m['on'] } : null;
    case 'toast': {
      const text = str(m['text']);
      if (text === null) return null;
      const ms = num(m['ms']);
      return ms !== undefined && ms > 0 ? { type: 'toast', text, ms } : { type: 'toast', text };
    }
    case 'notice': {
      const notice = noticeOf(m['notice']);
      return notice ? { type: 'notice', notice } : null;
    }
    case 'hideNotice': {
      const id = str(m['id']);
      return id !== null ? { type: 'hideNotice', id } : null;
    }
    case 'focusMode': return { type: 'focusMode', active: m['active'] === true };
    case 'goto': {
      // A frame link counts from 1 (media/playback/seek-planner.ts gotoFrame); a time-only link needs the clip's
      // frame rate, which the page knows.
      const link = num(m['frame']);
      if (link === undefined || !Number.isInteger(link) || link < 1) return null;
      const frame = link - 1;
      const clipId = str(m['clipId']);
      return clipId !== null ? { type: 'goto', clipId, frame } : { type: 'goto', frame };
    }
    case 'prefs':
    case 'playbackPrefs': {
      const prefs = prefsOf(m);
      return prefs ? { type: 'prefs', prefs } : null;
    }
    default: return null;
  }
}

/** Page -> host: the HostCommand as src/unified-session.js reads it. */
export function wireMessageOf(command: HostCommand): WireMessage {
  switch (command.type) {
    case 'ready': return { type: 'ready' };
    case 'tiles': return { type: 'tiles', tiles: [...command.tiles], current: command.current };
    case 'pickVideo': return { type: 'pickVideo', exclude: [...command.exclude] };
    case 'tileOrder': return { type: 'tileOrder', order: [...command.order], current: command.current };
    case 'replaceVideo': return { type: 'replaceVideo', oldId: command.oldId, exclude: [...command.exclude] };
    case 'capture': return { type: 'capture', on: command.on };
    case 'leaveCompare': return { type: 'leaveCompare', keepId: command.keepId, t: command.t };
    // src/unified-viewer.js onRailMessage reads `d` (1 / -1) and `auto` (Autoplay's next video).
    case 'neighbour': return { type: 'neighbour', d: command.direction satisfies Direction, auto: command.auto };
    // The host toggles Zen Mode and answers with { type: 'focusMode', active }.
    case 'focusMode': return { type: 'focusMode' };
    case 'transcodePref': return { type: 'transcodePref', mode: command.mode satisfies TranscodeMode };
    case 'setupFfmpeg': return { type: 'action', id: 'setupFfmpeg' };
    case 'copyText': return { type: 'copyText', text: command.text };
    case 'noticeAction': return { type: 'action', id: command.actionId, noticeId: command.noticeId };
    case 'position': return { type: 'pos', clipId: command.clipId, t: command.seconds, d: command.duration };
    default: { const never: never = command; throw new Error(`Unhandled ${JSON.stringify(never)}`); }
  }
}

/**
 * The session's host in a VS Code webview (ADR 0005): typed HostCommands out through the page's wire port, the
 * host's wire messages in as HostEvents, the webview's saved state as storage. The page feeds it the host's
 * messages (`receive`), so one window listener serves the page and the session.
 */
export class VsCodeHostAdapter implements IPlatformHost {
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
    try { this.port.post(wireMessageOf(command)); } catch { /* the panel is closing */ }
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** One message from the host: delivered as a HostEvent when it is one; returns that event (null: not one). */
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
