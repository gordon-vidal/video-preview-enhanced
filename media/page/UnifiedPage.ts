import type { Clock, TimerId } from '../playback/clock';
import type { CommitKind, Player, TabIntent } from '../playback/index';
import type { IPagePlatform, PageEvent } from '../session/contracts';
import type { PageSession } from '../session/PageSession';
import type { StartLanding, StartTarget } from '../session/StartTarget';
import type { VsCodeApi } from '../session/VsCodeWebviewPort';
import { PictureReads } from '../ui/PictureProvenance';
import { MountLifetime } from '../ui/ViewShell';
import { ClipCatalog } from './ClipCatalog';
import { ClipSurfaces, PlaybackClockFeed } from './ClipSurfaces';
import { ClockReport } from './ClockReport';
import { DecoderFactory } from './DecoderFactory';
import { DecoderRoster } from './DecoderRoster';
import { committedOf, ExactFrames } from './ExactFrames';
import { HostRouter, type SessionSnapshot } from './HostRouter';
import { InspectionSurface, type InspectionToolHosts } from './InspectionSurface';
import type {
  AudioTracks,
  BootEnv,
  ClipSpec,
  EndInfo,
  EngineAdapterApi,
  PageConfig,
  PageDecoder,
  PageEngine,
  PagePort,
  PageProbes,
  PageViewApi,
  PageViewApiHandle,
  Playback,
  Session,
  TabState,
  ToolHosts,
  ViewPrefs,
  WorkspaceState,
} from './types';
import { OpeningOverlay } from './OpeningOverlay';
import { PageEngineCapabilities } from './PageEngineCapabilities';
import { PageEngineFacade } from './PageEngineFacade';
import { PageScope } from './PageScope';
import type { ReleaseStack } from './ReleaseStack';
import { StartupLog } from './StartupLog';
import { SubtitleRouter } from './SubtitleRouter';
import { TabReadings } from './TabReadings';
import { TileBudgets, type BudgetTarget, type BudgetTile } from './TileBudgets';
import { SvelteShell } from './SvelteShell';
import { SveltePageView, type SveltePageViewDeps } from './SveltePageView';
import { WorkspaceModel as S } from './WorkspaceModel';
import type { WidgetLookup } from './WidgetLookup';
import { bestEffort } from '../playback/best-effort';
import { isRec } from '../wire/schema';

export type { SessionSnapshot } from './HostRouter';

const INERT_PROBES: PageProbes = {
  syncLumaCapture() {},
  installCompareDebug() {},
  wake() {},
  check() {},
  start() {},
  dispose() {},
};

/** What boot() opened before the page itself: the webview's port and the page platform over it. */
export interface PageParts {
  readonly env: BootEnv;
  readonly win: Window | null;
  readonly doc: Document;
  readonly vscode: VsCodeApi;
  readonly cfg: PageConfig;
  readonly EngineApi: EngineAdapterApi;
  readonly widgets: WidgetLookup;
  readonly Session: Session;
  readonly playbackApi: Playback;
  readonly clock: Clock;
  readonly canFrame: boolean;
  readonly host: PagePort;
  readonly platform: IPagePlatform;
}

/** The booted page: what its owner and the tests use. */
export interface UnifiedApp {
  readonly ui: PageViewApi;
  readonly view: PageViewApiHandle;
  readonly playerSession: PageSession;
  readonly host: PagePort;
  readonly platform: IPagePlatform;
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

/**
 * The page's composition root (ADR 0005, item 6): makes the decoders, the playback core, the session and the view over
 * the platform boot() opened, routes each host message (decoders, then the platform, the session and the view) and
 * releases everything it made in reverse, on dispose or when the platform says the page hides.
 */
export class UnifiedPage implements UnifiedApp {
  readonly players: Map<string, PageDecoder>;
  readonly playback: Player;
  readonly playerSession: PageSession;
  readonly engine: PageEngine;
  readonly ui: PageViewApi;
  readonly view: PageViewApiHandle;
  readonly host: PagePort;
  readonly platform: IPagePlatform;

