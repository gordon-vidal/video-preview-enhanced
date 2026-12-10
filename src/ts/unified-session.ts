// Pure: no vscode, no fs; every effect is an injected callback.
import type { ClipDescriptor, TileSizePayload } from '../../media/unified-contracts';
import type { GotoTarget } from '../../media/wire/hostToPage';
import {
  readPageMessage,
  type HostToPage,
  type PageToHostRead,
  type PageToHostType,
  type WireProblem,
} from './host-wire';
import { ENTRY_SCRIPT, unifiedHtml, type UnifiedHtmlInput } from './unified-html';

export type { GotoTarget };
export interface UriLike {
  toString(): string;
}

export interface ClipFacts {
  readonly size?: number | undefined;
  readonly duration?: number | undefined;
  readonly fps?: number | undefined;
  readonly frames?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly rotation?: number | undefined;
  readonly hasAudio?: boolean | undefined;
  readonly native?: boolean | undefined;
  readonly codec?: string | undefined;
  readonly kind?: string | undefined;
  readonly sourceKind?: SourceKind | undefined;
  readonly goto?: unknown;
  readonly savedPos?: SavedPos | undefined;
}

/** A clip as the host hands it in: its own id and label are optional; its facts may also sit under `meta`. */
export interface ClipInput extends ClipFacts {
  readonly id?: string | undefined;
  readonly uri?: UriLike | string | undefined;
  readonly label?: string | undefined;
  readonly fsPath?: string | undefined;
  readonly meta?: unknown;
}

export interface UnifiedClip extends ClipInput {
  readonly id: string;
  readonly label: string;
}

export type ClipInputOf<TClip extends UnifiedClip> = ClipInput & Omit<TClip, 'id' | 'label'>;

export type SourceKind = 'file' | 'url' | 'sequence';
export type AbKind = 'exportRange' | 'clipRange' | 'ffmpegRange' | 'exportFrame';
export type FullscreenAnswer = 'remember' | 'once' | 'cancel';
export type SessionEvent = 'active' | 'capture' | 'clips' | 'dispose';
export type TileSize = TileSizePayload;
export type PageMessage<T extends PageToHostType = PageToHostType> = PageToHostRead<T>;
/** The inner message of a native-decoder reply (`{ type: 'nd', m }`). */
export type NativeReply = HostToPage<'nd'>['m'];
/** A 'frames' request, handed to the native decoder as its inner `m`. */
export type NativeFramesRequest = PageMessage<'frames'> & {
  readonly m: { readonly type: 'frames'; readonly indices: readonly number[]; readonly req?: number };
};

export interface SavedPos {
  readonly t: number;
  readonly d: number;
}

export interface OpenTarget {
  readonly goto?: GotoTarget | null | undefined;
  readonly savedPos?: SavedPos | null | undefined;
  readonly railCarry?: unknown;
  readonly fromAutoNext?: boolean | undefined;
}

export type ClipDescriptorPlus = ClipDescriptor & { sourceKind: SourceKind; goto?: GotoTarget; savedPos?: SavedPos };

export interface SessionWebview {
  html: string;
  postMessage(message: HostToPage): unknown;
}

export interface SessionPanel {
  title: string;
  readonly webview?: SessionWebview | undefined;
}

export interface RailMembers {
  refreshMembers(): void;
}

export type SessionListener<TClip extends UnifiedClip = UnifiedClip> = (
  e: SessionEvent,
  s: UnifiedSession<TClip>,
) => void;
type Awaitable<T> = T | PromiseLike<T>;

