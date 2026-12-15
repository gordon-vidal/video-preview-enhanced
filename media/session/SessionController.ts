import { batch, computed, effect, signal, untracked, type ReadonlySignal } from '@preact/signals-core';
import { AbRangeManager } from './AbRangeManager';
import { CompareCoordinator, tileLetter } from './CompareCoordinator';
import { decideEnd } from './EndPolicy';
import { deepFreeze } from './freeze';
import type {
  AbEnd,
  ChromeAvailability,
  ChromeView,
  ClipId,
  ClipInfo,
  ClipInput,
  EndView,
  HostCommand,
  HostEvent,
  IMediaEngine,
  IPlatformHost,
  IScheduler,
  ISessionController,
  LayoutView,
  PanelId,
  PlatformCapabilities,
  PlaybackEvent,
  PlaybackPlan,
  SessionCommand,
  SessionDeps,
  Size,
  TabSnapshot,
  TileOffset,
  TransportView,
} from './contracts';
import { checkedHostEvent } from './HostEventCheck';
import { Lifetime } from './lifetime';
import { AB_CLEARED_TOAST, NoticeCenter } from './NoticeCenter';
import { PanelAndChromeManager } from './PanelAndChromeManager';
import { PictureTransformController } from './PictureTransformController';
import { PreferencesStore } from './PreferencesStore';
import { fpsOr } from '../playback/frameRate';
import { releaseAll } from './release';
import { formatClock } from './timeText';
import { TransportCoordinator } from './TransportCoordinator';

const PICTURE_NAMES = { fit: 'Fit', fill: 'Fill', stretch: 'Stretch', actual: '100%' } as const;

const IN_STEP: TileOffset = Object.freeze({ unit: 'frames', value: 0 });

const unreachable = (x: never): never => {
  throw new Error(`Unhandled ${JSON.stringify(x)}`);
};

type ClockChange = 'retime' | 'reset';

export class SessionController implements ISessionController {
  readonly capabilities: Readonly<PlatformCapabilities>;
  readonly transport: ReadonlySignal<TransportView>;
  readonly layout: ReadonlySignal<LayoutView>;
  readonly chrome: ReadonlySignal<ChromeView>;
  readonly notices: NoticeCenter;

  private readonly engine: IMediaEngine;
  private readonly host: IPlatformHost;
  private readonly prefs: PreferencesStore;
  private readonly compare: CompareCoordinator;
  private readonly clock: TransportCoordinator;
  private readonly ab = new AbRangeManager();
  private readonly picture: PictureTransformController;
  private readonly ui: PanelAndChromeManager;
  private readonly available: ChromeAvailability;
  private readonly lifetime = new Lifetime();
  private readonly blockedAudio = signal<ReadonlySet<ClipId>>(new Set());
  private readonly engineClips = new Set<ClipId>();
  /** Bumped by every discontinuous seek (PlaybackPlan.seekId). */
  private readonly seekId = signal(0);
  private readonly lastEnd = signal<EndView | null>(null);
  private endSeq = 0;