  private readonly scope: PageScope;
  private readonly cfg: PageConfig;
  private readonly doc: Document;
  private readonly win: Window | null;
  private readonly clock: Clock;
  private readonly api: Playback;
  private readonly sessionApi: Session;
  private readonly canFrame: boolean;
  private readonly catalog: ClipCatalog;
  private readonly facade: PageEngineFacade;
  private readonly read: TabReadings;
  private readonly report: ClockReport;
  private readonly subtitles: SubtitleRouter;
  private readonly roster: DecoderRoster;
  private readonly router: HostRouter;
  private readonly overlay: OpeningOverlay;
  private readonly startup: StartupLog;
  private readonly feed = new PlaybackClockFeed();
  private readonly debugRestored = new Map<string, { frame: number; playing: boolean }>();
  private readonly lastShown = new Map<string, number>();
  private readonly behindNotified = new Set<string>();
  private readonly loopStats = { frames: 0, rests: 0 };
  private readonly tools: ToolHosts;
  /** The one read boundary of frame capture, the pixel inspector and the scopes. */
  private readonly pictures = new PictureReads((id) => committedOf(this.players.get(id)));
  private readonly audioTracks: AudioTracks;
  private readonly probes: PageProbes;
  private readonly start: StartTarget;
  private tickPending = false;
  private raf: TimerId | null = null;
  private painted = false;
  private tickTime = 0;
  private pendingAutoPlay = false;
  /** When the clock showed its first picture; the Autoplay wait counts from it. */
  private clockShownAt: number | null = null;
  private autoplayTimer: unknown = null;
  private readonly budgets: TileBudgets;
  private pageHidden = false;

