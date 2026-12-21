import { effect, signal, type ReadonlySignal } from '@preact/signals-core';
import type { CommitKind, FrameLanding, TabIntent } from '../playback/index';
import { offsetFrames } from '../playback/timeline';
import type {
  FolderCarry,
  IPagePlatform,
  PageEvent,
  SavedPage,
  SharedPlaybackPrefs,
  StoredValue,
  TileMessage,
} from '../session/contracts';
import type { FolderRail } from '../session/FolderRail';
import type { AudioTrackSource, MediaFacts } from '../session/HostPorts';
import type { PlayerViewPorts } from '../session/PlayerViewPorts';
import { AB_CLEARED_TOAST, type IPageNotices, type SlowNoticeRequest } from '../session/NoticeCenter';
import type { PageSession } from '../session/PageSession';
import { fpsOr } from '../playback/frameRate';
import type { SubtitleSession } from '../session/subtitles/SubtitleSession';
import type { SubtitleSettings } from '../session/subtitles/SubtitleSettings';
import { formatClock, formatTimecode } from '../session/timeText';
import type { DesktopInputAdapter, DesktopShortcut } from '../ui/DesktopInputAdapter';
import type { CaptureEngine, FrameCapture, Picture } from '../ui/FrameCapture';
import type { PictureBoundary } from '../ui/PictureProvenance';
import type { InspectionEngine, InspectionTools, InspectionWidgets } from '../ui/InspectionTools';
import type { basicFacts, clampRate, muteFeedback, NavSize, speedText, zoomFeedback } from '../ui/playerText';
import type { createSubtitleOverlay } from '../ui/SubtitleOverlay';
import type { SubtitleView } from '../ui/SubtitleView';
import type {
  AbLoop,
  EndInfo,
  OverlayPart,
  PageViewApi,
  PageConfig,
  PageEngine,
  PagePort,
  Playback,
  ProbeContextMenu,
  ProbeControls,
  Session,
  ViewParts,
  VisibilityApi,
  WorkspaceState,
} from './types';
import type { PageToHost } from '../wire/pageToHost';
import { SessionProbeControls, StageProbeContextMenu } from './ProbeAdapters';
import type { SeekJumps, StepSizeValue, SvelteLifecycleError, SvelteSources } from './SvelteShell';
import { WorkspaceBridge } from './WorkspaceBridge';
import { WorkspaceModel } from './WorkspaceModel';
import { TILE_KEYS } from '../wire/tileKeys';

/** media/dist/webview-ui.js (media/ui/index.ts), as the standalone view uses it. */
export interface WebviewUiApi {
  readonly InspectionTools: typeof InspectionTools;
  readonly FrameCapture: typeof FrameCapture;
  readonly SubtitleView: typeof SubtitleView;
  readonly DesktopInputAdapter: typeof DesktopInputAdapter;
  readonly createSubtitleOverlay: typeof createSubtitleOverlay;
  readonly basicFacts: typeof basicFacts;
  readonly clampRate: typeof clampRate;
  readonly speedText: typeof speedText;
  readonly muteFeedback: typeof muteFeedback;
  readonly zoomFeedback: typeof zoomFeedback;
  readonly SPEED_STEP: number;
}
type Jumps = { arrow: NavSize; shift: NavSize; ctrl: NavSize; wheel: NavSize; wheelShift: NavSize };

export interface SveltePageViewDeps {
  readonly doc: Document;
  readonly win: Window | null;
  readonly cfg: PageConfig;
  readonly session: PageSession;
  readonly sessionApi: Session;
  readonly platform: IPagePlatform;
  readonly host: PagePort;
  readonly engine: PageEngine;
  readonly transport: Playback['transport'];
  readonly ui: WebviewUiApi;
  readonly ab: AbLoop;
  readonly visibility: VisibilityApi | null;
  readonly initial: WorkspaceState;
  readonly audio: AudioTrackSource | null;
  readonly inspectWidgets: InspectionWidgets;
  /** Keys a Svelte overlay owns: the hotkeys leave them alone. */
  readonly ownsKey: (event: KeyboardEvent) => boolean;
  readonly showMediaInfo: () => boolean;
  readonly signal: AbortSignal;
  onChange(ws: WorkspaceState): void;
  onIntent(tab: TabIntent, commit: number, kind: CommitKind): void;
  step(k: number): void;
  /** Puts a tile on its own frame through the playback core: that request's landing and picture, or its interruption. */
  landFrame(clipId: string, frame: number, signal: AbortSignal): Promise<FrameLanding>;
  /** The frame each tile shows (realised playback), else its target. */
  shownFrame(clipId: string): number;
  /** True once the clip's decoder showed a picture. */
  presented(clipId: string): boolean;
  /** The read boundary every frame grab is stamped through. */
  readonly pictures: PictureBoundary;
}

/** The saved step size when it is one of the five choices; anything else follows the `stepButtons` setting. */
const stepSizeOf = (v: unknown): StepSizeValue | null =>
  v === 'frame' || v === 'frames5' || v === 1 || v === 5 || v === 10 ? v : null;

/** A setting's scalar as it may be saved; anything else is no choice. */
const storedScalar = (v: unknown): StoredValue =>
  v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : null;

const DEFAULT_JUMPS: Jumps = { arrow: 5, shift: 1, ctrl: 'frame', wheel: 'frame', wheelShift: 1 };
const INSPECT_KEYS = new Set(['w', 'W', 'x', 'X', 'I', '{', '}', 'PageUp', 'PageDown']);
const ZOOM_STEP = 1.25;
/** media/player-engine-adapter.js snapshot(): PNG bytes in `{ data }`, the bytes themselves, or a promise of either. */
type Still = Picture | { readonly data: Picture } | null;
const pictureOf = (s: Still): Picture | null => (s && 'data' in s ? s.data : s);

const copyInfoText = (d: MediaFacts): string => [d.title, d.sub, ...d.rows.map(([k, v]) => `${k}: ${v}`)].join('\n');

/** The host's own error actions, which it sends as a bare id (src/unified-sources.js). */
const HOST_ACTION_LABELS: Readonly<Record<string, string>> = Object.freeze({ setupFfmpeg: 'Set up ffmpeg' });

/** The open error as the Svelte player's lifecycle card (its `error` option): a broken clip says so instead of staying on "Loading". */
class ErrorOverlay implements OverlayPart {
  readonly error = signal<SvelteLifecycleError | null>(null);