  constructor(deps: SessionDeps) {
    const scheduler: IScheduler = deps.scheduler;
    this.engine = deps.engine;
    this.host = deps.host;
    this.capabilities = Object.freeze({ ...deps.host.capabilities });
    const caps = this.capabilities;
    this.available = Object.freeze({
      folderRail: caps.folderRail,
      nextInFolder: caps.folderRail,
      setupFfmpeg: caps.nativeFfmpeg,
      transcode: caps.liveTranscode && this.engine.transcode !== null,
      fullscreen: caps.fullscreen,
      copy: caps.clipboard,
      subtitles: this.engine.subtitles !== null,
      inspector: this.engine.inspector !== null,
    });
    this.prefs = new PreferencesStore(deps.host.storage);
    this.compare = new CompareCoordinator(caps.maxVideos);
    this.clock = new TransportCoordinator(this.compare.clock, this.prefs, scheduler);
    const source = computed<Size>(() => {
      const c = this.compare.clock.value;
      return c ? { w: c.width, h: c.height } : { w: 0, h: 0 };
    });
    this.picture = new PictureTransformController(this.prefs.prefs.peek().picture, source);
    this.ui = new PanelAndChromeManager(scheduler);
    this.notices = new NoticeCenter({ send: (command) => this.send(command) });
    // Ends newest first: the effects and the host subscription below go before the engine pauses and the parts end.
    const { lifetime } = this;
    lifetime.onEnd(() => this.notices.dispose());
    lifetime.onEnd(() => this.ui.dispose());
    lifetime.onEnd(() => this.clock.dispose());
    lifetime.onEnd(() => this.engineClips.clear());
    lifetime.onEnd(() => releaseAll([...this.engineClips].map((id) => () => this.engine.closeClip(id))));
    lifetime.onEnd(() => this.engine.setPlayback({ ...this.plan(), playing: false }));

    this.transport = computed(() => {
      const c = this.compare.clock.value;
      const p = this.prefs.prefs.value;
      const fps = fpsOr(c?.fps);
      const frame = this.clock.frame.value;
      return deepFreeze({
        clockId: c ? c.id : null,
        playing: this.clock.playing.value,
        frame,
        maxFrame: c ? Math.max(0, c.frames - 1) : 0,
        fps,
        time: frame / fps,
        duration: c ? c.duration : 0,
        rate: p.rate,
        volume: p.volume,
        muted: p.muted,
        audioBlocked: this.audioBlocked(this.compare.view.value.soundId, this.blockedAudio.value),
        onEnd: p.onEnd,
        loading: this.clock.loading.value,
        previewed: this.clock.previewed.value,
        ab: { ...this.ab.view.value, endTarget: this.ab.endTarget(c ? Math.max(0, c.frames - 1) : 0) },
        end: this.lastEnd.value,
      });
    });
    this.layout = computed(() => {
      const s = this.compare.view.value;
      const n = s.tiles.length;
      return deepFreeze({
        mode: n === 0 ? 'empty' : n === 1 ? 'single' : 'compare',
        tiles: s.tiles.map((c, index) => ({
          clipId: c.id,
          index,
          letter: tileLetter(index),
          name: c.name,
          offset: s.offsets[c.id] ?? IN_STEP,
          isClock: c.id === s.clockId,
          isSound: c.id === s.soundId,
          isSpotlight: c.id === s.spotlightId,
          statsOpen: s.statsOpen.includes(c.id),
          removeConfirm: c.id === s.removeConfirmId,
        })),
        layout: s.layout,
        clockId: s.clockId,
        soundId: s.soundId,
        spotlightId: s.spotlightId,
        split: s.split,
        dock: s.dock,
        heroRatio: s.heroRatio,
        syncMode: s.syncMode,
        maxVideos: s.maxVideos,
        canAdd: n >= 1 && n < s.maxVideos && this.capabilities.maxVideos > 1,
        picture: this.picture.view.value,
      });
    });
    this.chrome = computed(() => {
      const p = this.prefs.prefs.value;
      return deepFreeze({
        panel: this.ui.panel.value,
        overlay: this.ui.overlay.value,
        notices: this.notices.listed.value,
        toast: this.ui.toasts.toast.value,
        rail: {
          available: caps.folderRail,
          open: caps.folderRail && this.ui.railOpen.value,
          width: p.railWidth,
          columns: p.railColumns,
          layout: p.railLayout,
        },
        capture: this.ui.capture.value,
        fullscreen: this.ui.fullscreen.value,
        transcode: p.transcode,
        available: this.available,
      });
    });
    // Only what the engine plays from: split drags, rail resizes and panels must not reach it.
    const playbackKey = computed(() => {
      const s = this.compare.view.value;
      const p = this.prefs.prefs.value;
      void this.ab.view.value;
      return JSON.stringify([
        this.clock.playing.value,
        p.rate,
        p.onEnd === 'loop' && !this.ab.loops(),
        s.clockId,
        this.seekId.value,
        s.tiles.map((c) => [c.id, s.offsets[c.id] ?? IN_STEP]),
      ]);
    });

    const audioKey = computed(() => {
      const p = this.prefs.prefs.value;
      return `${this.compare.view.value.soundId ?? ''}|${p.volume}|${p.muted ? 1 : 0}`;
    });

    lifetime.onEnd(effect(() => this.syncEngineClips(this.compare.view.value.tiles)));
    lifetime.onEnd(
      effect(() => {
        void playbackKey.value;
        untracked(() => this.engine.setPlayback(this.plan()));
      }),
    );
    lifetime.onEnd(
      effect(() => {
        void audioKey.value;
        untracked(() => {
          const p = this.prefs.prefs.peek();
          this.engine.setAudioRouting({ source: this.compare.view.peek().soundId, volume: p.volume, muted: p.muted });
        });
      }),
    );
    let lastTiles = '';
    lifetime.onEnd(
      effect(() => {
        const s = this.compare.view.value;
        const key = JSON.stringify([s.tiles.map((c) => c.id), s.clockId]);
        if (key === lastTiles || (!lastTiles && s.tiles.length === 0)) return;
        lastTiles = key;
        this.send({ type: 'tiles', tiles: s.tiles.map((c) => c.id), current: s.clockId });
      }),
    );
    lifetime.onEnd(deps.host.subscribe((e) => this.handleHostEvent(e)));
    this.send({ type: 'ready' });
  }