  constructor(
    parts: PageParts,
    private readonly undo: ReleaseStack,
  ) {
    const { env, win, doc, vscode, cfg, EngineApi, widgets, Session, clock, host, platform } = parts;
    // Layer-4 scenarios wait for host log lines such as "webview: first frame shown".
    const scope = (this.scope = new PageScope(
      clock,
      env.log || ((...a: unknown[]) => host.post({ type: 'log', msg: a.map(String).join(' ') })),
    ));
    this.players = scope.players;
    this.cfg = cfg;
    const grid = widgets.global('CompareGrid');
    const mem = isRec(cfg.engine) && isRec(cfg.engine['mem']) ? cfg.engine['mem'] : null;
    this.budgets = new TileBudgets(isRec(cfg.engine) ? cfg.engine['frameCacheMB'] : undefined, (n) =>
      grid && typeof grid.tileMemory === 'function' ? Number(grid.tileMemory(mem, n).frames) : 0,
    );
    this.doc = doc;
    this.win = win;
    this.clock = clock;
    this.host = host;
    this.platform = platform;
    this.api = parts.playbackApi;
    this.sessionApi = Session;
    this.canFrame = parts.canFrame;
    const factory =
      env.createPlayer !== undefined ? null : DecoderFactory.create(widgets, doc, vscode, cfg, env.engineHostFactory);
    const createPlayer = env.createPlayer !== undefined ? env.createPlayer : factory && factory.createPlayer;
    const { compositor = null, sync = null } = env;

    undo.onStop(() => {
      scope.disposed = true;
      if (this.raf !== null) clock.cancelFrame(this.raf);
      this.raf = null;
      this.tickPending = false;
    });
    undo.add(() => factory?.dispose());
    undo.add(() => {
      for (const x of [sync, compositor]) if (x && typeof x.dispose === 'function') x.dispose();
    });
    undo.add(() => this.roster.disposeAll());

    const exact = new ExactFrames({
      widgets,
      cfg,
      post: (m) => host.post(m),
      toast: (text, ms) => this.toast(text, ms),
      log: (s) => scope.log(s),
      player: (id) => this.players.get(id),
      disposed: () => scope.disposed,
    });
    this.catalog = new ClipCatalog(
      cfg,
      (clips) =>
        EngineApi.create({
          clips,
          getPlayer: (id) => this.players.get(id) || null,
          compositor,
          pictureApi: widgets.get('VpePicture'),
          factsApi: widgets.get('VpeWebviewUi'),
          doc,
          streamInfo: (id) => this.catalog.streams.get(id) || null,
          grabExact: (id, p) => exact.grab(id, p),
          hostCommands: platform.capabilities.hostCommands,
        }),
      (line) => scope.log(line),
    );
    const subtitles = (this.subtitles = new SubtitleRouter(scope));
    this.facade = new PageEngineFacade(scope, {
      widgets,
      catalog: this.catalog,
      exact,
      tools: () => this.tools,
      selectSubtitleStream: (clipId, trackId) => subtitles.selectStream(clipId, trackId),
    });
    this.engine = this.facade.engine;
    const read = (this.read = new TabReadings(scope, {
      api: this.api,
      catalog: this.catalog,
      engine: this.engine,
      engineApi: EngineApi,
      session: () => this.playerSession,
      playback: () => this.playback,
    }));
    this.report = new ClockReport(scope, { read, catalog: this.catalog, engine: this.engine, feed: this.feed, host });

    this.overlay = new OpeningOverlay({
      doc,
      part: () => scope.view?.parts?.overlay || null,
      started: () => scope.opened && !scope.disposed,
      disposed: () => scope.disposed,
      many: () => read.manyTiles(),
      nameOf: (id) => read.nameOf(id),
    });
    this.startup = new StartupLog({
      log: (line) => scope.log(line),
      decoderCount: () => this.players.size,
      letterOf: (id) => {
        const i = scope.view ? scope.tab().tiles.indexOf(id) : -1;
        const letter = S.TILE_KEYS[i];
        return i >= 0 && letter ? letter : null;
      },
      tiles: () => (scope.disposed || !scope.view ? null : scope.tab().tiles),
      presented: (id) => this.api.presented(this.players.get(id)),
      secondsOf: (id, frame) => read.shownSeconds(id, frame),
    });
    this.roster = new DecoderRoster(scope, {
      host,
      api: this.api,
      catalog: this.catalog,
      read,
      overlay: this.overlay,
      startup: this.startup,
      exact,
      budgets: this.budgets,
      subtitles,
      createPlayer,
      playback: () => this.playback,
      probes: () => this.probes,
      scheduleTick: () => this.scheduleTick(),
      toast: (text, ms) => this.toast(text, ms),
      syncBudgets: () => this.syncBudgets(),
      onTracks: (id, pl) => this.onPlayerTracks(id, pl),
      forget: (id) => {
        this.lastShown.delete(id);
        if (cfg.debug) this.debugRestored.delete(id);
      },
    });
    undo.add(() => {
      clock.clearTimer(this.autoplayTimer);
      this.autoplayTimer = null;
    });

    this.playback = this.api.createPlayer({
      clock,
      targetOf: (t, id, frame) => read.targetOf(t, id, frame),
      sharedFrameOf: (t, id, frame) => read.sharedFrameOf(t, id, frame),
      rateNow: () => read.rateNow(),
      effectiveLoop: (t) => read.effectiveLoop(t),
      loopRangeOf: (t) => read.loopRangeOf(t),
      abRangeOf: (t) => read.abRangeOf(t),
      scheduleTick: () => this.scheduleTick(),
      log: (line) => scope.log(line),
      offsetOf: (t, id) => read.offsetOf(t, id),
      soundIdNow: () => this.audioTracks.soundIdNow(),
      onRestored: (id, t) => {
        if (cfg.debug) this.debugRestored.set(id, { frame: t.frame, playing: t.playing });
        this.painted = true;
      },
      afterTileTick: (id, p, shown) => this.afterTileTick(id, p, shown),
    });
    this.playback.on('intent', ({ frame }) => {
      const ui = scope.view$();
      const playing = scope.tab().playing;
      ui.onDecoderFrame(frame);
      // Paused, the frame landed on is the place to resume at (a step's is known only now).
      this.report.reportPos(!playing);
      this.report.feedClock();
    });
    this.playback.on('ended', ({ info }) => this.onEnded(info));
    this.playback.on('error', ({ id, error }) => scope.log(`decoder ${id} tick: ${String(error)}`));
    this.playback.on('state', (state) => {
      if (scope.disposed) return;
      scope.view?.setLoading(state.loading, this.tickTime, state.previewed);
      const behind = state.behind || [];
      if (!behind.length) this.behindNotified.clear();
      else {
        const fresh = behind.some((id) => !this.behindNotified.has(id));
        for (const id of behind) this.behindNotified.add(id);
        if (fresh && platform.capabilities.nativeFfmpeg) scope.view?.slowPlayback({ variant: 'setupFfmpeg' });
      }
    });

    const specs = this.catalog.specs;
    const first = specs.values().next().value as ClipSpec;
    const cfgTiles: unknown[] = Array.isArray(cfg.tiles) ? cfg.tiles : [];
    const tileIds = cfgTiles.length
      ? cfgTiles.filter((id): id is string => typeof id === 'string' && specs.has(id))
      : [first.id];
    const ws0 = S.createWorkspaceState({
      tiles: tileIds.length ? tileIds : [first.id],
      capture: tileIds.length >= 2,
      frame: 0,
    });
    const meta0 = this.catalog.adapter.getClip(tileIds[0] || first.id);
    const initial: WorkspaceState = meta0 ? S.syncClockMeta(ws0, { fps: meta0.fps, frames: meta0.frames }) : ws0;

    const getUi = () => scope.view;
    const getAdapter = () => this.catalog.adapter;
    const isDisposed = () => scope.disposed;
    const W = widgets.byName;
    const toast = (text: unknown, ms?: unknown) => this.toast(text, ms);
    const log = (...a: unknown[]) => scope.log(...a);
    const scheduleTick = () => this.scheduleTick();
    const clockIdOf = (t: TabState) => read.clockIdOf(t);
    const G = globalThis;
    this.tools = widgets.require('VpePlayerToolHosts').create({
      G,
      S,
      W,
      cfg,
      doc,
      win,
      players: this.players,
      clockIdOf,
      toast,
      log,
      getUi,
      getAdapter,
      isDisposed,
      scheduleTick,
      grabExact: (id: string, p: PageDecoder, opts?: { notify?: boolean }) => exact.grab(id, p, opts),
      pictureKeyOf: (p: PageDecoder) => exact.keyOf(p),
      exactUsable: (p: PageDecoder | null | undefined) => exact.usable(p),
      pictures: this.pictures,
    });
    const { scopesHost, pixelHost, xrayHost } = this.tools;
    for (const toolHost of [scopesHost, pixelHost, xrayHost]) undo.add(() => toolHost.dispose());
    this.audioTracks = widgets.require('VpePlayerSubs').create({
      S,
      win,
      players: this.players,
      syncApi: this.api.sync,
      toast,
      log,
      getUi,
      getAdapter,
    });

    this.playerSession = new Session.PageSession({
      host: new Session.VsCodeHostAdapter({
        port: host,
        ready: 'page',
        capabilities: {
          ...platform.capabilities,
          maxVideos: platform.capabilities.maxVideos > 1 ? Session.MAX_VIDEOS_LIMIT : 1,
        },
      }),
      audio: Session.pageAudioOf(this.engine),
      scheduler: Session.pageSchedulerOf(win || G),
      capabilities: new PageEngineCapabilities({
        engine: this.engine,
        players: this.players,
        post: (m) => host.post(m),
        selectSubtitle: (clipId, track) => subtitles.selectStream(clipId, track),
      }),
    });
    undo.add(() => this.playerSession.dispose());
    const savedPage = platform.state.load();
    this.start = new Session.StartTarget({
      link: platform.launch.link,
      hostSaved: cfg.savedPos,
      session: this.playerSession,
      clock: () => this.report.startClock(),
      pageSaved:
        typeof savedPage.clipId === 'string' && typeof savedPage.time === 'number'
          ? { clipId: savedPage.clipId, seconds: savedPage.time }
          : null,
    });
    this.pendingAutoPlay = this.api.transport.initialAutoplay(
      this.start.linked,
      !!cfg.fromAutoNext,
      !!cfg.prefs?.autoplay,
    );
    this.probes = !cfg.debug
      ? INERT_PROBES
      : widgets.require('VpePlayerProbe').create({
          S,
          W,
          win,
          doc,
          cfg,
          host,
          engine: this.engine,
          players: this.players,
          specs,
          streams: this.catalog.streams,
          timeline: this.api.timeline,
          fallbackFps: this.api.FALLBACK_FPS,
          playerSession: this.playerSession,
          clockIdOf,
          sharedFrameOf: (t: TabState, id: string, frame: number) => read.sharedFrameOf(t, id, frame),
          targetOf: (t: TabState, id: string, frame?: number) => read.targetOf(t, id, frame),
          playbackState: this.playback.state,
          loadOrder: (tiles: readonly string[]) => this.catalog.loadOrder(tiles),
          sharedContexts: () => (factory ? factory.sharedContexts() : 0),
          prefsNow: () => read.prefsNow(),
          loopPref: (pr: ViewPrefs | null) => read.loopPref(pr),
          log,
          scheduleTick,
          loopStats: this.loopStats,
          tickPending: () => this.tickPending,
          debugRestored: this.debugRestored,
          getUi,
          getAdapter,
          isDisposed,
          ...this.tools,
        });
    undo.add(() => this.probes.dispose());
    this.router = new HostRouter(scope, {
      cfg,
      sessionApi: Session,
      platform,
      session: this.playerSession,
      catalog: this.catalog,
      exact,
      roster: this.roster,
      overlay: this.overlay,
      start: this.start,
      audioTracks: this.audioTracks,
      playback: this.playback,
      makesDecoders: typeof createPlayer === 'function',
      scheduleTick,
    });

    // Before the view mounts: the decoders hide before the view pauses, as when the root read setVisible first.
    undo.add(
      platform.subscribe((e) => {
        if (e.type === 'visibility') this.setHidden(!e.visible);
      }),
    );
    const handle = this.mountView(parts, initial);
    this.view = handle;
    this.ui = handle.api;
    scope.view = handle.api;
    this.start.begin();
    this.onIntent(scope.tab(), 0, 'prefs');
    this.onChange(this.ui.getState());
  }