  showError(e: { message: string; hint: string; action?: { id: string; label: string | null } | null }): void {
    const action = e.action;
    const label = action
      ? action.label || (Object.hasOwn(HOST_ACTION_LABELS, action.id) ? HOST_ACTION_LABELS[action.id] : '')
      : '';
    this.error.value = {
      message: e.message,
      ...(e.hint ? { detail: e.hint } : {}),
      ...(action && label ? { action: { id: action.id, label } } : {}),
    };
  }

  hide(): void {
    if (this.error.value) this.error.value = null;
  }
}

/**
 * The Svelte player's page side. It keeps the workspace in step with the session (WorkspaceBridge), owns the hotkeys, the page notices, the folder
 * rail, subtitles, inspection and frame capture, and lends the Svelte player its ports (svelteSources).
 */
export class SveltePageView implements PageViewApi {
  readonly parts: ViewParts;
  private readonly bridge: WorkspaceBridge;
  private readonly notices: IPageNotices;
  private readonly rail: FolderRail | null;
  private readonly subs: SubtitleSession;
  private readonly subsSettings: SubtitleSettings;
  private readonly subsView: SubtitleView;
  private readonly insp: InspectionTools;
  private readonly frames: FrameCapture;
  private readonly transcode: InstanceType<Session['LiveTranscode']>;
  private readonly prefs: {
    autoplay: boolean;
    timeMode: number;
    stepSize: SharedPlaybackPrefs['stepSize'];
    subSize: number;
    subBg: string;
    transcodeMode: string;
    transcodeMaxBitrate: number;
    transcodeRes: number;
  };
  private readonly jumps: Jumps = { ...DEFAULT_JUMPS };
  private readonly vis: ReturnType<VisibilityApi['createVisibilityController']> | null;
  private readonly cleanups: (() => void)[] = [];
  private readonly errorOverlay: ErrorOverlay;
  private readonly autoplay: ReturnType<typeof signal<boolean>>;
  private readonly timeMode: ReturnType<typeof signal<0 | 1 | 2>>;
  private readonly stepSize: ReturnType<typeof signal<StepSizeValue | null>>;
  private readonly stepMode: ReturnType<typeof signal<'frame' | 'jump'>>;
  private readonly ctrlJump: ReturnType<typeof signal<NavSize>>;
  private goto: { open(): void; close(): void; isOpen(): boolean; dispose(): void } | null = null;
  private hoveredTile: string | null = null;
  private ports: PlayerViewPorts | null = null;
  private infoSel = 0;
  private lastSeedId: string | null = null;
  private noticeKey = '';
  private disposed = false;