  execute(command: SessionCommand): void {
    if (this.disposed) return;
    batch(() => this.run(command));
  }

  handleHostEvent(event: HostEvent): void {
    if (this.disposed) return;
    const checked = checkedHostEvent(event);
    if (checked) batch(() => this.onHost(checked));
  }

  handlePlaybackEvent(event: PlaybackEvent): void {
    if (this.disposed) return;
    batch(() => this.onPlayback(event));
  }

  adoptTab(tab: TabSnapshot): void {
    if (this.disposed) return;
    batch(() => this.adopt(tab));
  }

  dispose(): void {
    this.lifetime.end();
  }

  private get disposed(): boolean {
    return this.lifetime.ended;
  }

  private run(cmd: SessionCommand): void {
    switch (cmd.type) {
      case 'play':
        this.clock.play();
        return;
      case 'pause':
        this.clock.pause();
        return;
      case 'togglePlay':
        this.clock.togglePlay();
        return;
      case 'seekFrame':
        this.afterSeek(this.clock.seekFrame(cmd.frame));
        return;
      case 'seekTime':
        this.afterSeek(this.clock.seekTime(cmd.seconds));
        return;
      case 'step':
        this.afterSeek(this.clock.step(cmd.frames));
        return;
      case 'skip':
        this.afterSeek(this.clock.skip(cmd.seconds));
        return;
      case 'setRate':
        this.clock.setRate(cmd.rate);
        return;
      case 'stepRatePreset':
        this.clock.stepRatePreset(cmd.direction);
        this.toast(`${this.prefs.prefs.peek().rate}×`);
        return;
      case 'setVolume':
        this.clock.setVolume(cmd.volume);
        return;
      case 'setMuted':
        this.clock.setMuted(cmd.muted);
        return;
      case 'unlockAudio':
        this.engine.unlockAudio();
        return;
      case 'toggleMute':
        if (!this.prefs.prefs.peek().muted && this.transport.peek().audioBlocked) this.engine.unlockAudio();
        else this.clock.toggleMute();
        return;
      case 'setOnEnd':
        if (cmd.mode !== 'next' || this.available.nextInFolder) this.clock.setOnEnd(cmd.mode);
        return;
      case 'toggleLoop':
        this.clock.toggleLoop();
        this.toast(this.prefs.prefs.peek().onEnd === 'loop' ? 'Loop on' : 'Loop off');
        return;
      case 'toggleAbMark':
        this.markAb(cmd.end, false);
        return;
      case 'setAbMark':
        this.markAb(cmd.end, true, cmd.frame);
        return;
      case 'clearAb':
        if (this.ab.isSet()) {
          this.ab.clear();
          this.toast(AB_CLEARED_TOAST);
        }
        return;
      case 'addClip':
        this.addClip(cmd.clip);
        return;
      case 'removeClip':
        this.withClock('retime', () => {
          if (this.compare.remove(cmd.clipId) && this.compare.count() === 1) this.toast('Back to single video');
        });
        return;
      case 'replaceClip':
        this.withClock('reset', () => this.compare.replace(cmd.oldId, cmd.clip));
        if (cmd.clip.id === cmd.oldId) this.clock.retainWaiting(this.compare.ids(), [cmd.oldId]);
        return;
      case 'pickReplacement':
        if (this.compare.has(cmd.clipId))
          this.send({ type: 'replaceVideo', oldId: cmd.clipId, exclude: this.compare.ids() });
        return;
      case 'moveTile':
        if (this.compare.move(cmd.from, cmd.to)) this.tellOrder();
        return;
      case 'swapSides':
        if (this.compare.swapSides()) this.tellOrder();
        return;
      case 'setLayout':
        this.compare.setLayout(cmd.layout);
        return;
      case 'toggleSplit':
        this.compare.toggleSplit();
        return;
      case 'setDock':
        this.compare.setDock(cmd.dock);
        return;
      case 'setHeroRatio':
        this.compare.setHeroRatio(cmd.ratio);
        return;
      case 'toggleEnlarge':
        this.compare.toggleEnlarge(cmd.clipId);
        return;
      case 'setClock':
        this.withClock('retime', () => this.compare.setClock(cmd.clipId));
        return;
      case 'setSound':
        this.compare.setSound(cmd.clipId);
        return;
      case 'setOffset':
        this.afterOffset(this.compare.setOffset(cmd.clipId, cmd.offset));
        return;
      case 'nudgeOffset':
        this.afterOffset(this.compare.nudgeOffset(cmd.clipId, cmd.direction));
        return;
      case 'resetOffset':
        this.afterOffset(this.compare.resetOffset(cmd.clipId));
        return;
      case 'setOffsetUnit':
        this.compare.setOffsetUnit(cmd.clipId, cmd.unit, this.clock.fps());
        return;
      case 'toggleSyncMode':
        this.compare.toggleSyncMode();
        return;
      case 'toggleTileStats':
        this.compare.toggleTileStats(cmd.clipId);
        return;
      case 'setRemoveConfirm':
        this.compare.setRemoveConfirm(cmd.clipId);
        return;
      case 'setSplit':
        this.compare.setSplit(cmd.ratio);
        return;
      case 'leaveCompare': {
        const t = this.clock.frame.peek() / this.clock.fps();
        const keep = this.withClock('retime', () => this.compare.leave(cmd.keepId));
        if (keep !== null) {
          this.send({ type: 'leaveCompare', keepId: keep, t });
          this.toast('Back to single video');
        }
        return;
      }
      case 'pickVideo':
        if (this.layout.peek().canAdd) this.send({ type: 'pickVideo', exclude: this.compare.ids() });
        else if (this.compare.count() > 0) this.toast(`Maximum ${this.compare.view.peek().maxVideos} videos reached`);
        return;
      case 'setViewport':
        this.picture.setViewport(cmd.size, cmd.dpr, cmd.source);
        return;
      case 'setPictureView':
        this.picture.setView(cmd.view);
        return;
      case 'cyclePicture': {
        const mode = this.picture.cycle();
        this.prefs.update({ picture: mode });
        this.toast(PICTURE_NAMES[mode]);
        return;
      }
      case 'setPicture':
        this.picture.setMode(cmd.mode);
        this.prefs.update({ picture: cmd.mode });
        return;
      case 'zoomBy':
        this.picture.zoomBy(cmd.factor, cmd.at);
        return;
      case 'panBy':
        this.picture.panBy(cmd.dx, cmd.dy);
        return;
      case 'resetPicture':
        this.picture.reset();
        return;
      case 'openPanel':
        if (this.panelAvailable(cmd.panel)) this.ui.openPanel(cmd.panel, cmd.subpage ?? null);
        return;
      case 'togglePanel':
        if (this.panelAvailable(cmd.panel)) this.ui.togglePanel(cmd.panel);
        return;
      case 'closePanel':
        this.ui.closePanel();
        return;
      case 'toggleShortcuts':
        this.ui.toggleShortcuts();
        return;
      case 'closeOverlay':
        this.ui.closeOverlay();
        return;
      case 'escape':
        this.ui.escape();
        return;
      case 'dismissNotice':
        this.notices.dismiss(cmd.id);
        return;
      case 'noticeAction':
        this.notices.act(cmd.id, cmd.actionId, cmd.revision);
        return;
      case 'showToast':
        this.toast(cmd.text, cmd.ms);
        return;
      case 'dismissToast':
        this.ui.toasts.dismiss();
        return;
      case 'toggleRail':
        if (this.available.folderRail) this.ui.setRailOpen(!this.ui.railOpen.peek());
        return;
      case 'setRailWidth':
        if (this.available.folderRail) this.prefs.update({ railWidth: cmd.width });
        return;
      case 'setRailColumns':
        if (this.available.folderRail) this.prefs.update({ railColumns: cmd.columns });
        return;
      case 'setRailLayout':
        if (this.available.folderRail) this.prefs.update({ railLayout: cmd.layout });
        return;
      case 'nextInFolder':
        if (this.available.nextInFolder) this.send({ type: 'neighbour', direction: cmd.direction, auto: false });
        return;
      case 'toggleCapture':
        this.toggleCapture();
        return;
      case 'toggleFullscreen':
        if (this.available.fullscreen) this.send({ type: 'fullscreen' });
        return;
      case 'setTranscodeMode':
        if (this.available.transcode) {
          this.prefs.update({ transcode: cmd.mode });
          this.send({ type: 'transcodePref', mode: cmd.mode });
        }
        return;
      case 'setupFfmpeg':
        if (this.available.setupFfmpeg) this.send({ type: 'setupFfmpeg' });
        return;
      case 'copyText':
        if (this.available.copy && cmd.text) this.send({ type: 'copyText', text: cmd.text });
        return;
      default:
        unreachable(cmd);
    }
  }