  /** Connects the host, listens to the platform and says ready: the page is live from here. */
  begin(): void {
    const { host, platform, win } = this;
    this.probes.start();
    host.connect((m) => this.onHostMessage(m));
    this.undo.add(platform.subscribe((e) => this.onPageEvent(e)));
    const onResize = () => {
      if (!this.scope.disposed) {
        this.subtitles.render();
        this.tools.pixelHost.refresh();
      }
    };
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('resize', onResize);
      this.undo.add(() => win.removeEventListener('resize', onResize));
    }
    platform.ready();
  }

  readonly pump = (): void => this.playback.pump();

  // Bound, as the old page object's closures were: probes and the debug console call them detached.
  readonly isDisposed = (): boolean => this.scope.disposed;

  readonly session = (): SessionSnapshot | null => {
    const now = this.router.snapshot;
    return now ? { ...now, ids: now.ids.slice() } : null;
  };

  readonly dispose = (): void => {
    if (this.scope.disposed) return;
    // Before the stop (reportPos no-ops after): while playing it was sent at most every 2 s.
    bestEffort(() => this.report.reportPos(true));
    const errors = this.undo.release();
    if (errors.length) throw errors[0];
  };

  readonly onHostMessage = (msg: unknown): void => this.router.route(msg);

  /** The Svelte player (ui/) over the page session, with the page's standalone view (SveltePageView) under it. */
  private mountView(parts: PageParts, initial: WorkspaceState): PageViewApiHandle {
    const { doc, win, cfg, scope } = this;
    const svelte = SvelteShell.open(doc, parts.widgets.get('VpeSvelteUi'));
    const lifetime = new MountLifetime(win || globalThis);
    // The scope goes after the view's own dispose: view, scope, then the session and the platform.
    this.undo.add(() => lifetime.dispose());
    const surfaces = new ClipSurfaces(
      {
        canvasOf: (id) => {
          const p = this.players.get(id);
          return p?.cv || p?.canvas || null;
        },
        tiles: () => (scope.view ? scope.tab().tiles : []),
        feed: this.feed,
        preview: this.facade.previewPainter(),
      },
      lifetime.signal,
    );
    const session = this.playerSession;
    const { scopesHost, pixelHost, xrayHost } = this.tools;
    const webviewUi = parts.widgets.require('VpeWebviewUi') as unknown as SveltePageViewDeps['ui'];
    const view = new SveltePageView({
      doc,
      win,
      cfg,
      session,
      sessionApi: this.sessionApi,
      platform: this.platform,
      host: this.host,
      engine: this.engine,
      transport: this.api.transport,
      ui: webviewUi,
      ab: parts.widgets.require('VpeAbLoop').create(),
      visibility: parts.widgets.get('VpePlayerUiInput') ?? null,
      initial,
      audio: this.audioTracks,
      inspectWidgets: { scopes: scopesHost, inspector: pixelHost, xray: xrayHost },
      ownsKey: svelte.ownsKey,
      showMediaInfo: svelte.showMediaInfo,
      signal: lifetime.signal,
      onChange: (ws) => this.onChange(ws),
      onIntent: (t, commit, kind) => this.onIntent(t, commit, kind),
      step: (k) => this.playback.step(k),
      landFrame: (id, k, signal) => this.api.landFrame(this.playback, id, k, signal),
      shownFrame: (id) => this.read.shownFrame(id),
      presented: (id) => this.roster.isReady(this.players.get(id)),
      pictures: this.pictures,
    });
    const handle: PageViewApiHandle = { api: view, dispose: () => view.dispose() };
    this.undo.add(() => handle.dispose());
    const sources = view.svelteSources({ audio: this.audioTracks });
    const inspection = sources.inspection
      ? new InspectionSurface({
          controls: sources.inspection,
          tools: this.tools as unknown as InspectionToolHosts,
          pictures: this.pictures,
          engine: {
            hasPicture: (id) => !!this.catalog.adapter.hasPicture?.(id),
            pixelAt: (id, x, y) => this.catalog.adapter.pixelAt?.(id, x, y) ?? null,
          },
          inspect: parts.widgets.get('VpeInspect') ?? null,
          doc,
          canvasOf: (id) => surfaces.canvasOf(id),
          clockId: () => session.layout.peek().clockId,
          win: win || globalThis,
        })
      : null;
    const shell = svelte.mount({ session, platform: this.platform, surfaces, scope: lifetime }, sources, inspection);
    this.undo.add(() => shell.dispose());
    return handle;
  }