  constructor(private readonly d: SveltePageViewDeps) {
    const { doc, platform, session, sessionApi: Sess, ui: UI, cfg } = d;
    this.probeControls = new SessionProbeControls(session);
    this.probeMenu = new StageProbeContextMenu(doc, d.win);
    const saved = platform.state.load();
    const shared = Sess.sharedPrefsOf(saved);
    const init = (cfg.prefs || {}) as { [k: string]: unknown };
    const num = (v: unknown, dflt: number): number => (Number.isFinite(Number(v)) ? Number(v) : dflt);
    this.prefs = {
      autoplay: init['autoplay'] !== false,
      timeMode: shared.timeMode ?? num(init['timeMode'], 0),
      stepSize: shared.stepSize !== undefined ? shared.stepSize : storedScalar(init['stepSize']),
      subSize: num(init['subSize'] ?? shared.subSize, 100),
      subBg: String(init['subBg'] ?? shared.subBg ?? 'outline'),
      transcodeMode: String(init['transcodeMode'] ?? 'auto'),
      transcodeMaxBitrate: num(init['transcodeMaxBitrate'], 0),
      transcodeRes: num(init['transcodeRes'], 0),
    };
    this.autoplay = signal(this.prefs.autoplay);
    this.timeMode = signal(this.prefs.timeMode === 1 || this.prefs.timeMode === 2 ? this.prefs.timeMode : 0);
    this.stepSize = signal(stepSizeOf(this.prefs.stepSize));
    this.stepMode = signal(init['stepButtons'] === 'jump' ? 'jump' : 'frame');
    this.ctrlJump = signal(this.jumps.ctrl);
    this.errorOverlay = new ErrorOverlay();
    this.applyJumps(init['jump']);
    const onEnd =
      (['off', 'loop', 'next'] as const).find((m) => m === saved['onEnd']) ??
      (typeof init['onEnd'] === 'string' ? init['onEnd'] : 'off');

    this.notices = session.notices.open({ dismissals: saved['dismissals'], onDismiss: () => this.persist() });
    this.cleanups.push(() => this.notices.dispose());

    this.transcode = new Sess.LiveTranscode({
      prefs: this.prefs,
      tiles: () => this.tab().tiles,
      clockId: () => this.tab().clockId || null,
      post: (m) => this.post(m),
      changed: () => this.refreshPorts(),
      toast: (t) => this.toast(t),
      transcodeInfo: (id) => d.engine.transcodeInfo?.(id) ?? null,
      clipHeight: (id) => Number((d.engine.getClip(id) || {}).height) || 0,
    });

    this.bridge = new WorkspaceBridge({
      session,
      sessionApi: Sess,
      transport: d.transport,
      engine: d.engine,
      ab: d.ab,
      initial: d.initial,
      prefs: {
        rate: num(shared.rate ?? init['rate'], 1),
        volume: num(shared.volume ?? init['volume'], 0.85),
        muted: shared.muted ?? init['muted'] === true,
        onEnd,
      },
      onIntent: (t, commit, kind) => d.onIntent(t, commit, kind),
      step: (k) => d.step(k),
      rendered: () => this.rendered(),
      viewport: () => this.tileSize(),
      toast: (t) => this.toast(t),
      endFacts: (clipId) => {
        const c = (d.engine.getClip(clipId) || {}) as { sourceKind?: string; kind?: string };
        return {
          hidden: !(this.vis ? this.vis.isVisible() : !doc.hidden),
          inFolder: !!this.rail && c.sourceKind !== 'url' && c.kind !== 'url',
        };
      },
    });
    this.cleanups.push(() => this.bridge.dispose());

    const folder = platform.folder;
    this.rail = folder
      ? new Sess.FolderRail({
          port: folder.requests,
          toast: (t) => this.toast(t),
          onEnd: () => session.transport.peek().onEnd,
          time: () => this.tab().frame / this.bridge.fps(),
          config: cfg.rail || cfg.railCfg || null,
        })
      : null;
    if (folder && this.rail) {
      const rail = this.rail;
      this.cleanups.push(
        folder.subscribe((e) => {
          if (!this.disposed) rail.receive(e);
        }),
      );
    }

    this.subsSettings = new Sess.SubtitleSettings(
      { sizePct: this.prefs.subSize, background: this.prefs.subBg },
      (look) => {
        this.prefs.subSize = look.sizePct;
        this.prefs.subBg = look.background;
      },
    );
    const savedSubs = saved['subs'] as { clip?: unknown; delayMs?: unknown } | undefined;
    this.subs = new Sess.SubtitleSession({
      settings: this.subsSettings,
      uiLocale: d.win?.navigator?.language || 'en',
      saved:
        savedSubs && savedSubs.clip === undefined ? { clip: saved['clipId'], delayMs: savedSubs.delayMs } : savedSubs,
      decoders: {
        selectEmbedded: (clipId, id) => {
          d.engine.selectSubtitleStream?.(clipId, id);
        },
      },
      feedback: { toast: (t) => this.toast(t), log: () => {} },
    });
    this.cleanups.push(() => this.subs.dispose());
    const subsEl = doc.getElementById('subs');
    const layer = subsEl ? UI.createSubtitleOverlay(subsEl, { rgba: Sess.bitmapRgba, box: Sess.bitmapBox }) : null;
    if (layer) this.cleanups.push(() => layer.dispose());
    this.subsView = new UI.SubtitleView({
      subs: this.subs,
      layer,
      signal: d.signal,
      engine: { subtitleFrame: d.engine.subtitleFrame ?? null, subtitlePicture: d.engine.subtitlePicture ?? null },
      shot: () => {
        const t = this.tab();
        return t.tiles.length === 1 && t.tiles[0] ? { clipId: t.tiles[0], seconds: t.frame / this.bridge.fps() } : null;
      },
      picture: () => null,
      stage: () => (doc.getElementById('vpe-svelte') || doc.documentElement).getBoundingClientRect(),
      covers: () => [],
      onInactive: () => {},
      toggleMenu: () => session.execute({ type: 'togglePanel', panel: 'tracks' }),
    });
    this.subs.setActive(this.tab().tiles.length === 1);
    this.subs.setClip(this.tab().tiles[0] || null);
    let firstState = true;
    this.cleanups.push(
      this.subs.state.subscribe(() => {
        if (firstState) {
          firstState = false;
          return;
        }
        if (this.disposed) return;
        this.refreshPorts();
        this.renderSubs();
        this.persist();
      }),
    );
    this.parts = {
      overlay: this.errorOverlay,
      subs: this.subs,
      subsView: { render: () => this.renderSubs() },
    };

    const e = d.engine;
    const toolEngine: InspectionEngine = {
      statsText: e.statsText,
      packetIndex: e.packetIndex ?? null,
      indexKeys: this.engineMember('indexKeys'),
      chapters: e.chapters ?? null,
      pixelAt: e.pixelAt ?? null,
    };
    this.insp = new UI.InspectionTools({
      engine: toolEngine,
      widgets: d.inspectWidgets,
      statsEl: doc.createElement('pre'),
      statsSink: { set: (text) => this.ports?.inspection.set(text), hide: () => this.ports?.inspection.hide() },
      signal: d.signal,
      activeClip: () => this.tab().tiles[0] ?? null,
      time: () => this.tab().frame / this.bridge.fps(),
      toast: (t) => this.toast(t),
      seek: (sec) => this.seek(Math.round(sec * this.bridge.fps())),
      copyText: (text) => platform.files.copyText(text),
      beforeInspect: (tool) => this.exactTool(tool),
      isSingle: () => this.tab().tiles.length === 1,
      log: (line) => this.post({ type: 'log', msg: line }),
      onChange: () => {
        if (this.ports && !this.disposed) {
          this.ports.tools.refresh();
          this.ports.inspection.refresh();
        }
      },
    });

    const snapshot = typeof d.engine.snapshot === 'function';
    const captureEngine: CaptureEngine = {
      landFrame: (id, k, opts) => this.landFrame(id, k, opts.signal),
      snapshot: snapshot
        ? (id) => Promise.resolve<Still>(d.engine.snapshot(id, d.shownFrame(id))).then(pictureOf)
        : null,
    };
    this.frames = new UI.FrameCapture({
      engine: captureEngine,
      pictures: d.pictures,
      files: platform.files,
      clipboard: platform.clipboard,
      events: platform,
      signal: d.signal,
      timers: (d.win || globalThis) as Window,
      context: (clipId) => {
        const t = this.tab();
        const id = clipId !== undefined && t.tiles.includes(clipId) ? clipId : t.clockId || t.tiles[0];
        if (!id) return null;
        const f = d.shownFrame(id);
        const r = this.bridge.clipFps(id);
        return { clipId: id, frame: f, t: f / r, fps: r, compare: t.tiles.length > 1 };
      },
      tiles: () => this.tab().tiles,
      toast: (t, ms) => this.toast(t, ms),
      pause: () => this.setPlaying(false),
      beforeSnapshot: () => this.exactTool(),
      log: () => {},
      range: (kind) =>
        kind === 'clipRange' ? d.ab.presentationRange() : d.ab.exportRange(this.bridge.fps(), this.tab().maxFrame + 1),
      clipRanges: () => this.bridge.clipRanges(),
      refuse: () => {
        this.notices.showClipRefusal();
      },
    });

    this.vis = d.visibility
      ? d.visibility.createVisibilityController({
          doc,
          playback: d.transport.createVisibilityPlayback(!doc.hidden),
          isPlaying: () => this.tab().playing,
          onAutoPause: () => this.setPlaying(false),
          onAutoResume: () => this.setPlaying(true),
        })
      : null;
    if (this.vis) {
      const vis = this.vis;
      this.cleanups.push(() => vis.dispose());
    }

    this.cleanups.push(platform.subscribe((e) => this.onPageEvent(e)));
    platform.seedPrefs(this.playbackPrefs());
    if (this.rail && platform.launch.folder) this.adoptFolder(platform.launch.folder, false);
    this.bindKeys(d.signal);
    this.bindGestures(d.signal);
    this.mountGoto();
    this.mirrorFullscreen();
    this.watchTileSize(d.signal);
    this.rendered();
  }

  // ---- PageViewApi: what the page root drives ----

  render(): void {
    if (!this.disposed) this.rendered();
  }

  getState(): WorkspaceState {
    return this.bridge.getState();
  }

  setState(next: WorkspaceState, kind?: 'presentation' | 'prefs'): void {
    this.bridge.setState(next, kind);
  }