  private panelAvailable(panel: PanelId): boolean {
    if (panel === 'tracks') return this.available.subtitles;
    if (panel === 'inspect') return this.available.inspector;
    if (panel === 'sync' || panel === 'compare') return this.compare.count() >= 2;
    return true;
  }

  private markAb(end: AbEnd, reset: boolean, at?: number): void {
    const c = this.compare.clock.peek();
    if (!c) return;
    const frame =
      at !== undefined && Number.isFinite(at)
        ? Math.max(0, Math.min(this.clock.maxFrame(), Math.round(at)))
        : this.clock.frame.peek();
    if (reset) this.ab.set(end, frame, this.clock.fps());
    else this.ab.toggle(end, frame, this.clock.fps());
    if (at !== undefined) return;
    const { a, b } = this.ab.view.peek();
    if (a && b) this.toast(`A–B range ${formatClock(a.time)} – ${formatClock(b.time)} (loop and export)`);
    else if (a) this.toast(`Range start ${formatClock(a.time)} (B sets the end)`);
    else if (b) this.toast(`Range end ${formatClock(b.time)} (A sets the start)`);
    else this.toast(AB_CLEARED_TOAST);
  }

  private tellOrder(): void {
    const s = this.compare.view.peek();
    this.send({ type: 'tileOrder', order: s.tiles.map((c) => c.id), current: s.clockId });
  }

