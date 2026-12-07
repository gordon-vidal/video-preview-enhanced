import type { Clock, TimerId } from '../playback/clock';
import type { CommitKind, Player, TabIntent } from '../playback/index';
import type { PageEvent } from '../session/contracts';
import type { PageRootMessage, WireClip } from '../session/VsCodePageWire';
import type { PageSession } from '../session/PageSession';
import type { StartLanding, StartTarget } from '../session/StartTarget';
import type { VsCodePagePlatform } from '../session/VsCodePagePlatform';
import type { VsCodeApi } from '../session/VsCodeWebviewPort';
import { MountLifetime } from '../ui/ViewShell';
import type { PlaybackClockSnapshot } from '../ui/view-mount';
import { ClipCatalog } from './ClipCatalog';
import { CanvasPixelReader, ClipSurfaces, PlaybackClockFeed, type PixelReader, type PreviewPainter } from './ClipSurfaces';
import { applySessionState, descriptorOf } from './clipSpecs';
import { DecoderFactory } from './DecoderFactory';
import { deliverToDecoder, isDecoderType, keyOf } from './decoderRoutes';
import { ExactFrames } from './ExactFrames';
import { InspectionSurface, type InspectionToolHosts } from './InspectionSurface';
import type {
  AudioTracks, BootEnv, ClipSpec, CreatePlayer, DesktopLegacyInputs, EndInfo, EngineAdapterApi, LegacyUiApi, LegacyViewApi,
  LegacyViewHandle, PageAdapter, PageConfig, PageDecoder, PageEngine, PagePort, PageProbes, Playback, PlayerHooks, RawMessage,
  Session, StateApi, SubtitleParts, TabState, TileOffset, ToolHosts, ViewPrefs, WorkspaceState,
} from './legacy';
import { OpeningOverlay } from './OpeningOverlay';
import { PageEngineCapabilities } from './PageEngineCapabilities';
import type { ReleaseStack } from './ReleaseStack';
import { StartupLog } from './StartupLog';
import { TileBudgets, type BudgetTarget, type BudgetTile } from './TileBudgets';
import { LegacyMarkup } from './LegacyMarkup';
import { SvelteShell } from './SvelteShell';
import { SveltePageView, type SveltePageViewDeps } from './SveltePageView';
import type { WorkspaceStateApi } from './WorkspaceBridge';
import type { WidgetLookup } from './WidgetLookup';

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;
const messageOf = (err: unknown): unknown => (isRec(err) && err['message']) || err;

/** What boot() opened before the page itself: the webview's port and the page platform over it. */
export interface PageParts {
  readonly env: BootEnv;
  readonly win: Window | null;
  readonly doc: Document;
  readonly vscode: VsCodeApi;
  readonly cfg: PageConfig;
  readonly S: StateApi;
  readonly EngineApi: EngineAdapterApi;
  /** media/player-ui.js: only the legacy view asks for it. */
  readonly uiApi: () => LegacyUiApi;
  readonly widgets: WidgetLookup;
  readonly Session: Session;
  readonly playbackApi: Playback;
  readonly clock: Clock;
  readonly canFrame: boolean;
  readonly host: PagePort;
  readonly platform: VsCodePagePlatform;
}

/** The session state the host last sent: the clips, capture and the limit. */
export interface SessionSnapshot {
  readonly ids: string[];
  readonly capture: boolean;
  readonly maxVideos: number | null;
}

/** The booted page: what its owner and the tests use. */
export interface UnifiedApp {
  readonly ui: LegacyViewApi;
  readonly view: LegacyViewHandle;
  readonly playerSession: PageSession;
  readonly host: PagePort;
  readonly platform: VsCodePagePlatform;
  readonly engine: PageEngine;
  readonly players: Map<string, PageDecoder>;
  readonly playback: Player;
  onHostMessage(message: unknown): void;
  pump(): void;
  tick(now: number): { busy: boolean };
  dispose(): void;
  isDisposed(): boolean;
  session(): SessionSnapshot | null;
}

const EXACT_TOOLS = new Set(['inspector', 'scopes', 'save', 'copy']);

/**
 * The page's composition root (ADR 0005, item 6): makes the decoders, the playback core, the session and the view over
 * the platform boot() opened, routes each host message (decoders, then the platform, the session and the view) and
 * releases everything it made in reverse, on dispose or when the platform says the page hides.
 */
export class UnifiedPage implements UnifiedApp {
  readonly players = new Map<string, PageDecoder>();
  readonly playback: Player;
  readonly playerSession: PageSession;
  readonly engine: PageEngine;
  readonly ui: LegacyViewApi;
  readonly view: LegacyViewHandle;
  readonly host: PagePort;
  readonly platform: VsCodePagePlatform;

  private readonly S: StateApi;
  private readonly cfg: PageConfig;
  private readonly doc: Document;
  private readonly win: Window | null;
  private readonly clock: Clock;
  private readonly log: (...a: unknown[]) => void;
  private readonly createPlayer: CreatePlayer | null;
  private readonly api: Playback;
  private readonly engineApi: EngineAdapterApi;
  private readonly sessionApi: Session;
  private readonly canFrame: boolean;
  private readonly catalog: ClipCatalog;
  private readonly exact: ExactFrames;
  private readonly overlay: OpeningOverlay;
  private readonly startup: StartupLog;
  private readonly feed = new PlaybackClockFeed();
  private surfaces: ClipSurfaces | null = null;
  private readonly statsMarks = new Map<string, unknown>();
  private readonly debugRestored = new Map<string, { frame: number; playing: boolean }>();
  private readonly lastShown = new Map<string, number>();
  private readonly behindNotified = new Set<string>();
  private readonly subtitleRequests = new WeakMap<object, { id: number | string | null }>();
  private readonly loopStats = { frames: 0, rests: 0 };
  private readonly tools: ToolHosts;
  private readonly audioTracks: AudioTracks;
  private readonly probes: PageProbes;
  private readonly start: StartTarget;
  private mounted: LegacyViewApi | null = null;
  private disposed = false;
  private opened = false;
  private tickPending = false;
  private raf: TimerId | null = null;
  private painted = false;
  private tickTime = 0;
  private pendingAutoPlay = false;
  /** When the clock showed its first picture; the Autoplay wait counts from it. */
  private clockShownAt: number | null = null;
  private autoplayTimer: unknown = null;
  private lastPosAt = -Infinity;
  private subsRenderQueued = false;
  private sessionNow: SessionSnapshot | null = null;
  private readonly budgets: TileBudgets;
  private pageHidden = false;