  getPrefs() {
    const T = this.d.session.transport.peek();
    const { ab } = this.d;
    return {
      ...this.prefs,
      rate: T.rate,
      volume: T.volume,
      muted: T.muted,
      onEnd: T.onEnd,
      loop: T.onEnd === 'loop',
      picMode: this.tab().picMode,
      abSet: ab.isSet(),
      abRange: ab.isSet() ? { a: ab.a, b: ab.b } : null,
    };
  }

  onAudioBlocked(clipId: string, blocked: boolean): void {
    this.bridge.onAudioBlocked(clipId, blocked);
  }

  onTileMessage(message: TileMessage): void {
    if (this.disposed) return;
    this.parts.overlay?.hide();
    this.bridge.onTileMessage(message);
  }

  /** The page's decoders fell behind: the slow-playback notice, once, unless the clip transcodes now. */
  slowPlayback(request: SlowNoticeRequest): void {
    if (this.disposed) return;
    this.syncNoticeContext();
    this.notices.maybeShowSlowPlayback(request);
  }

  syncClockMeta(): void {
    this.bridge.syncClockMeta();
  }

  onDecoderFrame(frame: number): void {
    this.bridge.decoderFrame(frame);
  }

  clipPresented(clipId: string): void {
    if (!this.disposed && this.tab().tiles[0] === clipId) this.seedClip();
  }

  onDecoderEnded(info: EndInfo): void {
    const action = this.bridge.decoderEnded(info);
    const end = this.d.session.transport.peek().end;
    if (action === 'stopped' && end) this.showStopped(end.frame);
    if (action === 'next' && this.rail) this.rail.go(1, true);
  }

  setLoading(ids: string[], now?: number, previewed: string[] = []): void {
    const at = now ?? (this.d.win?.performance ? this.d.win.performance.now() : Date.now());
    this.bridge.setLoading(ids, at, previewed);
  }

  /** The probes' and debug console's actions by name (media/player-probe.js). */
  dispatch(name: string, ...args: unknown[]): unknown {
    const fn = (this.actions as Record<string, ((...a: unknown[]) => unknown) | undefined>)[name];
    if (typeof fn !== 'function') throw new Error(`svelte page: unknown action ${name}`);
    return fn(...args);
  }

  readonly probeControls: ProbeControls;

  readonly probeMenu: ProbeContextMenu;