  private addClip(clip: ClipInput): void {
    this.withClock('reset', () => {
      const result = this.compare.add(clip);
      const n = this.compare.count();
      if (result === 'added' && n > 1) this.toast(`Added ${clip.name} (${n} videos)`);
      else if (result === 'duplicate') this.toast(`${clip.name} is already in this view`);
      else if (result === 'full') this.toast(`Maximum ${this.compare.view.peek().maxVideos} videos reached`);
    });
  }

  private toggleCapture(): void {
    const on = !this.ui.capture.peek();
    this.ui.setCapture(on);
    this.send({ type: 'capture', on });
    if (!on) this.toast('Paused — new videos open in their own tab');
    else if (this.compare.count() > 1) this.toast('New videos will open in this compare view');
  }

  private adopt(t: TabSnapshot): void {
    const layout = (): LayoutView => this.layout.peek();
    this.onHost({
      type: 'sessionState',
      clips: t.clips,
      order: t.clips.map((c) => c.id),
      capture: t.capture,
      maxVideos: t.maxVideos,
    });
    for (const { id } of t.clips) {
      const off = t.offsets[id];
      if (off && off.unit !== 'frames') this.run({ type: 'setOffsetUnit', clipId: id, unit: off.unit });
      if (off && off.value) this.run({ type: 'setOffset', clipId: id, offset: off });
      if (t.statsOpen.includes(id)) this.run({ type: 'toggleTileStats', clipId: id });
    }
    if (t.clockId && t.clockId !== layout().clockId) this.run({ type: 'setClock', clipId: t.clockId });
    if (t.soundId && t.soundId !== layout().soundId) this.run({ type: 'setSound', clipId: t.soundId });
    if (t.layout !== layout().layout) this.run({ type: 'setLayout', layout: t.layout });
    if (t.spotlightId && t.spotlightId !== layout().spotlightId)
      this.run({ type: 'toggleEnlarge', clipId: t.spotlightId });
    if (t.dock !== layout().dock) this.run({ type: 'setDock', dock: t.dock });
    if (t.heroRatio !== layout().heroRatio) this.run({ type: 'setHeroRatio', ratio: t.heroRatio });
    if (t.split !== layout().split) this.run({ type: 'setSplit', ratio: t.split });
    if (t.syncMode !== layout().syncMode) this.run({ type: 'toggleSyncMode' });
    if (t.removeConfirmId) this.run({ type: 'setRemoveConfirm', clipId: t.removeConfirmId });
    this.onHost({ type: 'prefs', prefs: t.prefs });
    if (t.clockId) {
      if (t.clock)
        this.onPlayback({ type: 'clipInfo', clip: { id: t.clockId, fps: t.clock.fps, frames: t.clock.frames } });
      this.run({ type: 'seekFrame', frame: t.frame });
      if (t.playing) this.run({ type: 'play' });
    }
    if (t.viewport) this.run({ type: 'setViewport', size: t.viewport.size, dpr: t.viewport.dpr });
    if (t.picture) this.run({ type: 'setPictureView', view: t.picture });
    this.lastEnd.value = null;
    // Taking a tab says nothing: a toast it raised is not news.
    this.ui.toasts.dismiss();
  }