  constructor(parts: PageParts, private readonly undo: ReleaseStack) {
    const { env, win, doc, vscode, cfg, S, EngineApi, widgets, Session, clock, host, platform } = parts;
    this.S = S;
    this.cfg = cfg;
    const grid = widgets.global('CompareGrid');
    const mem = isRec(cfg.engine) && isRec(cfg.engine['mem']) ? cfg.engine['mem'] : null;
    this.budgets = new TileBudgets(isRec(cfg.engine) ? cfg.engine['frameCacheMB'] : undefined,
      (n) => (grid && typeof grid.tileMemory === 'function' ? Number(grid.tileMemory(mem, n).frames) : 0));
    this.doc = doc;
    this.win = win;
    this.clock = clock;
    this.host = host;
    this.platform = platform;
    this.api = parts.playbackApi;
    this.engineApi = EngineApi;
    this.sessionApi = Session;
    this.canFrame = parts.canFrame;
    // Layer-3 scenarios wait for host log lines such as "webview: first frame shown".
    this.log = env.log || ((...a: unknown[]) => host.post({ type: 'log', msg: a.map(String).join(' ') }));
    const factory = env.createPlayer !== undefined ? null : DecoderFactory.create(widgets, doc, vscode, cfg);
    this.createPlayer = env.createPlayer !== undefined ? env.createPlayer : factory && factory.createPlayer;
    const { compositor = null, sync = null } = env;

    undo.onStop(() => {
      this.disposed = true;
      if (this.raf !== null) clock.cancelFrame(this.raf);
      this.raf = null;
      this.tickPending = false;
    });
    undo.add(() => { for (const x of [sync, compositor]) if (x && typeof x.dispose === 'function') x.dispose(); });
    undo.add(() => {
      const errors: unknown[] = [];
      for (const id of [...this.players.keys()]) { try { this.disposePlayer(id); } catch (error) { errors.push(error); } }
      if (errors.length) throw errors[0];
    });

    this.exact = new ExactFrames({
      widgets, cfg, post: (m) => host.post(m), toast: (text, ms) => this.toast(text, ms), log: (s) => this.log(s),
      player: (id) => this.players.get(id), disposed: () => this.disposed,
    });
    this.catalog = new ClipCatalog(cfg, (clips) => EngineApi.create({
      clips, getPlayer: (id) => this.players.get(id) || null, compositor,
      pictureApi: widgets.get('VpePicture'), factsApi: widgets.get('VpeWebviewUi'), doc,
      streamInfo: (id) => this.catalog.streams.get(id) || null, clock,
      grabExact: (id, p) => this.exact.grab(id, p),
    }), (line) => this.log(line));
    this.engine = this.engineFacade(widgets);

    this.overlay = new OpeningOverlay({
      doc, part: () => this.mounted?.parts?.overlay || null, started: () => this.opened && !this.disposed,
      disposed: () => this.disposed, many: () => this.manyTiles(), nameOf: (id) => this.nameOf(id),
    });
    this.startup = new StartupLog({
      log: (line) => this.log(line), decoderCount: () => this.players.size,
      letterOf: (id) => {
        const i = this.mounted ? this.tab().tiles.indexOf(id) : -1;
        const letter = String(S.TILE_KEYS || '')[i];
        return i >= 0 && letter ? letter : null;
      },
      tiles: () => (this.disposed || !this.mounted ? null : this.tab().tiles),
      presented: (id) => this.api.presented(this.players.get(id)),
      secondsOf: (id, frame) => this.shownSeconds(id, frame),
    });
    undo.add(() => { clock.clearTimer(this.autoplayTimer); this.autoplayTimer = null; });

    this.playback = this.api.createPlayer({
      clock, targetOf: (t, id, frame) => this.targetOf(t, id, frame),
      sharedFrameOf: (t, id, frame) => this.sharedFrameOf(t, id, frame),
      rateNow: () => this.rateNow(), effectiveLoop: (t) => this.effectiveLoop(t), loopRangeOf: (t) => this.loopRangeOf(t),
      scheduleTick: () => this.scheduleTick(), log: (line) => this.log(line),
      offsetOf: (t, id) => this.offsetOf(t, id),
      soundIdNow: () => this.audioTracks.soundIdNow(),
      onRestored: (id, t) => {
        if (cfg.debug) this.debugRestored.set(id, { frame: t.frame, playing: t.playing });
        this.painted = true;
      },
      afterTileTick: (id, p, shown) => this.afterTileTick(id, p, shown),
    });
    this.playback.on('intent', ({ id, frame }) => {
      const ui = this.view$();
      const playing = this.tab().playing;
      if (typeof ui.onDecoderFrame === 'function') ui.onDecoderFrame(frame, id);
      else ui.setState(S.seekFrame(ui.getState(), frame), 'presentation');
      if (playing) this.reportPos(false);
      this.feedClock();
    });
    this.playback.on('ended', ({ info }) => this.onEnded(info));
    this.playback.on('error', ({ id, error }) => this.log(`decoder ${id} tick: ${String(error)}`));
    this.playback.on('state', (state) => {
      if (this.disposed) return;
      if (typeof this.mounted?.setLoading === 'function') this.mounted.setLoading(state.loading, this.tickTime);
      const behind = state.behind || [];
      if (!behind.length) this.behindNotified.clear();
      else {
        const fresh = behind.some((id) => !this.behindNotified.has(id));
        for (const id of behind) this.behindNotified.add(id);
        if (fresh) this.mounted?.slowPlayback({ variant: 'setupFfmpeg' });
      }
    });

    const specs = this.catalog.specs;
    const first = specs.values().next().value as ClipSpec;
    const cfgTiles: unknown[] = Array.isArray(cfg.tiles) ? cfg.tiles : [];
    const tileIds = cfgTiles.length ? cfgTiles.filter((id): id is string => typeof id === 'string' && specs.has(id)) : [first.id];
    const ws0 = S.createWorkspaceState({ tiles: tileIds.length ? tileIds : [first.id], capture: tileIds.length >= 2, frame: 0 });
    const meta0 = this.adapter.getClip(tileIds[0] || first.id);
    const initial: WorkspaceState = meta0
      ? S.syncClockMeta(ws0, { fps: meta0.fps, frames: meta0.frames })
      : ws0;

    const getUi = () => this.mounted;
    const getAdapter = () => this.adapter;
    const isDisposed = () => this.disposed;
    const W = widgets.byName;
    const toast = (text: unknown, ms?: unknown) => this.toast(text, ms);
    const log = (...a: unknown[]) => this.log(...a);
    const scheduleTick = () => this.scheduleTick();
    const clockIdOf = (t: TabState) => this.clockIdOf(t);
    const G = globalThis;
    this.tools = widgets.require('VpePlayerToolHosts').create({
      G, S, W, cfg, doc, win, players: this.players, clockIdOf, toast, log, getUi, getAdapter, isDisposed, scheduleTick,
      grabExact: (id: string, p: PageDecoder, opts?: { notify?: boolean }) => this.exact.grab(id, p, opts),
      exactKeyOf: (p: PageDecoder) => this.exact.keyOf(p),
      exactUsable: (p: PageDecoder | null | undefined) => this.exact.usable(p),
    });
    const { scopesHost, pixelHost, xrayHost } = this.tools;
    for (const toolHost of [scopesHost, pixelHost, xrayHost]) undo.add(() => toolHost.dispose());
    this.audioTracks = widgets.require('VpePlayerSubs').create({
      S, win, players: this.players, syncApi: this.api.sync, toast, log, getUi, getAdapter,
    });

    this.playerSession = new Session.PageSession({
      host: new Session.VsCodeHostAdapter({ port: host, ready: 'page', capabilities: { maxVideos: Session.MAX_VIDEOS_LIMIT } }),
      audio: Session.pageAudioOf(this.engine), scheduler: Session.pageSchedulerOf(win || G),
      capabilities: new PageEngineCapabilities({
        engine: this.engine, players: this.players, post: (m) => host.post(m),
        selectSubtitle: (clipId, track) => this.selectSubtitleStream(clipId, track),
      }),
    });
    undo.add(() => this.playerSession.dispose());
    const savedPage = platform.state.load();
    this.start = new Session.StartTarget({
      link: platform.launch.link, hostSaved: cfg.savedPos, session: this.playerSession, clock: () => this.startClock(),
      pageSaved: typeof savedPage.clipId === 'string' && typeof savedPage.time === 'number'
        ? { clipId: savedPage.clipId, seconds: savedPage.time } : null,
    });
    this.pendingAutoPlay = this.api.transport.initialAutoplay(this.start.linked, !!cfg.fromAutoNext, !!cfg.prefs?.autoplay);
    this.probes = widgets.require('VpePlayerProbe').create({
      S, W, win, doc, cfg, host, engine: this.engine, players: this.players, specs, streams: this.catalog.streams,
      timeline: this.api.timeline, playerSession: this.playerSession, clockIdOf,
      sharedFrameOf: (t: TabState, id: string, frame: number) => this.sharedFrameOf(t, id, frame),
      targetOf: (t: TabState, id: string, frame?: number) => this.targetOf(t, id, frame),
      playbackState: this.playback.state, loadOrder: (tiles: readonly string[]) => this.catalog.loadOrder(tiles),
      sharedContexts: () => (factory ? factory.sharedContexts() : 0),
      prefsNow: () => this.prefsNow(), loopPref: (pr: ViewPrefs | null) => this.loopPref(pr),
      log, scheduleTick, loopStats: this.loopStats, tickPending: () => this.tickPending, debugRestored: this.debugRestored,
      getUi, getAdapter, isDisposed,
      ...this.tools,
    });
    undo.add(() => this.probes.dispose());

    // Before the view mounts: the decoders hide before the view pauses, as when the root read setVisible first.
    undo.add(platform.subscribe((e) => { if (e.type === 'visibility') this.setHidden(!e.visible); }));
    const handle = this.mountView(parts, initial);
    this.view = handle;
    this.ui = handle.api;
    this.mounted = handle.api;
    this.start.begin();
    this.onIntent(this.tab(), 0, 'prefs');
    this.onChange(this.ui.getState());
  }