  /** The Svelte player's controls: built once, on the first ask, and refreshed with each landing. */
  svelteSources(lend: { readonly audio?: AudioTrackSource | null } = {}): SvelteSources {
    if (!this.ports) {
      const { d } = this;
      const files = d.platform.files;
      this.ports = new d.sessionApi.PlayerViewPorts(
        {
          transcode: this.transcode,
          tileKeys: TILE_KEYS.split(''),
          act: this.actions,
          toast: (t) => this.toast(t),
          facts: (id) => this.facts(id),
          copyInfoText,
          post: (m) => this.post(m),
          tiles: () => this.tab().tiles,
          clockId: () => this.tab().clockId || null,
          soundId: () => this.tab().soundId || null,
          infoIndex: () => this.infoSel,
          selectInfo: (i) => {
            this.infoSel = i;
          },
          clipKind: (id) => (d.engine.getClip(id) || {}) as { sourceKind?: string; kind?: string },
          transcoded: (id) =>
            !!(
              typeof d.engine.pictureInfo === 'function' &&
              (d.engine.pictureInfo(id) || { transcoded: false }).transcoded
            ),
          quality: (id) => d.engine.quality(id),
          subtitles: () => this.subs,
          inspection: () => this.insp,
          frameExport: () => this.frames,
          canSnapshot: () => typeof d.engine.snapshot === 'function',
          saveShownFrame: (id) => files.saveShownFrame(id),
          hostCommands: d.platform.capabilities.hostCommands,
        },
        lend.audio ?? d.audio,
      );
    }
    const { arrow, shift, ctrl, wheel, wheelShift } = this.jumps;
    const jump: SeekJumps = { arrow, shift, ctrl, wheel, wheelShift };
    const autoplay = { state: this.autoplay as ReadonlySignal<boolean>, set: (on: boolean) => this.setAutoplay(on) };
    return {
      folder: this.rail,
      notices: this.notices,
      subtitles: this.subsSettings,
      ...this.ports.sources(),
      jump,
      error: this.errorOverlay.error,
      onAction: (id) => this.post({ type: 'action', id }),
      autoplay,
      timeDisplay: {
        state: this.timeMode as ReadonlySignal<0 | 1 | 2>,
        set: (mode: 0 | 1 | 2) => this.setTimeMode(mode),
      },
      stepSize: {
        state: this.stepSize as ReadonlySignal<StepSizeValue | null>,
        mode: this.stepMode as ReadonlySignal<'frame' | 'jump'>,
        ctrlJump: this.ctrlJump as ReadonlySignal<NavSize>,
        set: (size: StepSizeValue) => this.setStepSize(size),
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // The waiting save first: the page's owner disposes its platform after this view.
    const errors: unknown[] = [];
    try {
      this.d.platform.state.saveNow(this.snapshotState());
    } catch (e) {
      errors.push(e);
    }
    try {
      this.ports?.dispose();
    } catch (e) {
      errors.push(e);
    }
    for (const c of this.cleanups.splice(0).reverse()) {
      try {
        c();
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length) throw errors[0];
  }

  // ---- the view's own work ----

  private tab() {
    return this.bridge.tab();
  }

  private setTimeMode(mode: 0 | 1 | 2): void {
    this.prefs.timeMode = mode;
    this.timeMode.value = mode;
    this.d.platform.publishPrefs(this.playbackPrefs());
    this.persist();
  }

  private setStepSize(size: StepSizeValue): void {
    this.prefs.stepSize = size;
    this.stepSize.value = size;
    this.d.platform.publishPrefs(this.playbackPrefs());
    this.persist();
  }

  private setAutoplay(on: boolean): void {
    this.prefs.autoplay = on;
    this.autoplay.value = on;
    this.post({ type: 'pref', key: 'autoplay', value: on });
  }

  private tileEl(id: string | null | undefined): HTMLElement | null {
    if (!id) return null;
    const root = this.d.doc.getElementById('vpe-svelte');
    return root ? root.querySelector<HTMLElement>(`[data-tile="${id.replace(/["\\]/g, '\\$&')}"]`) : null;
  }

  /** The clock tile's box: the picture is laid out in it. */
  private tileSize(): { w: number; h: number } | null {
    // The bridge's first seed asks before the field is assigned.
    const box = (this.bridge as WorkspaceBridge | undefined)
      ? this.tileEl(this.bridge.clockOf())?.getBoundingClientRect()
      : null;
    return box && box.width > 0 && box.height > 0 ? { w: box.width, h: box.height } : null;
  }

  private viewportKey = '';

  /**
   * The session pans and zooms by the clock tile's box (Zoom in ⚙ has no pointer to measure it with), and the same
   * centre is another px offset once it resizes: the tab's pan, and the bitmap subtitles drawn from it, follow.
   */
  private syncViewport(): boolean {
    if (this.disposed) return false;
    const size = this.tileSize();
    const key = size ? `${Math.round(size.w)}x${Math.round(size.h)}` : '';
    if (key === this.viewportKey) return false;
    this.viewportKey = key;
    if (size) this.d.session.execute({ type: 'setViewport', size, dpr: this.d.win?.devicePixelRatio || 1 });
    return this.bridge.syncPan();
  }

  private watchTileSize(abort: AbortSignal): void {
    const { win } = this.d;
    const RO = (win as (Window & { ResizeObserver?: typeof ResizeObserver }) | null)?.ResizeObserver;
    const root = this.d.doc.getElementById('vpe-svelte');
    if (!RO || !root || abort.aborted) return;
    const ro = new RO(() => {
      if (this.syncViewport()) this.rendered();
    });
    ro.observe(root);
    this.cleanups.push(() => ro.disconnect());
  }

  /** The theater state as body.maxi (player.css, the probes): the page's own mark of it. */
  private mirrorFullscreen(): void {
    const { body } = this.d.doc;
    const stop = effect(() => {
      body.classList.toggle('maxi', this.d.session.chrome.value.fullscreen);
    });
    this.cleanups.push(() => {
      stop();
      body.classList.remove('maxi');
    });
  }

  private mountGoto(): void {
    const { doc, win, visibility } = this.d;
    if (!visibility || typeof visibility.createGotoBox !== 'function') return;
    const boxEl = doc.createElement('div');
    boxEl.id = 'goto';
    boxEl.hidden = true;
    boxEl.style.zIndex = '1000';
    const input = doc.createElement('input');
    Object.assign(input, {
      id: 'gotoInput',
      type: 'text',
      autocomplete: 'off',
      spellcheck: false,
      placeholder: 'Frame, 1:23.4 or 50%',
    });
    input.setAttribute('aria-label', 'Go to frame, time or percent');
    boxEl.appendChild(input);
    doc.body.appendChild(boxEl);
    const box = visibility.createGotoBox({
      doc,
      win,
      inputEl: input,
      boxEl,
      getClipMeta: () => {
        const t = this.tab();
        const r = this.bridge.fps();
        return { fps: r, duration: t.maxFrame / r, frames: t.maxFrame + 1, current: t.frame };
      },
      onSeek: (g: { frame: number } | { time: number }) =>
        this.seek('frame' in g ? g.frame : Math.round(g.time * this.bridge.fps()), { pause: true }),
      onToast: (t: string) => this.toast(t),
      formatTime: (sec: number) => formatClock(sec),
    });
    this.goto = box;
    this.cleanups.push(() => {
      box.dispose();
      this.goto = null;
      boxEl.remove();
    });
  }

  /** A frame in the time display the user chose: the clock, a timecode, or the 1-based frame number. */
  private frameText(frame: number, fps: number): string {
    const r = fpsOr(fps);
    const mode = this.prefs.timeMode;
    if (mode === 2) return `frame ${frame + 1}`;
    return mode === 1 ? formatTimecode(frame, r) : formatClock(frame / r, 2);
  }

  private post(m: PageToHost): void {
    if (!this.disposed) this.d.host.post(m);
  }

  private toast(text: string, ms?: number): void {
    if (!this.disposed && text)
      this.d.session.execute({ type: 'showToast', text: String(text), ...(ms ? { ms } : {}) });
  }

  /** A page engine member EngineAdapter does not declare (the page's own additions), called unbound. */
  private engineMember(name: string): ((...a: unknown[]) => unknown) | null {
    const fn: unknown = this.d.engine[name];
    return typeof fn === 'function' ? (...a: unknown[]) => (fn as (...x: unknown[]) => unknown)(...a) : null;
  }

  private facts(id: string): MediaFacts {
    const { engine } = this.d;
    const read = engine['facts'];
    if (typeof read === 'function') return read(id) as unknown as MediaFacts;
    const c = (engine.getClip(id) || { id, name: id }) as { name: string };
    const t = this.tab();
    return this.d.ui.basicFacts(c, t.maxFrame, t.tiles.length, (f) => String(f)) as unknown as MediaFacts;
  }

  private refreshPorts(): void {
    if (!this.disposed) this.ports?.refresh();
  }

  private renderSubs(): void {
    if (!this.disposed) this.subsView.render();
  }

  private playbackPrefs(): SharedPlaybackPrefs {
    const T = this.d.session.transport.peek();
    return {
      volume: T.volume,
      rate: T.rate,
      muted: T.muted,
      timeMode: this.prefs.timeMode as 0 | 1 | 2,
      stepSize: this.prefs.stepSize,
      subSize: this.prefs.subSize,
      subBg: this.prefs.subBg as 'outline' | 'box',
    };
  }

  private snapshotState(): SavedPage {
    const t = this.tab();
    return {
      ...this.d.platform.state.load(),
      ...this.playbackPrefs(),
      clipId: this.bridge.clockOf(t) ?? null,
      time: t.frame / this.bridge.fps(),
      dismissals: this.notices.getDismissals(),
      subs: this.subs.saved(),
      onEnd: this.d.session.transport.peek().onEnd,
    };
  }

  private persist(): void {
    if (!this.disposed) this.d.platform.state.saveSoon(this.snapshotState());
  }

  /** Every landing: the page's per-change work, the ports, prefs and the save. */
  private rendered(): void {
    if (this.disposed) return;
    this.frames.syncClips();
    this.syncNoticeContext();
    const t = this.tab();
    this.rail?.setCompare(t.tiles.length >= 2);
    this.refreshPorts();
    this.d.platform.publishPrefs(this.playbackPrefs());
    this.renderSubs();
    this.seedClip();
    this.syncViewport();
    this.persist();
    this.d.onChange(this.bridge.getState());
  }

  private syncNoticeContext(): void {
    const { engine } = this.d;
    if (typeof engine.pictureInfo !== 'function') return;
    const t = this.tab();
    const notices = this.notices;
    if (notices.kind() === 'reducedRes' || notices.pendingKinds().includes('reducedRes')) {
      const infos = t.tiles.map((id) => engine.pictureInfo?.(id) ?? null);
      if (infos.length && infos.every((i) => i && !i.nativeLossy && !i.transcoded)) notices.hide('reducedRes');
    }
    const id = t.clockId || t.tiles[0];
    const info = id ? engine.pictureInfo(id) : null;
    const c = { transcoded: !!info?.transcoded, streaming: !!info?.streaming };
    const key = `${c.transcoded}|${c.streaming}`;
    if (key === this.noticeKey) return;
    this.noticeKey = key;
    notices.setContext(c);
  }

  private exactTool(tool?: string): void {
    const { engine } = this.d;
    if (typeof engine.pictureInfo !== 'function') return;
    const id = this.tab().tiles[0];
    if (!id) return;
    const own = engine['exactFrames'];
    if (tool && typeof own === 'function' && own(id, tool)) return;
    const info = engine.pictureInfo(id);
    if (info) this.notices.maybeShowReducedRes(info);
  }

  /** A new single clip, once its decoder showed a picture: the inspection reads it afresh and the folder hears its
   * facts (a waiting handoff goes). */
  private seedClip(): void {
    const t = this.tab();
    const id = t.tiles[0];
    if (t.tiles.length !== 1 || !id || id === this.lastSeedId || !this.d.presented(id)) return;
    this.lastSeedId = id;
    this.insp.refresh({ clipChanged: true });
    const folder = this.d.platform.folder;
    if (!folder) return;
    const c = (this.d.engine.getClip(id) || {}) as {
      fps?: number;
      frames?: number;
      width?: number;
      height?: number;
      codec?: string;
    };
    const r = Number(c.fps) || this.bridge.fps();
    folder.clipReady(
      this.rail
        ? {
            duration: (Number(c.frames) || t.maxFrame + 1) / r,
            width: Number(c.width) || 0,
            height: Number(c.height) || 0,
            codec: c.codec || '',
          }
        : undefined,
    );
  }

  private showStopped(f: number): void {
    const sec = f / this.bridge.fps();
    const m = Math.floor(sec / 60);
    const at = `${m}:${String(Math.floor(sec - m * 60)).padStart(2, '0')}`;
    this.notices.show({
      kind: 'error',
      key: 'decodeStopped',
      text: `Playback stopped at ${at}: the video could not be played past this point. The file may be damaged or incomplete.`,
      action: {
        label: 'Retry',
        run: () => this.bridge.run([{ type: 'seekFrame', frame: f }, { type: 'play' }], { as: 'restart' }),
        close: true,
        title: `Try again to play from ${at}`,
      },
    });
  }

  private confirmFullscreen(pending: boolean): void {
    if (!pending) {
      this.notices.hide('fullscreen');
      return;
    }
    const answer = (value: 'remember' | 'once' | 'cancel') => this.post({ type: 'fullscreenAnswer', answer: value });
    this.notices.show({
      kind: 'fullscreen',
      key: 'fullscreen',
      text:
        'Theater hides tabs and the status bar in all VS Code windows. ' +
        "It closes this window's side bars and panel and adds a temporary entry to your settings.json. " +
        'Press F or Esc to exit fullscreen in all windows.',
      action: {
        label: 'Enter fullscreen',
        run: () => answer('remember'),
        close: true,
        title: 'Enter fullscreen and remember this choice',
      },
      settings: { label: 'Once', run: () => answer('once'), close: true, title: 'Enter fullscreen this time' },
      onClose: () => answer('cancel'),
    });
  }

  private applyJumps(jump: unknown): void {
    if (!jump || typeof jump !== 'object') return;
    for (const k of ['arrow', 'shift', 'ctrl', 'wheel', 'wheelShift'] as const) {
      const v = (jump as Record<string, unknown>)[k];
      if (v === 'frame') this.jumps[k] = 'frame';
      else if (Number(v) > 0) this.jumps[k] = Number(v);
    }
    this.ctrlJump.value = this.jumps.ctrl;
  }

  private adoptFolder(carry: FolderCarry | null, fromAutoNext: boolean): void {
    if (carry && carry.onEnd) this.bridge.run([{ type: 'setOnEnd', mode: carry.onEnd }], { kind: 'prefs' });
    if (this.rail && carry && carry.rail) this.rail.adopt(carry.rail);
    if (fromAutoNext) this.bridge.run([{ type: 'seekFrame', frame: 0 }, { type: 'play' }]);
  }

  private onPageEvent(e: PageEvent): void {
    if (this.disposed) return;
    switch (e.type) {
      case 'sharedPrefs': {
        const p = e.prefs;
        if (p.timeMode !== undefined) {
          this.prefs.timeMode = p.timeMode;
          this.timeMode.value = p.timeMode;
        }
        if (p.stepSize !== undefined) {
          this.prefs.stepSize = p.stepSize;
          this.stepSize.value = stepSizeOf(p.stepSize);
        }
        if (p.subSize !== undefined) this.prefs.subSize = p.subSize;
        if (p.subBg !== undefined) this.prefs.subBg = p.subBg;
        const prefs: { volume?: number; rate?: number } = {};
        if (p.volume !== undefined) prefs.volume = p.volume;
        if (p.rate !== undefined) prefs.rate = this.d.ui.clampRate(p.rate);
        this.bridge.inSession(() => this.d.session.handleHostEvent({ type: 'prefs', prefs }), { kind: 'prefs' });
        if (p.subSize !== undefined || p.subBg !== undefined)
          this.subsSettings.applyShared({ sizePct: p.subSize, background: p.subBg });
        return;
      }
      case 'livePrefs': {
        const p = e.prefs;
        if (typeof p.autoplay === 'boolean') {
          this.prefs.autoplay = p.autoplay;
          this.autoplay.value = p.autoplay;
        }
        this.applyJumps(p.jump);
        if (p.stepButtons !== undefined) this.stepMode.value = p.stepButtons;
        if (p.transcode) this.prefs.transcodeMode = p.transcode;
        if (p.transcodeMaxBitrate !== undefined) this.prefs.transcodeMaxBitrate = p.transcodeMaxBitrate;
        if (p.transcodeResolution !== undefined) this.prefs.transcodeRes = p.transcodeResolution;
        this.refreshPorts();
        return;
      }
      case 'folderHandoff':
        this.adoptFolder(e.carry, e.fromAutoNext);
        return;
      case 'pauseForTest':
        if (this.tab().playing) {
          this.setPlaying(false);
          this.toast('Paused while ffmpeg is tested', 3000);
        }
        return;
      case 'visibility':
        this.vis?.setVisible(e.visible, e.active);
        return;
      case 'fullscreenConfirm':
        this.confirmFullscreen(e.pending);
        return;
      case 'noticeDismissed':
        this.notices.markDismissed(e.kind);
        this.notices.hide(e.kind);
        this.persist();
        return;
      case 'openError':
        this.parts.overlay?.showError({ message: e.message, hint: e.hint, action: e.action });
        return;
      case 'subtitleFiles':
        this.subs.addFiles(e);
        return;
      case 'openStatus':
      case 'abQuery':
      case 'exportGrab':
      case 'frameCache':
      case 'goto':
      case 'hidden':
      case 'pageHide':
        return;
    }
  }

  // ---- actions: the hotkeys, the ports and the probes ----

  private seek(frame: number, o: { pause?: boolean } = {}): void {
    this.bridge.run([...(o.pause ? [{ type: 'pause' } as const] : []), { type: 'seekFrame', frame }]);
  }

  private setPlaying(on: boolean): void {
    if (this.tab().playing === on) return;
    this.bridge.run([{ type: on ? 'play' : 'pause' }]);
  }

  private jumpBy(v: NavSize, dir: number): void {
    if (v === 'frame') this.bridge.run([{ type: 'step', frames: dir }]);
    else this.actions.skip(dir * Number(v));
  }

  /** The tab follows the frame the decoder really presented: VFR or gapped video can land on a neighbour. */
  private async landFrame(id: string, k: number, signal: AbortSignal): Promise<FrameLanding> {
    this.setPlaying(false);
    const landing = await this.d.landFrame(id, k, signal);
    const t = this.tab();
    if (landing.kind !== 'landed' || this.disposed || signal.aborted || !t.tiles.includes(id)) return landing;
    const f = landing.frame;
    const off = WorkspaceModel.getOffset(t, id);
    const r = this.bridge.clipFps(id);
    const frame = Math.round(((f - offsetFrames(off, r)) / r) * (t.fps || this.bridge.fps()));
    this.bridge.inSession(() =>
      this.d.session.handlePlaybackEvent({ type: 'frame', clipId: t.clockId || t.tiles[0] || '', frame }),
    );
    return landing;
  }

  private readonly actions = {
    playPause: (): void => {
      this.vis?.forgetResume();
      this.bridge.run([{ type: 'togglePlay' }]);
    },
    skip: (sec: number): void => this.seek(this.tab().frame + Math.round(sec * this.bridge.fps())),
    seek: (f: number): void => this.seek(f),
    jump: (o: { dir: number; shift?: boolean }): void =>
      this.jumpBy(o.shift ? this.jumps.shift : this.jumps.arrow, o.dir),
    prevFrame: (): void => this.bridge.run([{ type: 'step', frames: -1 }]),
    nextFrame: (): void => this.bridge.run([{ type: 'step', frames: 1 }]),
    home: (): void => this.seek(0),
    end: (): void => this.seek(this.tab().maxFrame, { pause: true }),
    seekTenth: (n: number): void => {
      const t = this.tab();
      if (t.tiles.length < 2) this.seek(Math.round((n / 10) * t.maxFrame));
    },
    rateStep: (dir: number): void => {
      const r = this.d.ui.clampRate(this.d.session.transport.peek().rate + dir * this.d.ui.SPEED_STEP);
      this.bridge.run([{ type: 'setRate', rate: r }]);
      this.toast(this.d.ui.speedText(r));
    },
    volumeStep: (dv: number): void => {
      const v = Math.max(0, Math.min(1, this.d.session.transport.peek().volume + dv));
      this.bridge.run([
        { type: 'setVolume', volume: v },
        ...(v === 0 ? [{ type: 'setMuted', muted: true } as const] : []),
      ]);
      this.toast(`Volume ${Math.round(v * 100)}%`);
    },
    mute: (): void =>
      this.bridge.run([
        { type: 'showToast', text: `${this.d.ui.muteFeedback(this.d.session.transport.peek())} [M]` },
        { type: 'toggleMute' },
      ]),
    loop: (): void => this.bridge.run([{ type: 'toggleLoop' }], { kind: 'prefs' }),
    fullscreen: (): void => this.bridge.run([{ type: 'toggleFullscreen' }]),
    setA: (): void => this.bridge.markAb('a'),
    setB: (): void => this.bridge.markAb('b'),
    clearAB: (): void => {
      if (this.d.ab.isSet()) this.bridge.run([{ type: 'clearAb' }]);
      else this.toast(AB_CLEARED_TOAST);
    },
    copyTime: (): void => {
      this.frames.copyTimestamp();
    },
    copyLink: (): void => {
      this.frames.copyLink();
    },
    copyFrame: (): void => {
      if (typeof this.d.engine.snapshot === 'function' && this.tab().tiles.length === 1) {
        this.frames.copyFrame().catch((e: unknown) => this.post({ type: 'log', msg: `copy frame: ${String(e)}` }));
        return;
      }
      this.d.platform.files.copyShownFrame();
      this.toast(this.tab().tiles.length > 1 ? 'View copied' : 'Frame copied');
    },
    saveFrame: (): void => {
      if (typeof this.d.engine.snapshot === 'function' && this.tab().tiles.length === 1)
        this.frames.saveFrame().catch((e: unknown) => this.post({ type: 'log', msg: `save frame: ${String(e)}` }));
      else this.d.platform.files.saveShownFrame();
    },
    copyTileTime: (id: string): void => {
      const t = this.tab();
      const letter = TILE_KEYS[Math.max(0, t.tiles.indexOf(id))] || '';
      const text = `${letter} ${this.frameText(this.d.shownFrame(id), this.bridge.clipFps(id))}`;
      this.d.platform.files.copyText(text);
      this.toast(`Copied ${text}`);
    },
    cyclePicture: (): void => this.bridge.run([{ type: 'cyclePicture' }]),
    plus: (): void => this.zoomOrNudge(1),
    minus: (): void => this.zoomOrNudge(-1),
    cc: (): boolean => {
      if (this.tab().tiles.length !== 1) return false;
      this.subsView.toggleCaptions();
      return true;
    },
    scopes: (): boolean => {
      this.insp.cycleScopes();
      return true;
    },
    swap: (): boolean => {
      if (this.tab().tiles.length !== 2) return false;
      this.bridge.run([{ type: 'swapSides' }]);
      return true;
    },
    capture: (): void =>
      this.d.platform.capabilities.maxVideos > 1 ? this.bridge.run([{ type: 'toggleCapture' }]) : undefined,
    keys: (): void => this.bridge.run([{ type: 'toggleShortcuts' }]),
    nextVideo: (): void => this.neighbour(1),
    prevVideo: (): void => this.neighbour(-1),
    /** Esc closes the innermost open thing; false when nothing is open, so the key goes to VS Code. */
    escape: (): boolean => {
      const t = this.tab();
      if (this.goto?.isOpen()) {
        this.goto.close();
        return true;
      }
      if (this.d.session.chrome.peek().overlay) {
        this.d.session.execute({ type: 'closeOverlay' });
        return true;
      }
      if (t.removeConfirmId) {
        this.bridge.run([{ type: 'setRemoveConfirm', clipId: null }]);
        return true;
      }
      if (this.notices.closeByUser()) return true;
      if (this.insp.handleEscape()) return true;
      if (t.syncMode && t.tiles.length >= 2) {
        this.bridge.run([{ type: 'toggleSyncMode' }]);
        return true;
      }
      if (t.layout === 'spotlight' && t.spotlightId) {
        this.bridge.run([{ type: 'toggleEnlarge', clipId: t.spotlightId }]);
        return true;
      }
      if (t.capture) {
        this.bridge.run([{ type: 'toggleCapture' }]);
        return true;
      }
      return false;
    },
  };

  private zoomOrNudge(dir: 1 | -1): void {
    const t = this.tab();
    if (t.tiles.length >= 2) {
      const id = this.hoveredTile && t.tiles.includes(this.hoveredTile) ? this.hoveredTile : t.clockId || t.tiles[0];
      if (id) this.bridge.run([{ type: 'nudgeOffset', clipId: id, direction: dir }]);
      return;
    }
    this.bridge.run([{ type: 'zoomBy', factor: dir > 0 ? ZOOM_STEP : 1 / ZOOM_STEP }]);
    this.toast(`${this.d.ui.zoomFeedback(this.d.session.layout.peek().picture)} [+ −]`);
  }

  private neighbour(d: 1 | -1): void {
    if (this.rail) this.rail.go(d);
    else if (this.d.platform.capabilities.folderRail) this.post({ type: 'neighbour', d });
  }

  private bindKeys(signal: AbortSignal): void {
    const { doc, ui } = this.d;
    const input = new ui.DesktopInputAdapter();
    signal.addEventListener('abort', () => input.dispose(), { once: true });
    const table = this.actions as unknown as Record<string, ((arg?: unknown) => unknown) | undefined>;
    input.bindKeyboard(doc, {
      ownsKey: (e) => {
        if (this.d.ownsKey(e)) return true;
        const target = e.target as HTMLElement | null;
        return !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      },
      handleToolKey: (e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) {
          // AltGr types { } on many layouts: the inspection controller accepts it.
          if (!e.getModifierState?.('AltGraph')) return false;
        }
        if (e.shiftKey && (e.key === 'C' || e.key === 'c') && !e.ctrlKey && !e.altKey) {
          this.actions.copyLink();
          return true;
        }
        if (INSPECT_KEYS.has(e.key) && this.insp.handleKey(e)) {
          this.refreshPorts();
          return true;
        }
        return this.subsView.handleKey(e);
      },
      dispatch: (shortcut: DesktopShortcut, event: KeyboardEvent) => {
        if (shortcut.action === 'ctrlJump') {
          this.jumpBy(this.jumps.ctrl, shortcut.arg);
          return true;
        }
        if (shortcut.action === 'gotoBox') {
          if (!this.goto) return false;
          this.goto.open();
          return true;
        }
        if (shortcut.action === 'info') return !event.repeat && !event.defaultPrevented && this.d.showMediaInfo();
        if (shortcut.action === 'fullscreen' && event.repeat) return true;
        const fn = table[shortcut.action];
        return typeof fn === 'function' && fn('arg' in shortcut ? shortcut.arg : undefined) !== false;
      },
      onUnhandledEscape: (e) => {
        if (!this.d.session.chrome.peek().fullscreen) return;
        e.preventDefault();
        if (!e.repeat) this.bridge.run([{ type: 'toggleFullscreen' }]);
      },
    });
  }

  /** A gesture may start sound the webview blocked; a file dropped on the page opens beside the clip. */
  private bindGestures(signal: AbortSignal): void {
    const { doc } = this.d;
    const unlock = (): void => {
      if (!this.disposed) this.d.session.execute({ type: 'unlockAudio' });
    };
    const on = <K extends keyof DocumentEventMap>(
      type: K,
      fn: (e: DocumentEventMap[K]) => void,
      capture = false,
    ): void => {
      doc.addEventListener(type, fn, { capture, signal });
    };
    on(
      'pointerdown',
      (e) => {
        if (e.pointerType === 'mouse') unlock();
      },
      true,
    );
    on(
      'pointerup',
      (e) => {
        if (e.pointerType !== 'mouse') unlock();
      },
      true,
    );
    on('keydown', unlock, true);
    on(
      'pointermove',
      (e) => {
        const id = (e.target as Element | null)?.closest?.('[data-tile]')?.getAttribute('data-tile');
        this.hoveredTile = id || null;
      },
      true,
    );
    doc.documentElement.addEventListener(
      'pointerleave',
      () => {
        this.hoveredTile = null;
      },
      { signal },
    );
    const fileOnly = (): boolean =>
      this.tab().tiles.every((id) => {
        const c = (this.d.engine.getClip(id) || {}) as { sourceKind?: string; kind?: string };
        return (c.sourceKind || c.kind || 'file') === 'file';
      });
    const hasUris = (dt: DataTransfer | null): boolean => {
      if (!fileOnly() || !dt || !dt.types) return false;
      const types = Array.from(dt.types);
      return (
        types.includes('text/uri-list') ||
        types.includes('application/vnd.code.uri-list') ||
        types.includes('resourceurls')
      );
    };
    const allow = (e: DragEvent): void => {
      if (hasUris(e.dataTransfer)) e.preventDefault();
    };
    on('dragenter', allow);
    on('dragover', allow);
    on('drop', (e) => {
      const dt = e.dataTransfer;
      if (!hasUris(dt) || !dt) return;
      const out: string[] = [];
      for (const k of ['application/vnd.code.uri-list', 'text/uri-list']) {
        for (const line of String(dt.getData(k) || '').split(/\r?\n/)) {
          const s = line.trim();
          if (s && !s.startsWith('#') && !out.includes(s)) out.push(s);
        }
      }
      if (!out.length) {
        try {
          const arr: unknown = JSON.parse(dt.getData('resourceurls') || '[]');
          if (Array.isArray(arr)) for (const u of arr) if (typeof u === 'string' && u && !out.includes(u)) out.push(u);
        } catch {
          return;
        }
      }
      if (!out.length) return;
      e.preventDefault();
      this.post({ type: 'compareDrop', uris: out });
    });
  }
}