  private onHost(e: HostEvent): void {
    switch (e.type) {
      case 'sessionState':
        this.ab.clear();
        this.compare.load(e.clips, e.order, e.maxVideos);
        this.clock.resetForClock(false);
        this.seekId.value++;
        this.ui.setCapture(e.capture);
        return;
      case 'openVideo':
        if (e.compare || this.ui.capture.peek()) this.addClip(e.clip);
        else this.withClock('reset', () => this.compare.single(e.clip));
        return;
      case 'replaceTile': {
        const before = this.compare.ids().join(',');
        this.withClock(e.reload ? 'retime' : 'reset', () => this.compare.replace(e.oldId, e.clip, e.reload));
        // A reload of the same id is a new decoder: its old wait is over.
        if (e.clip.id === e.oldId) this.clock.retainWaiting(this.compare.ids(), [e.oldId]);
        if (this.compare.ids().join(',') === before) return;
        if (e.autoPlay) {
          this.afterSeek(this.clock.seekFrame(0));
          this.clock.play();
        }
        this.toast(`Replaced with ${e.clip.name}`);
        return;
      }
      case 'removeVideo':
        if (this.compare.count() <= 1) return;
        if (this.withClock('retime', () => this.compare.drop(e.clipId))) {
          this.toast(this.compare.count() === 1 ? 'Back to single video' : 'Removed from Compare');
        }
        return;
      case 'capture':
        this.ui.setCapture(e.on);
        return;
      case 'toast':
        this.toast(e.text, e.ms);
        return;
      case 'notice':
        this.notices.list(e.notice);
        return;
      case 'hideNotice':
        this.notices.unlist(e.id);
        return;
      case 'fullscreen':
        this.ui.setFullscreen(e.active);
        return;
      case 'goto':
        if (e.clipId !== undefined) this.withClock('retime', () => this.compare.setClock(e.clipId ?? ''));
        this.clock.pause();
        this.afterSeek(this.clock.seekFrame(e.frame));
        return;
      case 'prefs':
        this.prefs.update(e.prefs);
        if (e.prefs.picture !== undefined && this.prefs.prefs.peek().picture !== this.picture.mode()) {
          this.picture.setMode(this.prefs.prefs.peek().picture);
        }
        return;
      default:
        unreachable(e);
    }
  }