  private toast(text: unknown, ms?: unknown): void {
    if (!this.scope.disposed && this.scope.view && text) {
      this.playerSession.execute({
        type: 'showToast',
        text: String(text),
        ...(Number(ms) > 0 ? { ms: Number(ms) } : {}),
      });
    }
  }

  private afterTileTick(id: string, p: PageDecoder, shown: boolean): void {
    const { scope } = this;
    const isClock = id === this.read.clockIdOf(scope.tab());
    if (!this.startup.complete) this.startup.notePresented(id);
    if (shown) {
      this.overlay.markReady();
      scope.view?.clipPresented(id);
    }
    if (isClock && shown && !this.start.landed) this.landOn(() => this.start.land());
    if (isClock && shown && this.clockShownAt === null) this.clockShownAt = this.clock.now();
    const wait =
      this.pendingAutoPlay && this.clockShownAt !== null
        ? this.start.autoplayWait(this.clock.now() - this.clockShownAt)
        : 0;
    if (this.api.transport.autoplayReady(this.pendingAutoPlay && wait === 0, shown, isClock)) {
      this.pendingAutoPlay = false;
      const ui = scope.view$();
      const ws = ui.getState();
      if (!S.getTab(ws).playing) ui.setState(S.togglePlay(ws));
    } else if (wait > 0 && Number.isFinite(wait) && this.autoplayTimer === null) {
      // A paused page stops ticking: this tick asks again when the wait ends.
      this.autoplayTimer = this.clock.setTimer(() => {
        this.autoplayTimer = null;
        this.scheduleTick();
      }, wait);
    }
    const count = this.api.decoderPort.factsOf(p).shownCount;
    if (count > 0 && count !== this.lastShown.get(id)) {
      this.lastShown.set(id, count);
      this.painted = true;
    }
  }

