import { batch, computed, effect, signal, untracked, type ReadonlySignal } from '@preact/signals-core';
import { AbRangeManager } from './AbRangeManager';
import { CompareCoordinator, tileLetter } from './CompareCoordinator';
import { deepFreeze } from './freeze';
import type {
  AbEnd, ChromeAvailability, ChromeView, ClipId, ClipInfo, ClipInput, HostCommand, HostEvent, IMediaEngine, IPlatformHost,
  IScheduler, ISessionController, LayoutView, PanelId, PlatformCapabilities, PlaybackEvent, PlaybackPlan,
  SessionCommand, SessionDeps, Size, TileOffset, TransportView,
} from './contracts';
import { PanelAndChromeManager } from './PanelAndChromeManager';
import { PictureTransformController } from './PictureTransformController';
import { PreferencesStore } from './PreferencesStore';
import { TransportCoordinator } from './TransportCoordinator';

const PICTURE_NAMES = { fit: 'Fit', fill: 'Fill', stretch: 'Stretch', actual: '100%' } as const;

/** The page's toast clock (media/player-ui-input.js fmtClock): m:ss.mmm, h:mm:ss.mmm from an hour. */
const formatTime = (t: number): string => {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  const frac = String(ms % 1000).padStart(3, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}.${frac}` : `${m}:${s}.${frac}`;
};

const IN_STEP: TileOffset = Object.freeze({ unit: 'frames', value: 0 });

const unreachable = (x: never): never => { throw new Error(`Unhandled ${JSON.stringify(x)}`); };

/** What a clock change does to the position: carry the moment over, or start the new clip at 0. */
type ClockChange = 'retime' | 'reset';

/**
 * The headless session (ADR 0005): one facade over transport, Compare, A-B, picture, chrome and prefs. Views read
 * its signals and send typed commands; the engine and the host are reached only through their ports.
 */
export class SessionController implements ISessionController {
  readonly capabilities: Readonly<PlatformCapabilities>;
  readonly transport: ReadonlySignal<TransportView>;
  readonly layout: ReadonlySignal<LayoutView>;
  readonly chrome: ReadonlySignal<ChromeView>;

  private readonly engine: IMediaEngine;
  private readonly host: IPlatformHost;
  private readonly prefs: PreferencesStore;
  private readonly compare: CompareCoordinator;
  private readonly clock: TransportCoordinator;
  private readonly ab = new AbRangeManager();
  private readonly picture: PictureTransformController;
  private readonly ui: PanelAndChromeManager;
  private readonly available: ChromeAvailability;
  private readonly cleanups: (() => void)[] = [];
  private readonly blockedAudio = signal<ReadonlySet<ClipId>>(new Set());
  private readonly engineClips = new Set<ClipId>();
  /** Bumped by every discontinuous seek (PlaybackPlan.seekId). */
  private readonly seekId = signal(0);
  private disposed = false;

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
      focusMode: caps.focusMode,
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

    this.transport = computed(() => {
      const c = this.compare.clock.value;
      const p = this.prefs.prefs.value;
      const fps = c && c.fps > 0 ? c.fps : 24;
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
        ab: { ...this.ab.view.value, endTarget: this.ab.endTarget(c ? Math.max(0, c.frames - 1) : 0) },
      });
    });
    this.layout = computed(() => {
      const s = this.compare.view.value;
      const n = s.tiles.length;
      return deepFreeze({
        mode: n === 0 ? 'empty' : n === 1 ? 'single' : 'compare',
        tiles: s.tiles.map((c, index) => ({
          clipId: c.id, index, letter: tileLetter(index), name: c.name,
          offset: s.offsets[c.id] ?? IN_STEP,
          isClock: c.id === s.clockId, isSound: c.id === s.soundId, isSpotlight: c.id === s.spotlightId,
          statsOpen: s.statsOpen.includes(c.id), removeConfirm: c.id === s.removeConfirmId,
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
        canAdd: n >= 1 && n < s.maxVideos,
        picture: this.picture.view.value,
      });
    });
    this.chrome = computed(() => {
      const p = this.prefs.prefs.value;
      return deepFreeze({
        panel: this.ui.panel.value,
        overlay: this.ui.overlay.value,
        notices: this.ui.notices.ordered(),
        toast: this.ui.toasts.toast.value,
        rail: {
          available: caps.folderRail, open: caps.folderRail && this.ui.railOpen.value,
          width: p.railWidth, columns: p.railColumns, layout: p.railLayout,
        },
        capture: this.ui.capture.value,
        focusMode: this.ui.focusMode.value,
        transcode: p.transcode,
        available: this.available,
      });
    });
    // Only what the engine plays from: a split drag, a rail resize or a panel never reaches it.
    const playbackKey = computed(() => {
      const s = this.compare.view.value;
      const p = this.prefs.prefs.value;
      void this.ab.view.value;
      return JSON.stringify([
        this.clock.playing.value, p.rate, p.onEnd === 'loop' && !this.ab.loops(), s.clockId, this.seekId.value,
        s.tiles.map((c) => [c.id, s.offsets[c.id] ?? IN_STEP]),
      ]);
    });

    const audioKey = computed(() => {
      const p = this.prefs.prefs.value;
      return `${this.compare.view.value.soundId ?? ''}|${p.volume}|${p.muted ? 1 : 0}`;
    });

    this.cleanups.push(
      effect(() => this.syncEngineClips(this.compare.view.value.tiles)),
      effect(() => {
        void playbackKey.value;
        untracked(() => this.engine.setPlayback(this.plan()));
      }),
      effect(() => {
        void audioKey.value;
        untracked(() => {
          const p = this.prefs.prefs.peek();
          this.engine.setAudioRouting({ source: this.compare.view.peek().soundId, volume: p.volume, muted: p.muted });
        });
      }),
    );
    let lastTiles = '';
    this.cleanups.push(effect(() => {
      const s = this.compare.view.value;
      const key = JSON.stringify([s.tiles.map((c) => c.id), s.clockId]);
      if (key === lastTiles || (!lastTiles && s.tiles.length === 0)) return;
      lastTiles = key;
      this.send({ type: 'tiles', tiles: s.tiles.map((c) => c.id), current: s.clockId });
    }));
    this.cleanups.push(deps.host.subscribe((e) => this.handleHostEvent(e)));
    this.send({ type: 'ready' });
  }

  execute(command: SessionCommand): void {
    if (this.disposed) return;
    batch(() => this.run(command));
  }

  handleHostEvent(event: HostEvent): void {
    if (this.disposed) return;
    batch(() => this.onHost(event));
  }

  handlePlaybackEvent(event: PlaybackEvent): void {
    if (this.disposed) return;
    batch(() => this.onPlayback(event));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const fn of this.cleanups.splice(0)) fn();
    // The session owns what it opened: nothing plays or stays open after it.
    this.engine.setPlayback({ ...this.plan(), playing: false });
    for (const id of [...this.engineClips]) this.engine.closeClip(id);
    this.engineClips.clear();
    this.clock.dispose();
    this.ui.dispose();
  }

  // ---- commands ------------------------------------------------------------------------------------------------

  private run(cmd: SessionCommand): void {
    switch (cmd.type) {
      case 'play': this.clock.play(); return;
      case 'pause': this.clock.pause(); return;
      case 'togglePlay': this.clock.togglePlay(); return;
      case 'seekFrame': this.afterSeek(this.clock.seekFrame(cmd.frame)); return;
      case 'seekTime': this.afterSeek(this.clock.seekTime(cmd.seconds)); return;
      case 'step': this.afterSeek(this.clock.step(cmd.frames)); return;
      case 'skip': this.afterSeek(this.clock.skip(cmd.seconds)); return;
      case 'setRate': this.clock.setRate(cmd.rate); return;
      case 'stepRatePreset': this.clock.stepRatePreset(cmd.direction); this.toast(`${this.prefs.prefs.peek().rate}×`); return;
      case 'setVolume': this.clock.setVolume(cmd.volume); return;
      case 'setMuted': this.clock.setMuted(cmd.muted); return;
      case 'unlockAudio': this.engine.unlockAudio(); return;
      case 'toggleMute':
        if (!this.prefs.prefs.peek().muted && this.transport.peek().audioBlocked) this.engine.unlockAudio();
        else this.clock.toggleMute();
        return;
      case 'setOnEnd':
        // Play next in folder needs a folder.
        if (cmd.mode !== 'next' || this.available.nextInFolder) this.clock.setOnEnd(cmd.mode);
        return;
      case 'toggleLoop': this.clock.toggleLoop(); this.toast(this.prefs.prefs.peek().onEnd === 'loop' ? 'Loop on' : 'Loop off'); return;
      case 'toggleAbMark': this.markAb(cmd.end, false); return;
      case 'setAbMark': this.markAb(cmd.end, true, cmd.frame); return;
      case 'clearAb': if (this.ab.isSet()) { this.ab.clear(); this.toast('A–B range cleared'); } return;
      case 'addClip': this.addClip(cmd.clip); return;
      case 'removeClip':
        // The clock tile gone, the next one keeps the moment (clamped to its length), as leaving Compare does.
        this.withClock('retime', () => {
          if (this.compare.remove(cmd.clipId) && this.compare.count() === 1) this.toast('Back to single video');
        });
        return;
      case 'replaceClip':
        this.withClock('reset', () => this.compare.replace(cmd.oldId, cmd.clip));
        if (cmd.clip.id === cmd.oldId) this.clock.retainWaiting(this.compare.ids(), [cmd.oldId]);
        return;
      case 'pickReplacement':
        if (this.compare.has(cmd.clipId)) this.send({ type: 'replaceVideo', oldId: cmd.clipId, exclude: this.compare.ids() });
        return;
      case 'moveTile': if (this.compare.move(cmd.from, cmd.to)) this.tellOrder(); return;
      case 'swapSides': if (this.compare.swapSides()) this.tellOrder(); return;
      case 'setLayout': this.compare.setLayout(cmd.layout); return;
      case 'toggleSplit': this.compare.toggleSplit(); return;
      case 'setDock': this.compare.setDock(cmd.dock); return;
      case 'setHeroRatio': this.compare.setHeroRatio(cmd.ratio); return;
      case 'toggleEnlarge': this.compare.toggleEnlarge(cmd.clipId); return;
      case 'setClock': this.withClock('retime', () => this.compare.setClock(cmd.clipId)); return;
      case 'setSound': this.compare.setSound(cmd.clipId); return;
      case 'setOffset': this.afterOffset(this.compare.setOffset(cmd.clipId, cmd.offset)); return;
      case 'nudgeOffset': this.afterOffset(this.compare.nudgeOffset(cmd.clipId, cmd.direction)); return;
      case 'resetOffset': this.afterOffset(this.compare.resetOffset(cmd.clipId)); return;
      case 'setOffsetUnit': this.compare.setOffsetUnit(cmd.clipId, cmd.unit, this.clock.fps()); return;
      case 'toggleSyncMode': this.compare.toggleSyncMode(); return;
      case 'toggleTileStats': this.compare.toggleTileStats(cmd.clipId); return;
      case 'setRemoveConfirm': this.compare.setRemoveConfirm(cmd.clipId); return;
      case 'setSplit': this.compare.setSplit(cmd.ratio); return;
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
      case 'setViewport': this.picture.setViewport(cmd.size, cmd.dpr, cmd.source); return;
      case 'setPictureView': this.picture.setView(cmd.view); return;
      case 'cyclePicture': {
        const mode = this.picture.cycle();
        this.prefs.update({ picture: mode });
        this.toast(PICTURE_NAMES[mode]);
        return;
      }
      case 'setPicture': this.picture.setMode(cmd.mode); this.prefs.update({ picture: cmd.mode }); return;
      case 'zoomBy': this.picture.zoomBy(cmd.factor, cmd.at); return;
      case 'panBy': this.picture.panBy(cmd.dx, cmd.dy); return;
      case 'resetPicture': this.picture.reset(); return;
      case 'openPanel': if (this.panelAvailable(cmd.panel)) this.ui.openPanel(cmd.panel, cmd.subpage ?? null); return;
      case 'togglePanel': if (this.panelAvailable(cmd.panel)) this.ui.togglePanel(cmd.panel); return;
      case 'closePanel': this.ui.closePanel(); return;
      case 'toggleShortcuts': this.ui.toggleShortcuts(); return;
      case 'closeOverlay': this.ui.closeOverlay(); return;
      case 'escape': this.ui.escape(); return;
      case 'dismissNotice': this.ui.notices.dismiss(cmd.id); return;
      case 'noticeAction':
        if (this.ui.notices.remove(cmd.id)) this.send({ type: 'noticeAction', noticeId: cmd.id, actionId: cmd.actionId });
        return;
      case 'showToast': this.toast(cmd.text, cmd.ms); return;
      case 'dismissToast': this.ui.toasts.dismiss(); return;
      case 'toggleRail': if (this.available.folderRail) this.ui.setRailOpen(!this.ui.railOpen.peek()); return;
      case 'setRailWidth': if (this.available.folderRail) this.prefs.update({ railWidth: cmd.width }); return;
      case 'setRailColumns': if (this.available.folderRail) this.prefs.update({ railColumns: cmd.columns }); return;
      case 'setRailLayout': if (this.available.folderRail) this.prefs.update({ railLayout: cmd.layout }); return;
      case 'nextInFolder':
        if (this.available.nextInFolder) this.send({ type: 'neighbour', direction: cmd.direction, auto: false });
        return;
      case 'toggleCapture': this.toggleCapture(); return;
      case 'toggleFocusMode':
        if (this.available.focusMode) {
          const on = !this.ui.focusMode.peek();
          this.ui.setFocusMode(on);
          this.send({ type: 'focusMode', active: on });
        }
        return;
      case 'setTranscodeMode':
        if (this.available.transcode) {
          this.prefs.update({ transcode: cmd.mode });
          this.send({ type: 'transcodePref', mode: cmd.mode });
        }
        return;
      case 'setupFfmpeg': if (this.available.setupFfmpeg) this.send({ type: 'setupFfmpeg' }); return;
      case 'copyText': if (this.available.copy && cmd.text) this.send({ type: 'copyText', text: cmd.text }); return;
      default: unreachable(cmd);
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
    const frame = at !== undefined && Number.isFinite(at)
      ? Math.max(0, Math.min(this.clock.maxFrame(), Math.round(at))) : this.clock.frame.peek();
    if (reset) this.ab.set(end, frame, this.clock.fps());
    else this.ab.toggle(end, frame, this.clock.fps());
    // A dragged pin shows its own time while it moves: no toast on release.
    if (at !== undefined) return;
    const { a, b } = this.ab.view.peek();
    if (a && b) this.toast(`A–B range ${formatTime(a.time)} – ${formatTime(b.time)} (loop and export)`);
    else if (a) this.toast(`Range start ${formatTime(a.time)} (B sets the end)`);
    else if (b) this.toast(`Range end ${formatTime(b.time)} (A sets the start)`);
    else this.toast('A–B range cleared');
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

  // ---- events --------------------------------------------------------------------------------------------------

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
        const wasClock = this.compare.clock.peek()?.id === e.oldId;
        this.withClock('reset', () => this.compare.replace(e.oldId, e.clip));
        // A reload of the same id is a new decoder: its old wait is over.
        if (e.clip.id === e.oldId) this.clock.retainWaiting(this.compare.ids(), [e.oldId]);
        if (wasClock && e.autoPlay) this.clock.play();
        return;
      }
      case 'removeVideo': this.withClock('retime', () => this.compare.drop(e.clipId)); return;
      case 'capture': this.ui.setCapture(e.on); return;
      case 'toast': this.toast(e.text, e.ms); return;
      case 'notice': this.ui.notices.push(e.notice); return;
      case 'hideNotice': this.ui.notices.remove(e.id); return;
      case 'focusMode': this.ui.setFocusMode(e.active); return;
      case 'goto':
        if (e.clipId !== undefined) this.withClock('retime', () => this.compare.setClock(e.clipId ?? ''));
        this.clock.pause();
        this.afterSeek(this.clock.seekFrame(e.frame));
        return;
      case 'prefs':
        this.prefs.update(e.prefs);
        // Only a picture choice that differs from the live one resets the view (and so the zoom).
        if (e.prefs.picture !== undefined && this.prefs.prefs.peek().picture !== this.picture.mode()) {
          this.picture.setMode(this.prefs.prefs.peek().picture);
        }
        return;
      default: unreachable(e);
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
      case 'ended': {
        if (e.clipId !== clockId) return;
        const d = this.clock.decideEnd(this.ab.endTarget(this.clock.maxFrame()), e.natural, this.available.nextInFolder);
        if (d.action === 'range' || d.action === 'loop') {
          this.afterSeek(this.clock.seekFrame(d.action === 'range' ? d.frame : 0), true);
          this.clock.play();
        } else {
          this.clock.pause();
          if (d.action === 'next') this.send({ type: 'neighbour', direction: 1, auto: true });
        }
        return;
      }
      case 'audioBlocked': this.setAudioBlocked(e.clipId, e.blocked && this.compare.has(e.clipId)); return;
      case 'waiting': this.clock.setWaiting(e.clipIds.filter((id) => this.compare.has(id))); return;
      case 'clipInfo': {
        const prevFps = this.clock.fps();
        if (this.compare.updateInfo(e.clip) && e.clip.id === clockId) {
          // A frame rate learnt late (partial ingress): the position keeps its moment, as on a clock change.
          if (this.clock.fps() !== prevFps) this.clock.retime(prevFps);
          else this.clock.clampToClock();
          this.ab.retime(this.clock.fps(), this.clock.maxFrame());
        }
        return;
      }
      case 'error':
        if (this.compare.has(e.clipId)) {
          this.ui.notices.push({ id: `error:${e.clipId}`, priority: 'error', text: e.message, actions: [], dismissible: true });
        }
        return;
      default: unreachable(e);
    }
  }

  // ---- helpers -------------------------------------------------------------------------------------------------

  /** Runs a Compare change and keeps the position right when the clock tile changed under it. */
  private withClock<T>(change: ClockChange, fn: () => T): T {
    const before = this.compare.clock.peek();
    const out = fn();
    const after = this.compare.clock.peek();
    if (before?.id !== after?.id) {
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

  /**
   * A discontinuous seek: a new plan revision (the engine moves there), plus the exact frames while paused. `force`
   * restarts from the frame even when the position did not change (the end of the file back to A).
   */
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
      playing: this.clock.playing.peek(), rate: p.rate, loop: p.onEnd === 'loop' && !this.ab.loops(), clockId: s.clockId,
      seekId: this.seekId.peek(), frame: this.clock.frame.peek(), tiles: s.tiles.map((c) => ({ clipId: c.id, offset: s.offsets[c.id] ?? IN_STEP })),
    };
  }

  private syncEngineClips(tiles: readonly ClipInfo[]): void {
    const want = new Set(tiles.map((c) => c.id));
    untracked(() => this.clock.retainWaiting([...want]));
    for (const id of [...this.engineClips]) {
      if (!want.has(id)) { this.engineClips.delete(id); this.setAudioBlocked(id, false); this.engine.closeClip(id); }
    }
    for (const c of tiles) {
      if (!this.engineClips.has(c.id)) { this.engineClips.add(c.id); this.engine.openClip(c); }
    }
  }

  private toast(text: string, ms?: number): void {
    // As long as asked, up to 10 s (media/player-host-adapter.js MAX_TOAST_MS).
    this.ui.toasts.show(text, ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.min(10000, Math.round(ms)) : undefined);
  }

  private send(command: HostCommand): void {
    if (!this.disposed) this.host.send(command);
  }
}