  private audioBlocked(source: ClipId | null, blocked: ReadonlySet<ClipId>): boolean {
    return source !== null && blocked.has(source);
  }

  private setAudioBlocked(id: ClipId, blocked: boolean): void {
    if (this.blockedAudio.peek().has(id) === blocked) return;
    const next = new Set(this.blockedAudio.peek());
    if (blocked) next.add(id);
    else next.delete(id);
    this.blockedAudio.value = next;
  }

  private onPlayback(e: PlaybackEvent): void {
    const clockId = this.compare.clock.peek()?.id ?? null;
    switch (e.type) {
      case 'frame': {
        if (e.clipId !== clockId) return;
        this.clock.onClockFrame(e.frame);
        const wrap = this.ab.wrapTarget(this.clock.frame.peek(), this.clock.playing.peek());
        if (wrap !== null) this.afterSeek(this.clock.seekFrame(wrap));
        return;
      }
      case 'ended':
        this.onEnded(e);
        return;
      case 'audioBlocked':
        this.setAudioBlocked(e.clipId, e.blocked && this.compare.has(e.clipId));
        return;
      case 'waiting':
        this.clock.setWaiting(
          e.clipIds.filter((id) => this.compare.has(id)),
          e.at,
          e.previewed,
        );
        return;
      case 'clipInfo': {
        const prevFps = this.clock.fps();
        if (this.compare.updateInfo(e.clip) && e.clip.id === clockId) {
          if (this.clock.fps() !== prevFps) this.clock.retime(prevFps);
          else this.clock.clampToClock();
          this.ab.retime(this.clock.fps(), this.clock.maxFrame());
        }
        return;
      }
      case 'error':
        if (this.compare.has(e.clipId)) {
          this.notices.list({
            id: `error:${e.clipId}`,
            priority: 'error',
            text: e.message,
            actions: [],
            dismissible: true,
          });
        }
        return;
      default:
        unreachable(e);
    }
  }