  /** Connects the host, listens to the platform and says ready: the page is live from here. */
  begin(): void {
    const { host, platform, win } = this;
    this.probes.start();
    host.connect((m) => this.onHostMessage(m));
    this.undo.add(platform.subscribe((e) => this.onPageEvent(e)));
    const onResize = () => { if (!this.disposed) { this.renderSubs(); this.tools.pixelHost.refresh(); } };
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('resize', onResize);
      this.undo.add(() => win.removeEventListener('resize', onResize));
    }
    platform.ready();
  }

  readonly pump = (): void => this.playback.pump();

  // Bound, as the old page object's closures were: probes and the debug console call them detached.
  readonly isDisposed = (): boolean => this.disposed;

  readonly session = (): SessionSnapshot | null =>
    (this.sessionNow ? { ...this.sessionNow, ids: this.sessionNow.ids.slice() } : null);

  readonly dispose = (): void => {
    if (this.disposed) return;
    // Before the stop (reportPos no-ops after): while playing it was sent at most every 2 s.
    try { this.reportPos(true); } catch {}
    const errors = this.undo.release();
    if (errors.length) throw errors[0];
  };

  private mountView(parts: PageParts, initial: WorkspaceState): LegacyViewHandle {
    const { doc, win, cfg } = this;
    const svelte = cfg.ui === 'svelte' ? SvelteShell.open(doc, parts.widgets.get('VpeSvelteUi'), this.log, { failOnMissing: !!cfg.debug }) : null;
    const scope = new MountLifetime(win || globalThis);
    // The scope goes after the view's own dispose: view, scope, then the session and the platform.
    this.undo.add(() => scope.dispose());
    const surfaces = this.surfaces = new ClipSurfaces({
      decoderOf: (id) => this.players.get(id) || null,
      canvasOf: (id) => { const p = this.players.get(id); return p?.cv || p?.canvas || null; },
      tiles: () => (this.mounted ? this.tab().tiles : []),
      feed: this.feed,
      reader: parts.env.pixelReader || new CanvasPixelReader(doc),
      preview: this.previewPainter(),
    }, scope.signal);
    if (svelte) return this.mountSvelte(parts, svelte, initial, scope, surfaces);
    const { S } = this;
    const panels = parts.widgets.get('VpeWebviewUi')?.PlayerPanels;
    const baseWidgets = parts.env.widgets || {};
    const { scopesHost, pixelHost, xrayHost } = this.tools;
    const legacy: DesktopLegacyInputs = {
      win, stateApi: S, engine: this.engine, host: this.host, transport: this.api.transport,
      widgets: panels ? { ...baseWidgets, VpePanels: this.audioTracks.wrapPanels(panels) } : baseWidgets,
      initial, prefs: cfg.prefs, railCfg: cfg.rail || cfg.railCfg, page: cfg.page, tickMs: 0,
      onChange: (ws) => this.onChange(ws), onIntent: (t, commit, kind) => this.onIntent(t, commit, kind),
      playbackState: this.playback.state, plan: this.playerSession,
      inspectWidgets: { scopes: scopesHost, inspector: pixelHost, xray: xrayHost },
    };
    const handle = parts.uiApi().mountDesktop(legacy)({ root: doc.body, session: this.playerSession, platform: this.platform, surfaces, scope });
    this.undo.add(() => handle.dispose());
    return handle;
  }

  /** The Svelte player alone: no legacy controller (media/player-ui.js) is made, its markup leaves the page while it runs. */
  private mountSvelte(parts: PageParts, svelte: SvelteShell, initial: WorkspaceState, scope: MountLifetime, surfaces: ClipSurfaces): LegacyViewHandle {
    const { doc, win, cfg } = this;
    const session = this.playerSession;
    const { scopesHost, pixelHost, xrayHost } = this.tools;
    const markup = LegacyMarkup.detach(doc);
    this.undo.add(() => markup.restore());
    const webviewUi = parts.widgets.require('VpeWebviewUi') as unknown as SveltePageViewDeps['ui'];
    const view = new SveltePageView({
      doc, win, cfg, S: this.S as WorkspaceStateApi, session, sessionApi: this.sessionApi, platform: this.platform, host: this.host,
      engine: this.engine, transport: this.api.transport, ui: webviewUi, ab: parts.widgets.require('VpeAbLoop').create(),
      visibility: parts.widgets.get('VpePlayerUiInput') ?? null, time: parts.widgets.get('VpeTime') ?? null, initial, audio: this.audioTracks,
      inspectWidgets: { scopes: scopesHost, inspector: pixelHost, xray: xrayHost }, ownsKey: svelte.ownsKey, signal: scope.signal,
      onChange: (ws) => this.onChange(ws), onIntent: (t, commit, kind) => this.onIntent(t, commit, kind),
      shownFrame: (id) => this.shownFrame(id),
    });
    const handle: LegacyViewHandle = { api: view, dispose: () => view.dispose() };
    this.undo.add(() => handle.dispose());
    const sources = view.svelteSources({ audio: this.audioTracks });
    const inspection = sources.inspection
      ? new InspectionSurface({
        controls: sources.inspection, tools: this.tools as unknown as InspectionToolHosts, canvasOf: (id) => surfaces.canvasOf(id),
        clockId: () => session.layout.peek().clockId, win: win || globalThis,
      })
      : null;
    const shell = svelte.mount({ session, platform: this.platform, surfaces, scope }, sources, inspection);
    this.undo.add(() => shell.dispose());
    return handle;
  }

  /** The frame a tile shows now: the realised playback's, else the engine's mapping of the clock frame. */
  private shownFrame(id: string): number {
    const st = this.playback.state();
    if (id in st.outOfRange) return st.shown[id] ?? st.target[id] ?? 0;
    const t = this.tab();
    const s = this.adapter.shownFrame(id, t.frame, this.offsetOf(t, id), t.fps);
    return s && s.frame !== null && s.frame !== undefined ? s.frame : t.frame;
  }

  private previewPainter(): PreviewPainter {
    // Read at each call: the engine is a facade over the clip catalog's current adapter.
    return {
      show: (clipId, seconds, target) => {
        const { engine } = this;
        if (typeof engine.thumbnail !== 'function') return false;
        engine.thumbnail(clipId, seconds, target, false);
        return true;
      },
      leave: (immediate) => { this.engine.thumbnailLeave?.(immediate); },
    };
  }

  private engineFacade(widgets: WidgetLookup): PageEngine {
    const own: Record<string, (...a: never[]) => unknown> = {
      unlockAudio: () => { for (const player of this.players.values()) player.unlockAudio?.(); },
      selectSubtitleStream: (clipId: string, trackId: number | string | null) => this.selectSubtitleStream(clipId, trackId),
      subtitleFrame: (id: string) => {
        const p = this.players.get(id);
        let seconds = NaN;
        try { seconds = p ? Number(p.currentTime?.()) : NaN; } catch { seconds = NaN; }
        return { seconds, gen: p && typeof p.gen === 'number' ? p.gen : undefined };
      },
      subtitlePicture: () => this.tools.pictureClientRect(),
      packetIndex: (id: string) => this.tools.xrayHost.packetIndex(id),
      chapters: (id: string) => this.tools.chaptersOf(id),
      exactFrames: (id: string, tool: string) => EXACT_TOOLS.has(tool) && this.exact.usable(this.players.get(id)),
      snapshot: (id: string, frame: number) => this.snapshot(id, frame),
    };
    const has = (k: string | symbol) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(own, k);
    const statsText = (id: string): string => {
      const p = this.players.get(id);
      if (!p) return '';
      if (typeof p.statsText === 'function') return p.statsText();
      const I = widgets.get('VpeInspect');
      if (!I || typeof I.formatStats !== 'function') return '';
      const res = I.formatStats(p, this.clock.now(), p.cv || p.canvas, this.statsMarks.get(id) || null);
      this.statsMarks.set(id, res.mark);
      return res.text;
    };
    // The view's tools read these once, so each must always exist (null / [] while nothing applies).
    return new Proxy({} as PageEngine, {
      get: (_t, k) => {
        if (k === 'quality') return (id: string) => this.catalog.streams.get(id) || null;
        if (k === 'statsText') return statsText;
        if (has(k)) return own[k as string];
        const adapter = this.adapter;
        const v: unknown = Reflect.get(adapter, k);
        return typeof v === 'function' ? v.bind(adapter) : v;
      },
      has: (_t, k) => k === 'statsText' || has(k) || k in this.adapter,
    });
  }

  private get adapter(): PageAdapter {
    return this.catalog.adapter;
  }

  private snapshot(id: string, frame: number): unknown {
    const p = this.players.get(id);
    if (!this.exact.usable(p)) return this.adapter.snapshot(id, frame);
    const key = this.exact.keyOf(p);
    return Promise.resolve(this.exact.grab(id, p)).then((r: unknown) => {
      const grab = isRec(r) ? r : null;
      if (grab && grab['png']) {
        return { clipId: id, frame, width: grab['w'], height: grab['h'], mimeType: 'image/png', data: grab['png'] };
      }
      if (!grab || this.disposed || this.players.get(id) !== p || this.exact.keyOf(p) !== key) return null;
      return this.adapter.snapshot(id, frame);
    }, () => null);
  }

  private view$(): LegacyViewApi {
    return this.mounted as LegacyViewApi;
  }

  private tab(): TabState {
    return this.S.getTab(this.view$().getState());
  }

  private manyTiles(): boolean {
    return this.mounted ? this.tab().tiles.length >= 2 : this.catalog.specs.size >= 2;
  }

  private nameOf(id: string): string {
    return (this.catalog.specs.get(id) || { name: undefined }).name || id;
  }

  private shownSeconds(id: string, frame: number | undefined): number {
    const p = this.players.get(id);
    let t = NaN;
    try { t = p && typeof p.currentTime === 'function' ? Number(p.currentTime()) : NaN; } catch {}
    if (Number.isFinite(t)) return t;
    const c = this.engine.getClip(id);
    const f = frame !== undefined ? frame : p && typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : 0;
    return c && c.fps > 0 ? (Number(f) || 0) / c.fps : 0;
  }

  private rateNow(): number {
    return Number(this.prefsNow()?.rate) || 1;
  }

  private prefsNow(): ViewPrefs | null {
    const ui = this.mounted;
    return ui && typeof ui.getPrefs === 'function' ? ui.getPrefs() || null : null;
  }

  private loopPref(pr: ViewPrefs | null): boolean {
    return !!pr && (pr.onEnd !== undefined ? pr.onEnd === 'loop' : !!pr.loop);
  }

  private sessionAbRange(): { a: number | null; b: number | null } | null {
    const ab = this.playerSession?.transport.peek().ab;
    if (!ab || (!ab.a && !ab.b)) return null;
    return { a: ab.a?.time ?? null, b: ab.b?.time ?? null };
  }

  private effectiveLoop(t: TabIntent | null): boolean {
    const abSet = Boolean(this.sessionAbRange() || this.prefsNow()?.abSet);
    return this.api.transport.decoderLoop(t?.tiles?.length ?? 1, this.loopPref(this.prefsNow()) && !abSet);
  }

  private loopRangeOf(t: TabIntent | null) {
    const { timeline } = this.api;
    const pr = this.prefsNow();
    const fps = Number(t?.fps) > 0 ? Number(t?.fps) : 30;
    const dur = t && t.maxFrame > 0 ? t.maxFrame / fps : 0;
    const abRange = this.sessionAbRange() ?? pr?.abRange;
    if (abRange) {
      const start = abRange.a ?? 0;
      const end = abRange.b ?? dur;
      if (end > start) return { start: timeline.timelineSec(start), end: timeline.timelineSec(end) };
    }
    if (this.loopPref(pr) && dur > 0) return { start: timeline.timelineSec(0), end: timeline.timelineSec(dur) };
    return null;
  }

  private offsetOf(t: TabIntent, id: string): TileOffset {
    return this.S.getOffset ? this.S.getOffset(t as TabState, id) : null;
  }

  private clockIdOf(t: TabIntent): string | null {
    return this.api.sync.clockIdOf(t.tiles, t.clockId) ?? null;
  }

  /** Not before 'open': the host serves blocks only from then on. */
  private ensurePlayer(id: string, replacing = false): PageDecoder | null {
    const { createPlayer } = this;
    if (this.players.has(id) || !this.opened || this.disposed || typeof createPlayer !== 'function') {
      return this.players.get(id) || null;
    }
    const spec = this.catalog.specs.get(id) || { id };
    let port: PageDecoder | null = null;
    const current = () => !!port && this.players.get(id) === port;
    const hooks: PlayerHooks = {
      clock: this.clock,
      onAudioBlocked: (blocked) => { if (current()) this.mounted?.onAudioBlocked(id, blocked); },
      onFrame: (f) => {
        if (current()) this.playback.onFrame(id, f);
        this.overlay.markReady();
        this.startup.notePresented(id, f);
      },
      // media/engine.js says ready before a picture: the overlay waits for one (isReady).
      onReady: () => {
        if (this.isReady(this.players.get(id))) this.overlay.markReady();
        if (this.mounted) this.mounted.render();
        this.scheduleTick();
      },
      onMeta: () => this.onPlayerMeta(id),
      onEnded: (info) => { if (current()) this.playback.onEnded(id, info); },
      post: (m) => { if (!this.disposed) this.host.post(m); },
      log: (...a) => this.startup.decoderLog(id, a),
      wake: () => this.scheduleTick(),
      showMessage: (msg, hint) => this.overlay.show(id, msg, hint),
      toast: (text, ms) => this.toast(text, ms),
      getRate: () => this.rateNow(),
      getLoop: () => this.effectiveLoop(this.mounted ? this.tab() : null),
      getMuted: () => {
        const s = typeof this.adapter.sound === 'function' ? this.adapter.sound() : null;
        return s ? s.soundSource !== id || !!s.muted : !!(this.prefsNow() || {}).muted;
      },
      getVolume: () => {
        const s = typeof this.adapter.sound === 'function' ? this.adapter.sound() : null;
        const v = s ? Number(s.volume) : Number((this.prefsNow() || {}).volume);
        return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
      },
      onTracks: (pl) => this.onPlayerTracks(id, pl),
      isClock: () => {
        const t = this.mounted ? this.tab() : null;
        return !t || t.tiles.length < 2 || this.clockIdOf(t) === id;
      },
      isPriority: () => {
        const t = this.mounted ? this.tab() : null;
        return !t || t.tiles.length < 2 || this.clockIdOf(t) === id || this.spotlightIdOf(t) === id;
      },
      tileCount: () => {
        const t = this.mounted ? this.tab() : null;
        return t ? Math.max(1, t.tiles.length) : 1;
      },
    };
    try {
      // openWith is kept, not taken once: a reopened or restarted clip opens with the host's meta again.
      const p = createPlayer({ ...spec, ...(this.catalog.openWith.get(id) || {}) }, this.host, hooks);
      if (p) {
        port = p;
        this.players.set(id, p);
        if (replacing) this.playback.restartTile(id, p);
        else this.playback.addTile({ id }, p);
        if (typeof p === 'object') p.onSubCue = (c) => this.onSubCue(id, c);
        this.probes.syncLumaCapture();
        this.syncBudgets();
      }
      if (p && this.isReady(p)) this.overlay.markReady();
      return p || null;
    } catch (err) {
      const msg = String(messageOf(err));
      this.log(`decoder could not start for ${id}: ${msg}`);
      this.overlay.show(id, 'The decoder failed to start.', msg);
      return null;
    }
  }

  /** A decoder that counts its pictures is ready only once one is shown; `ready` is for stubs. */
  private isReady(p: PageDecoder | undefined): boolean {
    return !!p && (this.api.presented(p)
      || (p.ready === true && !('firstShown' in p) && !('shownCount' in p) && typeof p.shown !== 'number'));
  }

  private toast(text: unknown, ms?: unknown): void {
    if (!this.disposed && this.mounted && text) {
      this.playerSession.execute({ type: 'showToast', text: String(text), ...(Number(ms) > 0 ? { ms: Number(ms) } : {}) });
    }
  }

  private reportPos(force = true, atEnd = false): void {
    if (this.disposed || !this.mounted) return;
    const now = this.clock.now();
    if (!force && now - this.lastPosAt < 2000) return;
    const t = this.tab();
    const cid = this.clockIdOf(t);
    const c = cid ? this.engine.getClip(cid) : null;
    const fps = (c && c.fps) || t.fps || 0;
    const d = (c && c.duration) || (fps > 0 && t.maxFrame > 0 ? t.maxFrame / fps : 0);
    if (cid && fps > 0 && d > 0) {
      this.lastPosAt = now;
      this.host.post({ type: 'pos', clipId: cid, t: atEnd ? d : t.frame / fps, d });
    }
  }

  private onPlayerMeta(id: string): void {
    if (this.disposed) return;
    const p = this.players.get(id);
    const spec = this.catalog.specs.get(id);
    if (!this.catalog.live()) this.catalog.rebuild();
    else if (p && spec) {
      const meta = p.meta || {};
      const video = (p.info && p.info.video) || {};
      const learnt: Record<string, unknown> = {
        fps: Number(p.fps) > 0 ? Number(p.fps) : meta['fps'], frames: Number(p.n) > 0 ? Number(p.n) : meta['frames'],
        duration: meta['duration'], width: video.sourceWidth || video.width, height: video.sourceHeight || video.height,
        size: meta['size'],
      };
      const next: ClipSpec = { ...spec };
      for (const [k, v] of Object.entries(learnt)) if (!(Number(next[k]) > 0) && Number(v) > 0) next[k] = Number(v);
      // Decoder-measured rate and length win over the probe: a container header can lie (AVI: 600 fps for 30).
      if (Number(p.fps) > 0) next.fps = Number(p.fps);
      if (Number(p.n) > 0) next.frames = Number(p.n);
      this.catalog.update(id, next);
    }
    const ui = this.mounted;
    if (!ui) return;
    const t = this.tab();
    // Any tile, not just the clock: the session converts each tile's offset at that tile's own rate.
    if (typeof ui.syncClockMeta === 'function') ui.syncClockMeta();
    else if (this.clockIdOf(t) === id) {
      const c = this.engine.getClip(id);
      if (c) {
        const next = this.S.syncClockMeta(ui.getState(), { fps: c.fps, frames: c.frames });
        if (next !== ui.getState()) ui.setState(next);
      }
    }
    ui.render();
    this.scheduleTick();
  }

  private disposePlayer(id: string): void {
    const p = this.players.get(id);
    this.players.delete(id);
    if (p && !this.disposed) this.mounted?.onAudioBlocked(id, false);
    this.playback.removeTile(id);
    this.lastShown.delete(id);
    this.budgets.forget(id);
    if (this.cfg.debug) this.debugRestored.delete(id);
    this.exact.invalidate(id);
    // Picture cues carry this decoder's worker gen: a new decoder must read them again.
    this.subsSession()?.forgetCues(id);
    if (p && typeof p.dispose === 'function') { try { p.dispose(); } catch {} }
    try { p?.engineHost?.dispose(); } catch (err) { this.log(`engine host ${id}: ${messageOf(err)}`); }
  }

  private syncPlayers(ws: WorkspaceState): void {
    const wanted = new Set<string>();
    for (const t of ws.tabs) for (const id of t.tiles) wanted.add(id);
    for (const id of [...this.players.keys()]) if (!wanted.has(id)) this.disposePlayer(id);
    for (const id of [...this.catalog.registered]) if (!wanted.has(id)) this.catalog.forget(id);
    for (const id of wanted) this.ensurePlayer(id);
  }

  private sharedFrameOf(t: TabIntent, id: string, frame: number): number {
    const off = this.offsetOf(t, id);
    const adapter = this.adapter;
    if (typeof adapter.clockFrameFromDecoder === 'function') return adapter.clockFrameFromDecoder(id, frame, off, t.fps);
    const c = this.engine.getClip(id);
    const fps = (c && c.fps) || t.fps || 24;
    const { engineApi } = this;
    if (engineApi && typeof engineApi.sharedFrameAt === 'function') return engineApi.sharedFrameAt(frame, fps, t.fps, off);
    const o: { unit?: string; v?: number } = typeof off === 'object' && off ? off : {};
    return Math.round(frame) - Math.round(off ? (o.unit === 'ms' ? ((Number(o.v) || 0) / 1000) * fps : Number(o.v) || 0) : 0);
  }

  private afterTileTick(id: string, p: PageDecoder, shown: boolean): void {
    const isClock = id === this.clockIdOf(this.tab());
    if (!this.startup.complete) this.startup.notePresented(id);
    if (shown) this.overlay.markReady();
    if (isClock && shown && !this.start.landed) this.landOn(() => this.start.land());
    if (isClock && shown && this.clockShownAt === null) this.clockShownAt = this.clock.now();
    const wait = this.pendingAutoPlay && this.clockShownAt !== null ? this.start.autoplayWait(this.clock.now() - this.clockShownAt) : 0;
    if (this.api.transport.autoplayReady(this.pendingAutoPlay && wait === 0, shown, isClock)) {
      this.pendingAutoPlay = false;
      const ui = this.view$();
      const ws = ui.getState();
      if (!this.S.getTab(ws).playing) ui.setState(this.S.togglePlay(ws));
    } else if (wait > 0 && Number.isFinite(wait) && this.autoplayTimer === null) {
      // A paused page stops ticking: this tick asks again when the wait ends.
      this.autoplayTimer = this.clock.setTimer(() => { this.autoplayTimer = null; this.scheduleTick(); }, wait);
    }
    const count = this.api.decoderPort.factsOf(p).shownCount;
    if (count > 0 && count !== this.lastShown.get(id)) {
      this.lastShown.set(id, count);
      this.painted = true;
    }
  }

  private onEnded(info: EndInfo | undefined): void {
    const ui = this.view$();
    const t = this.tab();
    const onEnd = this.prefsNow()?.onEnd || 'off';
    if (info?.natural) {
      this.log(`end of file: ${onEnd}`);
      this.reportPos(true, true);
    }
    if (typeof ui.onDecoderEnded === 'function') {
      const stopped = this.api.transport.reportedReason(info) !== 'natural';
      ui.onDecoderEnded(stopped ? { natural: false, stopped: true } : { natural: !!info?.natural });
    } else if (t.playing) ui.setState(this.S.togglePlay(ui.getState()), 'presentation');
    this.feedClock();
  }

  readonly tick = (now: number): { busy: boolean } => {
    const ui = this.mounted;
    if (this.disposed || !ui) return { busy: false };
    this.painted = false;
    this.tickTime = now;
    const result = this.playback.tick(now);
    if (this.painted && !this.disposed) {
      ui.render();
      if (!this.tab().playing) this.tools.pixelHost.refresh();
    }
    this.renderSubs();
    this.tools.xrayHost.tick();
    this.tools.scopesHost.tick(now);
    this.tools.exactHost.tick(now);
    this.probes.check();
    this.feedClock();
    return result;
  };

  private readonly frame = (now: number): void => {
    this.raf = null;
    if (this.disposed || !this.mounted) { this.tickPending = false; return; }
    // A wake from inside the tick asks for nothing more: the check below decides.
    let working: boolean;
    try { working = this.tick(Number.isFinite(now) ? now : this.clock.now()).busy; } finally { this.tickPending = false; }
    this.loopStats.frames++;
    if (this.disposed || !this.mounted) return;
    // Open scopes keep the loop going: their GPU read finishes on a later frame.
    if (working || this.tools.scopesHost.active() || this.tools.exactHost.waiting()) this.scheduleTick();
    else this.loopStats.rests++;
  };

  private scheduleTick(): void {
    if (this.tickPending || this.disposed || !this.canFrame) return;
    this.tickPending = true;
    this.raf = this.clock.requestFrame(this.frame);
  }

  private targetOf(t: TabIntent, id: string, frame = t.frame): number | null {
    const s = this.adapter.shownFrame(id, frame, this.offsetOf(t, id), t.fps);
    return s && s.frame !== null && s.frame !== undefined ? s.frame : null;
  }

  private onIntent(t: TabIntent, commit: number, kind: CommitKind): void {
    if (!this.mounted || this.disposed) return;
    this.syncPlayers(this.mounted.getState());
    this.playback.setIntent(t, commit, kind);
    if (kind === 'change' || kind === 'restart' || (kind === 'play' && !t.playing)) this.reportPos();
    if (t.playing) this.probes.wake();
    this.feedClock();
  }

  private onChange(ws: WorkspaceState): void {
    if (this.disposed) return;
    const t = this.S.getTab(ws);
    this.surfaces?.tilesChanged();
    this.doc.body.classList.toggle('compare', t.tiles.length >= 2);
    this.syncBudgets();
    if (this.cfg.debug) this.probes.syncLumaCapture();
    this.renderSubs();
    this.tools.pixelHost.refresh();
    if (this.cfg.debug && this.mounted) {
      this.probes.installCompareDebug();
      if (t.playing) this.probes.wake();
    }
    this.feedClock();
  }

  /** The view's playback clock: its tab and the clock clip's numbers, set only when they changed. */
  private feedClock(): void {
    if (this.disposed || !this.mounted) return;
    const t = this.tab();
    const cid = this.clockIdOf(t);
    const c = cid ? this.adapter.getClip(cid) : null;
    const fps = Number(t.fps) > 0 ? Number(t.fps) : 0;
    // The tab's maxFrame is the slider's extent, at least 1: a one-frame clip would show a frame it does not have.
    const known = cid ? this.knownLength(cid).frames : 0;
    const frames = known || Math.max(0, Number(t.maxFrame) + 1) || 0;
    const frame = frames > 0 ? Math.min(t.frame, frames - 1) : t.frame;
    const ranges = cid && typeof this.adapter.bufferedRanges === 'function' ? this.adapter.bufferedRanges(cid) : [];
    const last: unknown = Array.isArray(ranges) && ranges.length ? ranges[ranges.length - 1] : null;
    const bufferedEnd = Array.isArray(last) && Number.isFinite(Number(last[1])) ? Number(last[1]) : 0;
    const snapshot: PlaybackClockSnapshot = {
      time: fps > 0 ? frame / fps : 0, frame, duration: (c && c.duration) || (fps > 0 ? frames / fps : 0),
      frames, fps, playing: !!t.playing, bufferedEnd,
    };
    this.feed.update(snapshot);
  }

  private startClock() {
    if (this.disposed || !this.mounted) return null;
    const cid = this.clockIdOf(this.tab());
    if (!cid) return null;
    const { fps, frames, duration } = this.knownLength(cid);
    const live = this.catalog.specs.get(cid)?.['live'];
    return { clipId: cid, fps, frames, ...(duration ? { duration } : {}), ...(live ? { live: true } : {}) };
  }

  /** A clip's length as far as it is known (0 when not): its spec, else its decoder. */
  // Not engine.getClip: it fills an unknown length with a made-up one (240 frames) that a resume would land in.
  private knownLength(cid: string): { fps: number; frames: number; duration: number } {
    const spec: ClipSpec = this.catalog.specs.get(cid) || { id: cid };
    const p = this.players.get(cid);
    const pos = (v: unknown) => (Number(v) > 0 ? Number(v) : 0);
    const fps = pos(spec.fps) || pos(p && p.fps);
    const duration = pos(spec.duration);
    const frames = pos(spec.frames) || pos(p && p.n) || (duration && fps ? Math.round(duration * fps) : 0);
    return { fps, frames, duration };
  }

  /**
   * A landing the session already stood on moves no decoder: a decoder that shows a picture must show that frame
   * (one still opening lands on its start anyway).
   */
  private landOn(landFn: () => StartLanding | null): void {
    if (this.disposed || !this.mounted) return;
    const before = this.tab().frame;
    const landing = landFn();
    if (!landing || landing.kind === 'start' || landing.frame !== before) return;
    const t = this.tab();
    const cid = this.clockIdOf(t);
    const p = cid ? this.players.get(cid) : undefined;
    if (!p || !this.api.presented(p)) return;
    let shown = NaN;
    try { shown = p && typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : NaN; } catch { shown = NaN; }
    if (shown !== landing.frame) this.playback.reconcile(t, { force: true, frame: landing.frame });
  }

  private subsSession(): SubtitleParts | null {
    return this.mounted && this.mounted.parts ? this.mounted.parts.subs || null : null;
  }

  private tracksOf(p: PageDecoder | undefined) {
    try { return p && typeof p.tracks === 'function' ? p.tracks() || null : null; } catch { return null; }
  }

  private trackErr(what: string): (err: unknown) => void {
    return (err) => { if (!isRec(err) || !err['disposed']) this.log(`${what} failed: ${messageOf(err)}`); };
  }

  private renderSubs(): void {
    const ui = this.mounted;
    if (!this.disposed && ui && ui.parts && ui.parts.subsView) ui.parts.subsView.render();
  }

  private selectSubtitleStream(clipId: string, trackId: number | string | null): void {
    for (const [cid, p] of this.players) {
      if (!p || typeof p.selectSub !== 'function') continue;
      const tr = this.tracksOf(p);
      if (!tr) continue;
      const want = cid === clipId ? trackId : null;
      const pending = this.subtitleRequests.get(p);
      if (pending ? pending.id === want : (tr.subId ?? null) === want) continue;
      // The decoder serializes track changes: its reported selection can lag a queued request.
      const request = { id: want };
      this.subtitleRequests.set(p, request);
      const finish = () => { if (this.subtitleRequests.get(p) === request) this.subtitleRequests.delete(p); };
      try {
        Promise.resolve(p.selectSub(want)).catch(this.trackErr('selectSub')).finally(finish);
      } catch (err) {
        finish();
        this.trackErr('selectSub')(err);
      }
    }
  }

  private onPlayerTracks(id: string, pl: PageDecoder): void {
    if (this.disposed) return;
    const tr = this.tracksOf(pl);
    const s = this.subsSession();
    if (s && tr) s.onEmbeddedTracks(id, Array.isArray(tr.sub) ? tr.sub : []);
    this.audioTracks.onPlayerTracks(id, pl);
  }

  private onSubCue(id: string, c: unknown): void {
    const s = this.subsSession();
    if (this.disposed || !s || !s.onEmbeddedCue(id, c) || this.subsRenderQueued) return;
    this.subsRenderQueued = true;
    void Promise.resolve().then(() => { this.subsRenderQueued = false; this.renderSubs(); });
  }

  private setHidden(hidden: boolean): void {
    if (this.disposed) return;
    this.pageHidden = hidden;
    // Shown again: the shares before the decoders read on; hidden: after they stopped.
    if (!hidden) this.syncBudgets();
    this.playback.setHidden(hidden);
    for (const p of this.players.values()) if (p && typeof p.setHidden === 'function' && typeof p.setWant !== 'function') p.setHidden(hidden);
    if (hidden) this.syncBudgets();
  }

  /** The enlarged tile in Spotlight, else null. */
  private spotlightIdOf(t: TabState): string | null {
    if (t.layout !== 'spotlight' || t.tiles.length < 2) return null;
    return t.spotlightId && t.tiles.includes(t.spotlightId) ? t.spotlightId : t.tiles[0] ?? null;
  }

  /** Each decoder's share of the page's frame memory, by role: on tile, Spotlight, clock, visibility or setting changes. */
  private syncBudgets(): void {
    if (this.disposed || !this.mounted) return;
    const t = this.tab();
    const clock = this.clockIdOf(t);
    const shown = new Set(t.tiles);
    const spot = this.spotlightIdOf(t);
    const tiles: BudgetTile[] = [...this.players.keys()].map((id) => ({
      id,
      role: this.pageHidden ? 'hidden' : !shown.has(id) ? 'offscreen' : id === clock ? 'clock' : id === spot ? 'spotlight' : 'secondary',
    }));
    this.budgets.apply(tiles, t.tiles.length, (id) => this.players.get(id) as BudgetTarget | undefined);
  }

  private onPageEvent(e: PageEvent): void {
    if (e.type === 'pageHide') this.dispose();
    else if (e.type === 'goto') this.landOn(() => this.start.follow(e.link));
    else if (e.type === 'frameCache') { if (this.budgets.setSetting(e.mb)) this.syncBudgets(); }
    // A hidden webview may be discarded without a pagehide: report the position when it hides.
    else if (e.type === 'hidden' && !this.disposed) this.reportPos(true);
  }

  readonly onHostMessage = (msg: unknown): void => {
    if (this.disposed || !isRec(msg) || typeof msg['type'] !== 'string') return;
    const m = msg as RawMessage;
    if (this.sessionApi.isPageRootType(m.type)) {
      const root = this.sessionApi.pageRootMessageOf(m);
      if (root) this.onRootMessage(root);
      return;
    }
    if (isDecoderType(m.type)) { this.routeDecoder(m); return; }
    const tile = this.sessionApi.tileMessageOf(m);
    if (tile && tile.type !== 'removeVideo') {
      const id = tile.event.clip.id;
      if (!(tile.type === 'replaceTile' && this.catalog.replaceJoined(tile.event.oldId, id))) this.catalog.join(id);
      this.catalog.add({ ...m, clipId: id });
      this.ensurePlayer(id);
    }
    const ui = this.view$();
    this.sessionApi.routeHostMessage(m, { platform: this.platform, session: this.playerSession, view: ui });
    // A message the controller declined (a duplicate, a full view) must leave no decoder behind.
    this.syncPlayers(ui.getState());
  };

  private onRootMessage(r: PageRootMessage): void {
    switch (r.type) {
      case 'sessionState': this.onSessionState(r); return;
      case 'open': this.onOpen(r.clips); return;
      case 'libav': this.onLibav(r); return;
      case 'frame': this.onFrame(r); return;
      // The tile's own decoder reads these as they came, checked: the reply's own keys, the variants the decoder kept.
      case 'exactFrame': this.routeDecoder({ ...r.reply, type: 'exactFrame' }); return;
      case 'stream': this.routeDecoder({
        type: 'stream', ...(r.key !== null ? { clipId: r.key } : {}), ...(r.quality ? { quality: r.quality } : {}),
      }); return;
      default: { const never: never = r; return never; }
    }
  }

  private routeDecoder(m: RawMessage): void {
    const key = keyOf(m);
    let ids: unknown[] = [];
    if (key !== null) ids = [key];
    else if (m.type === 'resize' && Array.isArray(m['tiles'])) {
      const shown = this.mounted ? this.tab().tiles : [];
      ids = (m['tiles'] as unknown[]).map((i) => (typeof i === 'number' ? shown[i] : i));
    } else if (this.players.size === 1) ids = [...this.players.keys()];
    else if (m.type === 'exactFrame' && this.exact.only() !== null) ids = [this.exact.only()];
    for (const id of ids) {
      const p = typeof id === 'string' ? this.players.get(id) : undefined;
      if (m.type === 'stream' && typeof id === 'string' && this.catalog.specs.has(id)) {
        const quality = m['quality'];
        if (isRec(quality) && Array.isArray(quality['variants'])) this.catalog.streams.set(id, quality);
        else this.catalog.streams.delete(id);
        if (this.mounted) {
          this.mounted.render();
          this.audioTracks.refreshPanels();
        }
      }
      if (m.type === 'exactFrame' && !(p && typeof p.onExactFrame === 'function')) {
        const ex = typeof id === 'string' ? this.exact.requester(id) : undefined;
        if (ex) ex.onReply({ ...m, page: this.cfg.page }).then(() => this.scheduleTick(), () => {});
        continue;
      }
      if (!p) continue;
      const msg = m.type === 'thumb' ? { ...m, page: this.cfg.page } : m;
      try { deliverToDecoder(p, msg); } catch (err) { this.log(`${m.type}: ${messageOf(err)}`); }
    }
  }

  private lifecycleClip(key: string | null, index: number | null): string | null {
    if (key !== null) return this.catalog.specs.has(key) || this.players.has(key) ? key : null;
    const tiles = this.mounted ? this.tab().tiles : [...this.catalog.specs.keys()];
    if (index !== null) {
      const id = tiles[index];
      if (typeof id === 'string') return id;
    }
    return tiles.length === 1 ? tiles[0] ?? null : null;
  }

  private restartPlayer(id: string): PageDecoder | null {
    const replacing = this.players.has(id);
    this.disposePlayer(id);
    const p = this.ensurePlayer(id, replacing);
    if (!replacing) this.playback.applyIntent();
    return p;
  }

  private onFrame(r: Extract<PageRootMessage, { type: 'frame' }>): void {
    const id = this.lifecycleClip(r.key, null);
    if (id === null) { this.log('frame: no clip for it'); return; }
    const p = this.players.get(id);
    if (p && typeof p.onFrame === 'function') p.onFrame(r.index, r.data, r.req ?? undefined);
    this.scheduleTick();
  }

  private onLibav(r: Extract<PageRootMessage, { type: 'libav' }>): void {
    const id = this.lifecycleClip(r.key, r.index);
    if (id === null) { this.log('libav: no clip for it'); return; }
    const { catalog } = this;
    const meta = r.meta;
    catalog.openWith.set(id, meta ? { meta } : {});
    const spec = catalog.specs.get(id);
    if (spec && meta) {
      const patch: ClipSpec = { ...spec };
      if (typeof meta['native'] === 'boolean') patch['native'] = meta['native'];
      if (meta['live'] !== undefined) patch['live'] = !!meta['live'];
      if (meta['url']) { patch['sourceKind'] = 'url'; patch['kind'] = 'url'; }
      if (typeof meta['host'] === 'string' && meta['host']) patch['host'] = meta['host'];
      catalog.update(id, patch);
    }
    this.restartPlayer(id);
  }

  private onOpen(clips: readonly WireClip[]): void {
    for (const c of clips) this.catalog.add({ clipId: c.clipId, clip: c.clip });
    this.opened = true;
    this.syncPlayers(this.view$().getState());
    if (typeof this.createPlayer !== 'function' || [...this.players.values()].some((p) => this.isReady(p))) this.overlay.markReady();
    this.playback.reset();
  }

  private onSessionState(m: Extract<PageRootMessage, { type: 'sessionState' }>): void {
    const ids = [...m.ids];
    for (const c of m.clips) this.catalog.add({ clipId: c.clipId, label: c.label ?? undefined, clip: descriptorOf(c.clip) });
    const maxVideos = m.maxVideos ?? undefined;
    const capture = m.capture ?? undefined;
    this.sessionNow = { ids, capture: !!capture, maxVideos: maxVideos === undefined ? null : maxVideos };
    const ui = this.view$();
    const ws = ui.getState();
    const next = applySessionState(this.S, ws, ids, { capture, maxVideos });
    // setState before onOpen: no decoder starts for a clip the session dropped.
    this.opened = true;
    if (next !== ws) ui.setState(next);
    this.start.offer(m.start);
    this.onOpen([]);
  }
}