export interface UnifiedSessionDeps<TClip extends UnifiedClip = UnifiedClip> {
  readonly panel?: SessionPanel | null | undefined;
  readonly initialClip: ClipInputOf<TClip>;
  readonly maxVideos?: number | undefined;
  readonly capture?: boolean | undefined;
  readonly openTarget?: OpenTarget | null | undefined;
  readonly renderHtml?: ((s: UnifiedSession<TClip>) => UnifiedHtmlInput | null | undefined) | undefined;
  readonly onPost?: ((m: HostToPage) => void) | undefined;
  /** A page message of a type the host reads that its schema refuses or reads without some of its fields. */
  readonly onWireProblem?: ((p: WireProblem) => void) | undefined;
  readonly onTitleChange?: ((title: string) => void) | undefined;
  readonly onPickVideo?:
    | ((
        excludeIds: string[],
        s: UnifiedSession<TClip>,
      ) => Awaitable<ClipInputOf<TClip> | readonly ClipInputOf<TClip>[] | null | undefined>)
    | undefined;
  readonly onReplacePick?:
    | ((
        oldId: string,
        excludeIds: string[],
        s: UnifiedSession<TClip>,
      ) => Awaitable<ClipInputOf<TClip> | null | undefined>)
    | undefined;
  readonly onSaveFrame?: ((m: PageMessage<'saveFrame'>, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onCopyText?: ((text: string) => unknown) | undefined;
  readonly onOpenSettings?: (() => unknown) | undefined;
  readonly onOpenUrl?: ((m: PageMessage<'openUrl'>) => unknown) | undefined;
  readonly onExternal?: ((m: PageMessage<'external'>) => unknown) | undefined;
  readonly onFullscreen?: (() => unknown) | undefined;
  readonly onFullscreenAnswer?: ((answer: FullscreenAnswer) => unknown) | undefined;
  readonly onPlaybackPrefs?: ((m: PageMessage<'playbackPrefs'>, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onRailMessage?: ((m: PageMessage<'rail' | 'neighbour'>, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onReadBlock?: ((clip: TClip, m: PageMessage<'readBlock'>) => unknown) | undefined;
  readonly onThumb?: ((clip: TClip, m: PageMessage<'thumb'>) => unknown) | undefined;
  readonly onNative?: ((clip: TClip, m: PageMessage<'nd'> | NativeFramesRequest) => unknown) | undefined;
  readonly onTileSize?: ((size: TileSize, clip: TClip | null) => unknown) | undefined;
  readonly onLoadSubs?:
    | ((clip: TClip | null, m: PageMessage<'loadSubs'>, s: UnifiedSession<TClip>) => unknown)
    | undefined;
  readonly onCopyLink?: ((clip: TClip, m: PageMessage<'copyLink'>, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onExportAb?:
    | ((kind: AbKind, clip: TClip | null, m: PageMessage<AbKind>, s: UnifiedSession<TClip>) => unknown)
    | undefined;
  readonly onExactFrame?:
    | ((clip: TClip, m: PageMessage<'grabExactFrame'>, s: UnifiedSession<TClip>) => unknown)
    | undefined;
  readonly onPos?: ((clip: TClip, pos: SavedPos, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onAction?:
    | ((id: string, m: PageMessage<'action' | 'whenSlow'>, s: UnifiedSession<TClip>) => unknown)
    | undefined;
  readonly onTranscodePref?: ((m: PageMessage<'transcodePref'>, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onTranscodeResolution?:
    | ((clip: TClip | null, m: PageMessage<'transcodeResolution'>, s: UnifiedSession<TClip>) => unknown)
    | undefined;
  readonly onOriginalTile?:
    | ((clip: TClip, m: PageMessage<'originalTile'>, s: UnifiedSession<TClip>) => unknown)
    | undefined;
  readonly onQuality?: ((clip: TClip, m: PageMessage<'quality'>, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onRailAdopted?: ((m: PageMessage<'railAdopted'>, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onOther?: ((m: PageMessage, s: UnifiedSession<TClip>) => unknown) | undefined;
  readonly onDispose?: ((s: UnifiedSession<TClip>) => void) | undefined;
}

export interface AddClipOptions {
  readonly compare?: boolean;
  readonly allowDuplicate?: boolean;
}

/** One webview's videos (one, or a Compare of several), the page it shows them in and the page's messages. */
export interface UnifiedSession<TClip extends UnifiedClip = UnifiedClip> {
  addClip(clip: ClipInputOf<TClip>, o?: AddClipOptions): boolean;
  removeClip(id: string): boolean;
  replaceClip(oldId: string, newClip: ClipInputOf<TClip>, opts?: { readonly autoPlay?: boolean }): boolean;
  /** The new clip's id, never the old one; null when it is not shown or is a duplicate. */
  reloadClip(clipId: string, newClip: ClipInputOf<TClip>): string | null;
  leaveCompare(keepId: string): boolean;
  shouldCapture(): boolean;
  /**
   * A page message, read by its type's schema: one the host does not read goes nowhere; a malformed one, or one with
   * fields the schema drops, is reported to onWireProblem.
   */
  onMessage(msg: unknown): Promise<unknown>;
  /** Setting the HTML starts a new page, so posts wait for its 'ready' again. */
  render(htmlInput?: UnifiedHtmlInput | null): string;
  /** Replies still reach the old page at once; nested batches render once, at the outermost end. */
  batch<T>(fn: () => T): T;
  dispose(): void;
  post(m: HostToPage): void;
  postNativeReply(clipId: string, reply: NativeReply): boolean;
  clipFor(m: unknown): TClip | null;
  setOpenTarget(t: OpenTarget | null | undefined): void;
  positionOf(id: string): SavedPos | null;
  goto(target: unknown, clipId?: string): boolean;
  setCapture(on: boolean): void;
  setActive(on: boolean): void;
  setRail(r: RailMembers | null): void;
  members(): string[];
  onChange(fn: SessionListener<TClip>): () => void;
  clipOf(id: string): TClip | null;
  tileSize(id: string): TileSize | null;
  readonly batching: boolean;
  readonly openTarget: OpenTarget | null;
  readonly clips: TClip[];
  readonly order: string[];
  readonly capture: boolean;
  readonly active: boolean;
  readonly disposed: boolean;
  readonly ready: boolean;
  readonly title: string;
  readonly maxVideos: number;
  readonly lastTileSize: TileSize | null;
}

export type RouteOpenResult<TClip extends UnifiedClip = UnifiedClip> =
  | { readonly captured: true; readonly session: UnifiedSession<TClip>; readonly added: boolean }
  | { readonly captured: false };

/** The open sessions, the most recently active or capturing first. */
export interface UnifiedRegistry<TClip extends UnifiedClip = UnifiedClip> {
  add(s: UnifiedSession<TClip>): () => void;
  remove(s: UnifiedSession<TClip>): void;
  capturing(): UnifiedSession<TClip> | null;
  routeOpen(clip: ClipInputOf<TClip>): RouteOpenResult<TClip>;
  readonly sessions: UnifiedSession<TClip>[];
}

export const DEFAULT_MAX = 8;
const TITLE_NAMES = 3;
// The 'ready' sessionState carries these anyway: not queued before the page is ready.
const STATE_MESSAGES: ReadonlySet<string> = new Set(['openVideo', 'replaceTile']);
const BATCH_DROPPED: ReadonlySet<string> = new Set([...STATE_MESSAGES, 'removeVideo']);
// Never queued: a page not ready yet asked for none of these, so they would only reach the wrong page.
const REPLY_MESSAGES: ReadonlySet<string> = new Set(['block', 'nd', 'nda', 'ndv', 'thumb', 'exactFrame', 'resize']);

/** Page messages the session leaves to its host (deps.onOther: src/ts/viewer, src/ts/activation). */
const PASSED_ON = [
  'comparePick',
  'copyFrame',
  'log',
  'wcFailed',
  'decodeSpeed',
  'pref',
  'compareDrop',
  'addMode',
  'stopAddMode',
] as const;
type PassedOnType = (typeof PASSED_ON)[number];
const PASSED_ON_TYPES: ReadonlySet<string> = new Set<PageToHostType>(PASSED_ON);
const isPassedOn = (m: PageMessage): m is PageMessage<PassedOnType> => PASSED_ON_TYPES.has(m.type);

const SOURCE_KINDS: ReadonlySet<unknown> = new Set<SourceKind>(['file', 'url', 'sequence']);
const TILE_SIZE_NUMBERS = ['n', 'cols', 'rows', 'zoom', 'rate', 'factor', 'aspect'] as const;

type Fields = { readonly [field: string]: unknown };
const fieldsOf = (x: unknown): Fields | null => (typeof x === 'object' && x !== null ? (x as Fields) : null);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
const isFiniteNumber = (v: unknown): v is number => Number.isFinite(v);

function fileKeyOf(c: ClipInput): string {
  if (c.uri) return String(c.uri);
  return c.fsPath || '';
}

export function cleanGoto(g: unknown): GotoTarget | null {
  const f = fieldsOf(g);
  if (!f) return null;
  const out: { frame?: number; t?: number; mode?: string } = {};
  if (Number.isSafeInteger(f.frame) && (f.frame as number) >= 0) out.frame = f.frame as number;
  if (isFiniteNumber(f.t) && f.t >= 0) out.t = f.t;
  if (out.frame === undefined && out.t === undefined) return null;
  if (typeof f.mode === 'string' && /^[a-z]{1,16}$/i.test(f.mode)) out.mode = f.mode;
  return out;
}

export function cleanPos(p: unknown): SavedPos | null {
  const f = fieldsOf(p);
  if (!f || !(isFiniteNumber(f.t) && f.t >= 0)) return null;
  return { t: f.t, d: isFiniteNumber(f.d) && f.d >= 0 ? f.d : 0 };
}

export function sourceKindOf(c: unknown): SourceKind {
  const f = fieldsOf(c);
  const meta = fieldsOf(f?.meta) ?? {};
  for (const v of [f?.sourceKind, f?.kind, meta.sourceKind, meta.kind]) {
    if (SOURCE_KINDS.has(v)) return v as SourceKind;
  }
  return 'file';
}

// Never the clip's path or URI: the page reads blocks by clip id.
export function clipDescriptor(c: UnifiedClip): ClipDescriptorPlus {
  const own = fieldsOf(c) ?? {};
  const meta = fieldsOf(c.meta) ?? {};
  const pick = (k: keyof ClipFacts): unknown => (own[k] !== undefined ? own[k] : meta[k]);
  const num = (k: keyof ClipFacts): number => {
    const v = Number(pick(k));
    return Number.isFinite(v) && v >= 0 ? v : 0;
  };
  const codec = pick('codec');
  const kind = pick('kind');
  const d: ClipDescriptorPlus = {
    clipId: c.id,
    label: c.label,
    name: c.label,
    size: num('size'),
    duration: num('duration'),
    fps: num('fps'),
    frames: num('frames'),
    width: num('width'),
    height: num('height'),
    rotation: num('rotation'),
    hasAudio: pick('hasAudio') !== false,
    native: !!pick('native'),
    codec: typeof codec === 'string' ? codec : '',
    kind: typeof kind === 'string' && kind ? kind : 'file',
    sourceKind: sourceKindOf(c),
  };
  const g = cleanGoto(pick('goto'));
  if (g) d.goto = g;
  const p = cleanPos(pick('savedPos'));
  if (p) d.savedPos = p;
  return d;
}

/** A tileSize message's own size: its `tile`, or older pages' fields on the message itself. */
function tileFieldsOf(m: PageMessage<'tileSize'>): Fields {
  return fieldsOf(m.tile) ?? m;
}

function tileSizeOf(m: PageMessage<'tileSize'>): TileSize | null {
  const t = tileFieldsOf(m);
  const w = Number(t.w),
    h = Number(t.h);
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) return null;
  const size: TileSize = { w, h };
  for (const k of TILE_SIZE_NUMBERS) {
    const v = t[k];
    if (isFiniteNumber(v)) size[k] = v;
  }
  if (typeof t.layout === 'string') size.layout = t.layout;
  if (typeof t.actual === 'boolean') size.actual = t.actual;
  return size;
}

interface TileCell {
  readonly clipId: string;
  readonly w: number;
  readonly h: number;
}

function perTileSizes(m: PageMessage<'tileSize'>): TileCell[] {
  const t = tileFieldsOf(m);
  const list: readonly unknown[] = Array.isArray(t.tiles) ? (t.tiles as readonly unknown[]).slice(0, 64) : [];
  const out: TileCell[] = [];
  for (const entry of list) {
    const e = fieldsOf(entry);
    if (!e || typeof e.clipId !== 'string') continue;
    const w = Number(e.w),
      h = Number(e.h);
    if (w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h)) out.push({ clipId: e.clipId, w, h });
  }
  return out;
}

const baseName = (p: string): string =>
  p
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || p;

export function titleOf(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] || '';
  if (labels.length === 2) return `${labels[0]} ↔ ${labels[1]}`;
  const more = labels.length - TITLE_NAMES;
  return labels.slice(0, TITLE_NAMES).join(' · ') + (more > 0 ? ` (+${more})` : '');
}

const isThenable = (x: unknown): x is PromiseLike<unknown> => typeof fieldsOf(x)?.then === 'function';

// Every method is an own arrow property: callers and tests hold and wrap them detached (session.onMessage).
class UnifiedSessionCore<TClip extends UnifiedClip> implements UnifiedSession<TClip> {
  private readonly panel: SessionPanel | null;
  readonly maxVideos: number;
  private nextId = 0;
  private clipList: TClip[];
  private orderIds: string[];
  private capturing: boolean;
  private isActive = false;
  private isDisposed = false;
  private isReady = false;
  private queued: HostToPage[] = [];
  private batchDepth = 0;
  private readonly tileSizes = new Map<string, TileSize>();
  private lastSize: TileSize | null = null;
  private rail: RailMembers | null = null;
  private shownTitle = '';
  private readonly positions = new Map<string, SavedPos>();
  private target: OpenTarget | null = null;
  private readonly listeners = new Set<SessionListener<TClip>>();
  /** Clips posted to the page that its tile reports have not listed yet. */
  private readonly pendingAdds = new Set<string>();

  constructor(private readonly deps: UnifiedSessionDeps<TClip>) {
    this.panel = deps.panel || null;
    const max = deps.maxVideos;
    this.maxVideos = Number.isInteger(max) && (max as number) >= 1 ? (max as number) : DEFAULT_MAX;
    const first = this.normalize(deps.initialClip);
    this.clipList = [first];
    this.orderIds = [first.id];
    this.capturing = !!deps.capture;
    this.setOpenTarget(deps.openTarget);
    this.changed();
  }

  get batching(): boolean {
    return this.batchDepth > 0;
  }
  get openTarget(): OpenTarget | null {
    return this.target;
  }
  get clips(): TClip[] {
    return this.ordered();
  }
  get order(): string[] {
    return [...this.orderIds];
  }
  get capture(): boolean {
    return this.capturing;
  }
  get active(): boolean {
    return this.isActive;
  }
  get disposed(): boolean {
    return this.isDisposed;
  }
  get ready(): boolean {
    return this.isReady;
  }
  get title(): string {
    return this.shownTitle;
  }
  get lastTileSize(): TileSize | null {
    return this.lastSize;
  }

  readonly setOpenTarget = (t: OpenTarget | null | undefined): void => {
    const goto = t ? cleanGoto(t.goto) : null;
    const savedPos = t ? cleanPos(t.savedPos) : null;
    const railCarry = t && t.railCarry !== undefined && t.railCarry !== null ? t.railCarry : null;
    const fromAutoNext = !!(t && t.fromAutoNext);
    this.target =
      !this.isDisposed && (goto || savedPos || railCarry || fromAutoNext)
        ? { goto, savedPos, railCarry, ...(fromAutoNext ? { fromAutoNext: true } : {}) }
        : null;
  };

  readonly clipOf = (id: string): TClip | null => this.clipList.find((c) => c.id === id) || null;

  readonly positionOf = (id: string): SavedPos | null => this.positions.get(id) || null;

  readonly tileSize = (id: string): TileSize | null => this.tileSizes.get(id) || null;

  readonly members = (): string[] =>
    this.ordered()
      .map((c) => c.fsPath || '')
      .filter(Boolean);

  readonly shouldCapture = (): boolean => !this.isDisposed && this.capturing && this.clipList.length < this.maxVideos;

  readonly post = (m: HostToPage): void => {
    if (this.isDisposed) return;
    const reply = REPLY_MESSAGES.has(m.type);
    if (this.batchDepth > 0 && !reply) {
      if (!BATCH_DROPPED.has(m.type)) this.queued.push(m);
      return;
    }
    if (!this.isReady) {
      if (!STATE_MESSAGES.has(m.type) && !reply) this.queued.push(m);
      return;
    }
    this.send(m);
  };

  readonly addClip = (
    clip: ClipInputOf<TClip>,
    { compare = true, allowDuplicate = false }: AddClipOptions = {},
  ): boolean => {
    if (this.isDisposed || !clip) return false;
    const dup = this.duplicateOf(clip);
    if (dup && !allowDuplicate) {
      this.toast(`${dup.label} is in compare already`, 2000);
      return false;
    }
    if (this.clipList.length >= this.maxVideos) {
      this.toast(`Compare is full (${this.maxVideos} videos)`, 2500);
      return false;
    }
    let fresh = clip;
    if (dup && isId(clip.id) && this.clipOf(clip.id)) {
      let k = 2;
      while (this.clipOf(`${clip.id}s${k}`)) k++;
      fresh = { ...clip, id: `${clip.id}s${k}` };
    }
    const c = this.normalize(fresh);
    this.clipList = [...this.clipList, c];
    this.orderIds = [...this.orderIds, c.id];
    this.pendingAdds.add(c.id);
    this.changed();
    this.post({ type: 'openVideo', clipId: c.id, label: c.label, clip: clipDescriptor(c), compare });
    return true;
  };

  readonly replaceClip = (
    oldId: string,
    newClip: ClipInputOf<TClip>,
    opts: { readonly autoPlay?: boolean } = {},
  ): boolean => {
    if (this.isDisposed || !newClip || !this.clipOf(oldId)) return false;
    const dup = this.duplicateOf(newClip, oldId);
    if (dup) {
      this.toast(`${dup.label} is in compare already`, 2000);
      return false;
    }
    const c = this.normalize(newClip);
    this.clipList = this.clipList.map((x) => (x.id === oldId ? c : x));
    this.orderIds = this.orderIds.map((id) => (id === oldId ? c.id : id));
    this.pendingAdds.delete(oldId);
    this.pendingAdds.add(c.id);
    this.tileSizes.delete(oldId);
    this.changed();
    const auto = opts.autoPlay ? { autoPlay: true } : {};
    this.post({ type: 'replaceTile', oldId, newId: c.id, label: c.label, clip: clipDescriptor(c), ...auto });
    return true;
  };

  readonly reloadClip = (clipId: string, newClip: ClipInputOf<TClip>): string | null => {
    if (this.isDisposed || !newClip || !this.clipOf(clipId)) return null;
    const dup = this.duplicateOf(newClip, clipId);
    if (dup) {
      this.toast(`${dup.label} is in compare already`, 2000);
      return null;
    }
    const pos = this.positions.get(clipId);
    // Never the old id (nor another shown one): the page must drop the old decoder and its cached frames.
    const freshId = isId(newClip.id) && newClip.id !== clipId && !this.clipOf(newClip.id);
    const c = this.normalize({
      ...newClip,
      id: freshId ? newClip.id : undefined,
      ...(newClip.savedPos === undefined && pos ? { savedPos: pos } : {}),
    });
    this.clipList = this.clipList.map((x) => (x.id === clipId ? c : x));
    this.orderIds = this.orderIds.map((id) => (id === clipId ? c.id : id));
    if (this.pendingAdds.delete(clipId)) this.pendingAdds.add(c.id);
    const size = this.tileSizes.get(clipId);
    this.tileSizes.delete(clipId);
    if (size) this.tileSizes.set(c.id, size);
    if (pos) this.positions.set(c.id, pos);
    this.changed();
    this.post({
      type: 'replaceTile',
      oldId: clipId,
      newId: c.id,
      label: c.label,
      clip: clipDescriptor(c),
      reload: true,
    });
    return c.id;
  };

  readonly clipFor = (m: unknown): TClip | null => {
    const f = fieldsOf(m);
    const id = f && (f.clipId !== undefined && f.clipId !== null ? f.clipId : f.key);
    if (id !== undefined && id !== null) return isId(id) ? this.clipOf(id) : null;
    return this.ordered()[0] || null;
  };

  // Never removes the last remaining clip.
  readonly removeClip = (id: string): boolean => {
    if (this.isDisposed || this.clipList.length < 2 || !this.clipOf(id)) return false;
    this.clipList = this.clipList.filter((c) => c.id !== id);
    this.orderIds = this.orderIds.filter((x) => x !== id);
    this.pendingAdds.delete(id);
    this.tileSizes.delete(id);
    this.positions.delete(id);
    if (this.clipList.length < 2) this.changeCapture(false, false);
    this.changed();
    this.post({ type: 'removeVideo', clipId: id });
    return true;
  };

  readonly leaveCompare = (keepId: string): boolean => {
    if (this.isDisposed) return false;
    const kept = this.clipOf(keepId);
    if (!kept) return false;
    this.clipList = [kept];
    this.orderIds = [kept.id];
    this.pendingAdds.clear();
    for (const id of [...this.tileSizes.keys()]) if (id !== kept.id) this.tileSizes.delete(id);
    this.changeCapture(false, false);
    this.changed();
    return true;
  };

  readonly onMessage = async (msg: unknown): Promise<unknown> => {
    if (this.isDisposed) return undefined;
    const read = readPageMessage(msg);
    const drift = read.problem && (read.problem.fault === 'malformed' || read.problem.fault === 'droppedFields');
    if (drift && read.problem && this.deps.onWireProblem) this.deps.onWireProblem(read.problem);
    return read.message ? this.route(read.message) : undefined;
  };

  readonly postNativeReply = (clipId: string, reply: NativeReply): boolean => {
    if (this.isDisposed || !isId(clipId) || !this.clipOf(clipId)) return false;
    this.post({ type: 'nd', clipId, key: clipId, m: reply });
    return true;
  };

  readonly render = (htmlInput?: UnifiedHtmlInput | null): string => {
    const input = htmlInput || (this.deps.renderHtml ? this.deps.renderHtml(this) : null);
    if (!input) throw new Error('unified session: render needs the page input');
    const html = unifiedHtml({
      ...input,
      entryScript: ENTRY_SCRIPT,
      bodyClass: this.clipList.length >= 2 ? 'compare' : '',
    });
    if (this.panel && this.panel.webview && !this.isDisposed) {
      this.isReady = false;
      this.panel.webview.html = html;
    }
    return html;
  };

  readonly batch = <T>(fn: () => T): T => {
    this.batchDepth++;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (--this.batchDepth === 0 && !this.isDisposed) this.render();
    };
    let out: T;
    try {
      out = fn();
    } catch (e) {
      finish();
      throw e;
    }
    if (isThenable(out)) return Promise.resolve(out).finally(finish) as T;
    finish();
    return out;
  };

  readonly dispose = (): void => {
    if (this.isDisposed) return;
    this.capturing = false;
    this.isDisposed = true;
    this.queued = [];
    this.rail = null;
    if (this.deps.onDispose) this.deps.onDispose(this);
    this.emit('dispose');
    this.listeners.clear();
  };

  readonly goto = (target: unknown, clipId?: string): boolean => {
    const g = cleanGoto(target);
    if (this.isDisposed || !g) return false;
    this.post(clipId && isId(clipId) && this.clipOf(clipId) ? { type: 'goto', ...g, clipId } : { type: 'goto', ...g });
    return true;
  };

  readonly setCapture = (on: boolean): void => {
    if (!this.isDisposed) this.changeCapture(on, false);
  };

  readonly setActive = (on: boolean): void => {
    if (this.isDisposed) return;
    this.isActive = !!on;
    this.emit('active');
  };

  readonly setRail = (r: RailMembers | null): void => {
    this.rail = this.isDisposed ? null : r;
  };

  readonly onChange = (fn: SessionListener<TClip>): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private normalize(c: ClipInputOf<TClip>): TClip {
    const id = isId(c.id) ? c.id : `clip${++this.nextId}`;
    const label = c.label || (c.fsPath ? baseName(c.fsPath) : c.uri ? baseName(String(c.uri)) : id);
    return { ...c, id, label } as TClip;
  }

  private ordered(): TClip[] {
    return this.orderIds.map(this.clipOf).filter((c): c is TClip => !!c);
  }

  private duplicateOf(c: ClipInputOf<TClip>, except?: string): TClip | null {
    const key = fileKeyOf(c);
    return (
      this.clipList.find((x) => x.id !== except && ((isId(c.id) && x.id === c.id) || (key && fileKeyOf(x) === key))) ||
      null
    );
  }

  private emit(e: SessionEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(e, this);
      } catch {
        /* a listener's failure is its own */
      }
    }
  }

  private send(m: HostToPage): void {
    if (this.deps.onPost) this.deps.onPost(m);
    else if (this.panel && this.panel.webview) this.panel.webview.postMessage(m);
  }

  private toast(text: string, ms: number): void {
    this.post({ type: 'toast', text, ms });
  }

  private changed(): void {
    const next = titleOf(this.ordered().map((c) => c.label));
    if (next !== this.shownTitle) {
      this.shownTitle = next;
      if (this.panel) this.panel.title = next;
      if (this.deps.onTitleChange) this.deps.onTitleChange(next);
    }
    for (const id of [...this.positions.keys()]) if (!this.clipOf(id)) this.positions.delete(id);
    if (this.rail) this.rail.refreshMembers();
    this.emit('clips');
  }

  private changeCapture(on: boolean, fromPage: boolean): void {
    if (this.capturing === !!on) return;
    this.capturing = !!on;
    if (!fromPage && this.isReady) this.post({ type: 'capture', on: this.capturing });
    this.emit('capture');
  }

  private syncTiles(m: PageMessage<'tiles'>): void {
    // The page posts { tiles, current } (media/session/SessionController.ts); older pages { order } or { clips }.
    const list = Array.isArray(m.tiles)
      ? m.tiles
      : Array.isArray(m.order)
        ? m.order
        : Array.isArray(m.clips)
          ? m.clips
          : null;
    const ids = list ? list.map((c) => (c && typeof c === 'object' ? c.clipId || c.id : c)) : null;
    if (ids) {
      const known = [...new Set(ids.filter((id): id is string => isId(id) && !!this.clipOf(id)))];
      for (const id of known) this.pendingAdds.delete(id);
      // Preserve newly added clips the page hasn't acknowledged yet so an older tiles report cannot drop them.
      const keep = [
        ...known,
        ...this.orderIds.filter((id) => this.pendingAdds.has(id) && !known.includes(id) && this.clipOf(id)),
      ];
      // The page never shows no video: an empty or foreign list is not one of ours.
      if (keep.length) {
        this.clipList = this.clipList.filter((c) => keep.includes(c.id));
        this.orderIds = keep;
        for (const id of [...this.tileSizes.keys()]) if (!keep.includes(id)) this.tileSizes.delete(id);
      }
    }
    if (typeof m.capture === 'boolean') this.changeCapture(m.capture, true);
    this.changed();
  }

  private async route(m: PageMessage): Promise<unknown> {
    const { deps } = this;
    if (isPassedOn(m)) return deps.onOther ? deps.onOther(m, this) : undefined;
    switch (m.type) {
      case 'ready': {
        this.isReady = true;
        const first = this.ordered()[0];
        // A frame link, the saved position and the rail carried over a reload: for the first page only.
        const t = this.target;
        this.target = null;
        this.send({
          type: 'sessionState',
          clips: this.ordered().map(clipDescriptor),
          order: [...this.orderIds],
          capture: this.capturing,
          maxVideos: this.maxVideos,
          sourceKind: first ? sourceKindOf(first) : 'file',
          ...(t && t.goto ? { goto: t.goto } : {}),
          ...(t && t.savedPos ? { savedPos: t.savedPos } : {}),
          ...(t && t.railCarry ? { railCarry: t.railCarry } : {}),
          ...(t && t.fromAutoNext ? { fromAutoNext: true } : {}),
        });
        const q = this.queued;
        this.queued = [];
        for (const x of q) this.send(x);
        return undefined;
      }
      case 'tiles':
        return this.syncTiles(m);
      case 'tileOrder': {
        const o = Array.isArray(m.order) ? m.order : null;
        if (
          !o ||
          o.length !== this.orderIds.length ||
          new Set(o).size !== o.length ||
          !o.every((id) => isId(id) && this.clipOf(id))
        )
          return undefined;
        for (const id of o) this.pendingAdds.delete(id);
        this.orderIds = [...o];
        this.changed();
        return undefined;
      }
      case 'tileSize': {
        const size = tileSizeOf(m);
        if (!size) return undefined;
        if (m.clipId !== undefined && !(isId(m.clipId) && this.clipOf(m.clipId))) return undefined;
        const c = m.clipId !== undefined ? this.clipOf(m.clipId) : null;
        this.lastSize = size;
        if (c) this.tileSizes.set(c.id, size);
        for (const t of perTileSizes(m))
          if (this.clipOf(t.clipId)) this.tileSizes.set(t.clipId, { ...size, w: t.w, h: t.h });
        return deps.onTileSize ? deps.onTileSize(size, c) : undefined;
      }
      case 'capture': {
        const on = typeof m.on === 'boolean' ? m.on : m.capture;
        if (typeof on === 'boolean') this.changeCapture(on, true);
        return undefined;
      }
      case 'pickVideo': {
        if (!deps.onPickVideo) return undefined;
        if (this.clipList.length >= this.maxVideos) {
          this.toast(`Compare is full (${this.maxVideos} videos)`, 2500);
          return undefined;
        }
        const r = await deps.onPickVideo(
          this.clipList.map((c) => c.id),
          this,
        );
        if (this.isDisposed || !r) return undefined;
        const picked: readonly ClipInputOf<TClip>[] = isClipList(r) ? r : [r];
        for (const c of picked) this.addClip(c, { compare: true });
        return undefined;
      }
      case 'replaceVideo': {
        const oldId = m.clipId ?? m.oldId;
        if (!deps.onReplacePick || !isId(oldId) || !this.clipOf(oldId)) return undefined;
        const r = await deps.onReplacePick(
          oldId,
          this.clipList.map((c) => c.id),
          this,
        );
        if (this.isDisposed || !r) return undefined;
        this.replaceClip(oldId, r);
        return undefined;
      }
      case 'leaveCompare': {
        const keepId = m.keepId ?? m.clipId;
        return isId(keepId) ? this.leaveCompare(keepId) : undefined;
      }
      case 'playbackPrefs':
        return deps.onPlaybackPrefs ? deps.onPlaybackPrefs(m, this) : undefined;
      case 'copyText':
        return deps.onCopyText ? deps.onCopyText(String(m.text || '')) : undefined;
      case 'saveFrame':
        return deps.onSaveFrame ? deps.onSaveFrame(m, this) : undefined;
      case 'loadSubs':
        return deps.onLoadSubs ? deps.onLoadSubs(this.clipFor(m), m, this) : undefined;
      case 'copyLink': {
        const c = this.clipFor(m);
        return c && deps.onCopyLink ? deps.onCopyLink(c, m, this) : undefined;
      }
      case 'exportRange':
      case 'clipRange':
      case 'ffmpegRange':
      case 'exportFrame':
        return deps.onExportAb ? deps.onExportAb(m.type, this.clipFor(m), m, this) : undefined;
      case 'grabExactFrame': {
        const c = this.clipFor(m);
        return c && deps.onExactFrame ? deps.onExactFrame(c, m, this) : undefined;
      }
      case 'pos': {
        const c = this.clipFor(m);
        const p = cleanPos(m);
        if (!c || !p) return undefined;
        this.positions.set(c.id, p);
        return deps.onPos ? deps.onPos(c, p, this) : undefined;
      }
      case 'action':
        return typeof m.id === 'string' && deps.onAction ? deps.onAction(m.id, m, this) : undefined;
      case 'whenSlow':
        return deps.onAction ? deps.onAction('whenSlow', m, this) : undefined;
      case 'transcodePref':
        return deps.onTranscodePref ? deps.onTranscodePref(m, this) : undefined;
      // No clipId: every tile (Compare's Resolution applies to all of them).
      case 'transcodeResolution':
        return deps.onTranscodeResolution
          ? deps.onTranscodeResolution(m.clipId === undefined || m.clipId === null ? null : this.clipFor(m), m, this)
          : undefined;
      case 'originalTile': {
        const c = this.clipFor(m);
        return c && deps.onOriginalTile ? deps.onOriginalTile(c, m, this) : undefined;
      }
      case 'quality': {
        const c = this.clipFor(m);
        return c && deps.onQuality ? deps.onQuality(c, m, this) : undefined;
      }
      case 'railAdopted':
        return deps.onRailAdopted ? deps.onRailAdopted(m, this) : undefined;
      case 'openSettings':
        return deps.onOpenSettings ? deps.onOpenSettings() : undefined;
      case 'openUrl':
        return deps.onOpenUrl ? deps.onOpenUrl(m) : undefined;
      case 'external':
        return deps.onExternal ? deps.onExternal(m) : undefined;
      case 'fullscreen':
        return deps.onFullscreen?.();
      case 'fullscreenAnswer':
        if (m.answer === 'remember' || m.answer === 'once' || m.answer === 'cancel')
          return deps.onFullscreenAnswer?.(m.answer);
        return undefined;
      case 'rail':
      case 'neighbour':
        return deps.onRailMessage ? deps.onRailMessage(m, this) : undefined;
      // By the tile's clip id, never a path from the page.
      case 'readBlock': {
        const c = isId(m.clipId) ? this.clipOf(m.clipId) : null;
        return c && deps.onReadBlock ? deps.onReadBlock(c, m) : undefined;
      }
      case 'thumb': {
        const c = isId(m.clipId) ? this.clipOf(m.clipId) : null;
        return c && deps.onThumb ? deps.onThumb(c, m) : undefined;
      }
      case 'nd': {
        const id = m.clipId ?? m.key;
        const only = this.clipList.length === 1 ? (this.clipList[0] ?? null) : null;
        const c = id === undefined || id === null ? only : isId(id) ? this.clipOf(id) : null;
        return c && deps.onNative ? deps.onNative(c, m) : undefined;
      }
      case 'frames': {
        const c = this.clipFor(m);
        if (!c || !deps.onNative || !Array.isArray(m.indices)) return undefined;
        return deps.onNative(c, {
          ...m,
          m: { type: 'frames', indices: m.indices, ...(Number.isSafeInteger(m.req) ? { req: m.req } : {}) },
        });
      }
      default:
        return deps.onOther ? deps.onOther(m, this) : undefined;
    }
  }
}

function isClipList<T>(r: T | readonly T[]): r is readonly T[] {
  return Array.isArray(r);
}

export function createUnifiedSession<TClip extends UnifiedClip = UnifiedClip>(
  deps: UnifiedSessionDeps<TClip>,
): UnifiedSession<TClip> {
  return new UnifiedSessionCore<TClip>(deps);
}

class UnifiedRegistryCore<TClip extends UnifiedClip> implements UnifiedRegistry<TClip> {
  private list: UnifiedSession<TClip>[] = [];
  private readonly unsubscribe = new Map<UnifiedSession<TClip>, () => void>();

  get sessions(): UnifiedSession<TClip>[] {
    return [...this.list];
  }

  readonly remove = (s: UnifiedSession<TClip>): void => {
    this.list = this.list.filter((x) => x !== s);
    const off = this.unsubscribe.get(s);
    this.unsubscribe.delete(s);
    if (off) off();
  };

  readonly add = (s: UnifiedSession<TClip>): (() => void) => {
    if (!s || s.disposed || this.unsubscribe.has(s)) return () => this.remove(s);
    this.list = [...this.list, s];
    this.unsubscribe.set(
      s,
      s.onChange((e) => {
        if (e === 'dispose') this.remove(s);
        else if ((e === 'active' && s.active) || (e === 'capture' && s.capture)) this.touch(s);
      }),
    );
    if (s.active) this.touch(s);
    return () => this.remove(s);
  };

  readonly capturing = (): UnifiedSession<TClip> | null => this.list.find((s) => s.shouldCapture()) || null;

  readonly routeOpen = (clip: ClipInputOf<TClip>): RouteOpenResult<TClip> => {
    const session = this.list.find((s) => s.shouldCapture());
    if (!session) return { captured: false };
    return { captured: true, session, added: session.addClip(clip) };
  };

  private touch(s: UnifiedSession<TClip>): void {
    this.list = [s, ...this.list.filter((x) => x !== s)];
  }
}

export function createUnifiedRegistry<TClip extends UnifiedClip = UnifiedClip>(): UnifiedRegistry<TClip> {
  return new UnifiedRegistryCore<TClip>();
}