  private onEnded(e: Extract<PlaybackEvent, { type: 'ended' }>): void {
    if (e.clipId !== this.compare.clock.peek()?.id) return;
    const p = this.prefs.prefs.peek();
    const d = decideEnd(
      { reason: e.reason ?? 'natural', natural: e.natural, hidden: e.hidden === true, inFolder: e.inFolder !== false },
      {
        onEnd: p.onEnd,
        rangeTarget: this.ab.endTarget(this.clock.maxFrame()),
        rate: p.rate,
        tiles: this.compare.count(),
        canGoNext: this.available.nextInFolder,
      },
    );
    let frame: number;
    if (d.action === 'range' || d.action === 'loop') {
      frame = d.action === 'range' ? d.frame : 0;
      this.afterSeek(this.clock.seekFrame(frame), true);
      this.clock.play();
    } else {
      this.clock.pause();
      if (d.action === 'stopped') {
        if (e.frame !== undefined) this.clock.onClockFrame(e.frame);
      } else this.clock.onClockFrame(this.clock.maxFrame());
      frame = this.clock.frame.peek();
    }
    this.lastEnd.value = { seq: ++this.endSeq, action: d.action, frame };
  }

  private withClock<T>(change: ClockChange, fn: () => T): T {
    const before = this.compare.clock.peek();
    const out = fn();
    const after = this.compare.clock.peek();
    if (before?.id !== after?.id) {
      this.lastEnd.value = null;
      if (change === 'retime' && before && after) {
        this.clock.retime(before.fps);
        this.ab.retime(this.clock.fps(), this.clock.maxFrame());
        this.seekId.value++;
      } else {
        this.ab.clear();
        this.clock.resetForClock(false);
      }
    }
    return out;
  }

  private afterSeek(frame: number | null, force = false): void {
    if (frame === null && !force) return;
    this.seekId.value++;
    if (!this.clock.playing.peek()) this.showFrames();
  }

  private afterOffset(changed: boolean): void {
    if (changed && !this.clock.playing.peek()) this.showFrames();
  }

  private showFrames(): void {
    const s = this.compare.view.peek();
    const clock = this.compare.clock.peek();
    if (!clock) return;
    const clockFps = this.clock.fps();
    const t = this.clock.frame.peek() / clockFps;
    const base = this.compare.offsetSeconds(clock.id, clockFps);
    for (const c of s.tiles) {
      const fps = c.fps > 0 ? c.fps : clockFps;
      const f = Math.round((t + this.compare.offsetSeconds(c.id, clockFps) - base) * fps);
      this.engine.showFrame(c.id, Math.max(0, Math.min(Math.max(0, c.frames - 1), f))).catch(() => undefined);
    }
  }

  private plan(): PlaybackPlan {
    const s = this.compare.view.peek();
    const p = this.prefs.prefs.peek();
    return {
      playing: this.clock.playing.peek(),
      rate: p.rate,
      loop: p.onEnd === 'loop' && !this.ab.loops(),
      clockId: s.clockId,
      seekId: this.seekId.peek(),
      frame: this.clock.frame.peek(),
      tiles: s.tiles.map((c) => ({ clipId: c.id, offset: s.offsets[c.id] ?? IN_STEP })),
    };
  }

  private syncEngineClips(tiles: readonly ClipInfo[]): void {
    const want = new Set(tiles.map((c) => c.id));
    untracked(() => this.clock.retainWaiting([...want]));
    for (const id of [...this.engineClips]) {
      if (!want.has(id)) {
        this.engineClips.delete(id);
        this.setAudioBlocked(id, false);
        this.engine.closeClip(id);
      }
    }
    for (const c of tiles) {
      if (!this.engineClips.has(c.id)) {
        this.engineClips.add(c.id);
        this.engine.openClip(c);
      }
    }
  }

  private toast(text: string, ms?: number): void {
    // Capped at 10 s like VsCodeWebviewPort capToast.
    this.ui.toasts.show(
      text,
      ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.min(10000, Math.round(ms)) : undefined,
    );
  }

  private send(command: HostCommand): void {
    if (!this.disposed) this.host.send(command);
  }
}