  private onEnded(info: EndInfo | undefined): void {
    const ui = this.scope.view$();
    const onEnd = this.read.prefsNow()?.onEnd || 'off';
    if (info?.natural) {
      this.scope.log(`end of file: ${onEnd}`);
      this.report.reportPos(true, true);
    }
    const stopped = this.api.transport.reportedReason(info) !== 'natural';
    ui.onDecoderEnded(stopped ? { natural: false, stopped: true } : { natural: !!info?.natural });
    this.report.feedClock();
  }

  readonly tick = (now: number): { busy: boolean } => {
    const { scope } = this;
    const ui = scope.view;
    if (scope.disposed || !ui) return { busy: false };
    this.painted = false;
    this.tickTime = now;
    const result = this.playback.tick(now);
    if (this.painted && !scope.disposed) {
      ui.render();
      if (!scope.tab().playing) this.tools.pixelHost.refresh();
    }
    this.subtitles.render();
    this.tools.xrayHost.tick();
    this.tools.scopesHost.tick(now);
    this.tools.exactHost.tick(now);
    this.probes.check();
    this.report.feedClock();
    return result;
  };

  private readonly frame = (now: number): void => {
    const { scope } = this;
    this.raf = null;
    if (scope.disposed || !scope.view) {
      this.tickPending = false;
      return;
    }
    // A wake from inside the tick asks for nothing more: the check below decides.
    let working: boolean;
    try {
      working = this.tick(Number.isFinite(now) ? now : this.clock.now()).busy;
    } finally {
      this.tickPending = false;
    }
    this.loopStats.frames++;
    if (scope.disposed || !scope.view) return;
    // Open scopes keep the loop going: their GPU read finishes on a later frame.
    if (working || this.tools.scopesHost.active() || this.tools.exactHost.waiting()) this.scheduleTick();
    else this.loopStats.rests++;
  };

  private scheduleTick(): void {
    if (this.tickPending || this.scope.disposed || !this.canFrame) return;
    this.tickPending = true;
    this.raf = this.clock.requestFrame(this.frame);
  }

  private onIntent(t: TabIntent, commit: number, kind: CommitKind): void {
    const { scope } = this;
    if (!scope.view || scope.disposed) return;
    this.roster.sync(scope.view.getState());
    this.playback.setIntent(t, commit, kind);
    if (kind !== 'presentation' && kind !== 'prefs' && !(kind === 'play' && t.playing)) this.report.reportPos();
    if (t.playing) this.probes.wake();
    this.report.feedClock();
  }

  private onChange(ws: WorkspaceState): void {
    if (this.scope.disposed) return;
    const t = S.getTab(ws);
    this.doc.body.classList.toggle('compare', t.tiles.length >= 2);
    this.syncBudgets();
    if (this.cfg.debug) this.probes.syncLumaCapture();
    this.subtitles.render();
    this.tools.pixelHost.refresh();
    if (this.cfg.debug && this.scope.view) {
      this.probes.installCompareDebug();
      if (t.playing) this.probes.wake();
    }
    this.report.feedClock();
  }

  /**
   * A landing the session already stood on moves no decoder: a decoder that shows a picture must show that frame
   * (one still opening lands on its start anyway).
   */
  private landOn(landFn: () => StartLanding | null): void {
    const { scope } = this;
    if (scope.disposed || !scope.view) return;
    const before = scope.tab().frame;
    const landing = landFn();
    if (!landing || landing.kind === 'start' || landing.frame !== before) return;
    const t = scope.tab();
    const cid = this.read.clockIdOf(t);
    const p = cid ? this.players.get(cid) : undefined;
    if (!p || !this.api.presented(p)) return;
    if (this.api.decoderPort.factsOf(p).frame !== landing.frame)
      this.playback.reconcile(t, { force: true, frame: landing.frame });
  }

  private onPlayerTracks(id: string, pl: PageDecoder): void {
    if (this.scope.disposed) return;
    this.subtitles.onTracks(id, pl);
    this.audioTracks.onPlayerTracks(id, pl);
  }

  private setHidden(hidden: boolean): void {
    if (this.scope.disposed) return;
    this.pageHidden = hidden;
    // Shown again: the shares before the decoders read on; hidden: after they stopped.
    if (!hidden) this.syncBudgets();
    this.playback.setHidden(hidden);
    for (const p of this.players.values())
      if (p && typeof p.setHidden === 'function' && typeof p.setWant !== 'function') p.setHidden(hidden);
    if (hidden) this.syncBudgets();
  }

  /** Each decoder's share of the page's frame memory, by role: on tile, Spotlight, clock, visibility or setting changes. */
  private syncBudgets(): void {
    const { scope } = this;
    if (scope.disposed || !scope.view) return;
    const t = scope.tab();
    const clock = this.read.clockIdOf(t);
    const shown = new Set(t.tiles);
    const spot = this.read.spotlightIdOf(t);
    const tiles: BudgetTile[] = [...this.players.keys()].map((id) => ({
      id,
      role: this.pageHidden
        ? 'hidden'
        : !shown.has(id)
          ? 'offscreen'
          : id === clock
            ? 'clock'
            : id === spot
              ? 'spotlight'
              : 'secondary',
    }));
    this.budgets.apply(tiles, t.tiles.length, (id) => this.players.get(id) as BudgetTarget | undefined);
  }

  private onPageEvent(e: PageEvent): void {
    if (e.type === 'pageHide') this.dispose();
    else if (e.type === 'goto') this.landOn(() => this.start.follow(e.link));
    else if (e.type === 'frameCache') {
      if (this.budgets.setSetting(e.mb)) this.syncBudgets();
    }
    // A hidden webview may be discarded without a pagehide: report the position when it hides.
    else if (e.type === 'hidden' && !this.scope.disposed) this.report.reportPos(true);
  }
}
