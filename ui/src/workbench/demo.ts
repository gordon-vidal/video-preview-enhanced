import { batch, signal, type Signal } from '@preact/signals-core';
import { PresentedEmitter } from '../../../media/engine/video-sink';
import { PictureTransformController } from '../../../media/session/PictureTransformController';
import type { ClipSurfacePort, PlaybackClockSnapshot } from '../lib/clock';
import type { FolderRailSource } from '../lib/folder';
import type { PictureTiming, ShownPicture } from '../lib/overlayTrack';
import type {
  ChromeView,
  ClipId,
  FolderRailRow,
  IPagePlatform,
  ISessionController,
  LayoutMode,
  LayoutView,
  PlatformCapabilities,
  SessionCommand,
  SubtitleBackground,
  SubtitleLook,
  TileSizeReport,
  TileView,
  TransportView,
} from '../lib/session';
import { offsetSeconds } from '../lib/stageLayout';
import type { SubtitleControls } from '../lib/subtitles';
import type { TrackControls, TracksState } from '../lib/tracks';
import type { TranscodeControls, TranscodeStatus } from '../lib/transcode';

export type ScenarioId =
  | 'single'
  | 'split'
  | 'grid'
  | 'dense'
  | 'spotlight'
  | 'adding'
  | 'rail'
  | 'settings'
  | 'transcoding'
  | 'stream'
  | 'tracks'
  | 'compare'
  | 'shortcuts'
  | 'messages'
  | 'error'
  | 'vision-qa'
  | 'web-mobile'
  | 'web-compare';

export const FPS = 24;
export const DURATION = 12;
const LAST_FRAME = DURATION * FPS - 1;
const PICTURE = { w: 640, h: 360 };
const MAX_VIDEOS = 16;
const NAMES = ['harbour-dawn.mp4', 'harbour-dawn_x265.mkv', 'harbour-dawn_av1.webm', 'harbour-dawn_vp9.webm'];
const HUES = [205, 25, 140, 285, 50, 330];

export const tileOf = (index: number, name: string): TileView => ({
  clipId: `clip-${index}`,
  index,
  letter: String.fromCharCode(65 + index),
  name,
  offset: { unit: 'frames', value: 0 },
  isClock: index === 0,
  isSound: index === 0,
  isSpotlight: false,
  statsOpen: false,
  removeConfirm: false,
});

const NO_AB: TransportView['ab'] = { a: null, b: null, isRange: false, endTarget: null };

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** A session stand-in that answers the commands the views send, enough to click through every surface. */
export class DemoSession implements ISessionController {
  readonly transportState: Signal<TransportView>;
  readonly layoutState: Signal<LayoutView>;
  readonly chromeState: Signal<ChromeView>;
  readonly capabilities: Readonly<PlatformCapabilities> = {
    folderRail: true,
    nativeFfmpeg: false,
    liveTranscode: true,
    fullscreen: true,
    clipboard: true,
    maxVideos: MAX_VIDEOS,
    hostCommands: true,
    detailRuler: false,
  };
  readonly #log: (line: string) => void;
  readonly #picture = new PictureTransformController('fit', signal(PICTURE));
  readonly #unfollow: () => void;
  #toastId = 0;
  #toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(log: (line: string) => void) {
    this.#log = log;
    this.transportState = signal<TransportView>({
      audioBlocked: false,
      clockId: 'clip-0',
      playing: false,
      frame: 0,
      maxFrame: DURATION * FPS - 1,
      fps: FPS,
      time: 0,
      duration: DURATION,
      rate: 1,
      volume: 0.8,
      muted: false,
      onEnd: 'off',
      loading: [],
      previewed: [],
      ab: NO_AB,
      end: null,
    });
    this.layoutState = signal<LayoutView>(this.#layoutFor(1, 'grid'));
    this.chromeState = signal<ChromeView>({
      panel: null,
      overlay: null,
      notices: [],
      toast: null,
      rail: { available: true, open: false, width: 240, columns: 2, layout: 'list' },
      capture: false,
      fullscreen: false,
      transcode: 'auto',
      available: {
        folderRail: true,
        nextInFolder: true,
        setupFfmpeg: true,
        transcode: true,
        fullscreen: true,
        copy: true,
        subtitles: true,
        inspector: false,
      },
    });
    this.#unfollow = this.#picture.view.subscribe((picture) => this.#patchLayout({ picture }));
  }

  get transport(): Signal<TransportView> {
    return this.transportState;
  }
  get layout(): Signal<LayoutView> {
    return this.layoutState;
  }
  get chrome(): Signal<ChromeView> {
    return this.chromeState;
  }

  #layoutFor(count: number, layout: LayoutMode): LayoutView {
    const tiles = Array.from({ length: count }, (_, i) => tileOf(i, NAMES[i % NAMES.length]!));
    return {
      mode: count > 1 ? 'compare' : 'single',
      tiles,
      layout: count !== 2 && layout === 'split' ? 'grid' : layout,
      clockId: 'clip-0',
      soundId: 'clip-0',
      spotlightId: null,
      split: 0.5,
      dock: 'top',
      heroRatio: 0.7,
      syncMode: false,
      maxVideos: MAX_VIDEOS,
      canAdd: count < MAX_VIDEOS,
      picture: this.#picture.view.peek(),
    };
  }

  scenario(id: ScenarioId): void {
    batch(() => {
      const chrome = this.chromeState.value;
      this.chromeState.value = {
        ...chrome,
        panel: null,
        overlay: null,
        notices: [],
        toast: null,
        capture: false,
        rail: { ...chrome.rail, open: false },
      };
      this.transportState.value = { ...this.transportState.value, loading: [], previewed: [] };
      this.#picture.setMode('fit');
      switch (id) {
        case 'single':
          this.layoutState.value = this.#layoutFor(1, 'grid');
          break;
        case 'split':
          this.layoutState.value = this.#layoutFor(2, 'split');
          break;
        case 'grid':
          this.layoutState.value = this.#layoutFor(3, 'grid');
          break;
        case 'dense':
          this.layoutState.value = {
            ...this.#layoutFor(MAX_VIDEOS, 'grid'),
            syncMode: true,
            canAdd: false,
          };
          this.#patchTiles((tile) =>
            tile.clipId === 'clip-1' ? { ...tile, offset: { unit: 'frames', value: 3 } } : tile,
          );
          break;
        case 'spotlight':
          this.layoutState.value = this.#layoutFor(4, 'grid');
          this.execute({ type: 'toggleEnlarge', clipId: 'clip-0' });
          break;
        case 'adding':
          this.layoutState.value = this.#layoutFor(2, 'grid');
          this.#patchChrome({ capture: true });
          break;
        case 'rail':
          this.#patchChrome({ rail: { ...this.chromeState.value.rail, open: true } });
          break;
        case 'settings':
          this.#patchChrome({ panel: { id: 'settings', subpage: null } });
          break;
        case 'compare':
          this.layoutState.value = this.#layoutFor(2, 'grid');
          this.#patchChrome({ panel: { id: 'compare', subpage: null } });
          break;
        case 'shortcuts':
          this.#patchChrome({ overlay: 'shortcuts' });
          break;
        case 'messages':
          this.#patchChrome({
            notices: [
              {
                id: 'hevc',
                revision: 1,
                priority: 'warning',
                dismissible: true,
                text: 'This video is HEVC: it plays through the built-in decoder, which is slower.',
                actions: [{ id: 'setup', label: 'Set up ffmpeg' }],
              },
            ],
          });
          this.#toast('Loop on');
          break;
        case 'error':
          break;
        case 'vision-qa':
          this.layoutState.value = { ...this.#layoutFor(2, 'grid'), syncMode: true };
          this.#patchTiles((tile) =>
            tile.clipId === 'clip-1' ? { ...tile, offset: { unit: 'frames', value: 6 } } : tile,
          );
          // The discs are mid-picture here, so Split Wipe cuts through both boxes.
          this.#seekFrame(144, false);
          break;
      }
    });
  }

  execute(command: SessionCommand): void {
    this.#log(JSON.stringify(command));
    const t = this.transportState.value;
    const l = this.layoutState.value;
    const c = this.chromeState.value;
    switch (command.type) {
      case 'togglePlay':
        this.#patchTransport({ playing: !t.playing });
        return;
      case 'play':
        this.#patchTransport({ playing: true });
        return;
      case 'pause':
        this.#patchTransport({ playing: false });
        return;
      case 'seekFrame':
        this.seekTo(command.frame / FPS);
        return;
      case 'seekTime':
        this.seekTo(command.seconds);
        return;
      case 'step':
        this.#seekFrame(t.frame + Math.trunc(command.frames), false);
        return;
      case 'skip':
        this.#seekFrame(t.frame + command.seconds * FPS, t.playing);
        return;
      case 'setRate':
        this.#patchTransport({ rate: command.rate });
        return;
      case 'setVolume':
        this.#patchTransport({ volume: command.volume });
        return;
      case 'setMuted':
        this.#patchTransport({ muted: command.muted });
        return;
      case 'toggleMute':
        this.#patchTransport({ muted: !t.muted });
        return;
      case 'setOnEnd':
        this.#patchTransport({ onEnd: command.mode });
        return;
      case 'toggleLoop':
        this.#patchTransport({ onEnd: t.onEnd === 'loop' ? 'off' : 'loop' });
        return;
      case 'setLayout':
        if (l.tiles.length > 1) this.#setLayout(command.layout);
        return;
      case 'toggleSplit':
        this.#setLayout(l.layout === 'split' ? 'grid' : 'split');
        return;
      case 'setSplit':
        this.#patchLayout({ split: clamp(command.ratio, 0, 1) });
        return;
      case 'setDock':
        this.#patchLayout({ dock: command.dock });
        return;
      case 'setHeroRatio':
        this.#patchLayout({ heroRatio: clamp(command.ratio, 0.1, 0.9) });
        return;
      case 'toggleEnlarge':
        this.#toggleEnlarge(command.clipId);
        return;
      case 'toggleSyncMode':
        this.#patchLayout({ syncMode: !l.syncMode });
        return;
      case 'setRemoveConfirm':
        this.#patchTiles((tile) => ({ ...tile, removeConfirm: tile.clipId === command.clipId }));
        return;
      case 'removeClip':
        this.#keep((tile) => tile.clipId !== command.clipId);
        return;
      case 'leaveCompare':
        this.#keep((tile) => tile.clipId === (command.keepId ?? l.clockId));
        return;
      case 'swapSides':
        if (l.tiles.length === 2) this.#patchLayout({ tiles: [l.tiles[1]!, l.tiles[0]!] });
        return;
      case 'nudgeOffset':
        this.#patchTiles((tile) =>
          tile.clipId === command.clipId
            ? { ...tile, offset: { ...tile.offset, value: tile.offset.value + command.direction } }
            : tile,
        );
        return;
      case 'resetOffset':
        this.#patchTiles((tile) =>
          tile.clipId === command.clipId ? { ...tile, offset: { ...tile.offset, value: 0 } } : tile,
        );
        return;
      case 'setClock':
        this.#patchLayout({ clockId: command.clipId });
        this.#patchTiles((x) => ({ ...x, isClock: x.clipId === command.clipId }));
        return;
      case 'setSound':
        this.#patchLayout({ soundId: command.clipId });
        this.#patchTiles((x) => ({ ...x, isSound: x.clipId === command.clipId }));
        return;
      case 'setPicture':
        this.#picture.setMode(command.mode);
        return;
      case 'setViewport':
        this.#picture.setViewport(command.size, command.dpr, command.source);
        return;
      case 'zoomBy':
        this.#picture.zoomBy(command.factor, command.at);
        return;
      case 'panBy':
        this.#picture.panBy(command.dx, command.dy);
        return;
      case 'resetPicture':
        this.#picture.reset();
        return;
      case 'pickVideo':
        this.#addClip();
        return;
      case 'openPanel':
        this.#patchChrome({ panel: { id: command.panel, subpage: command.subpage ?? null } });
        return;
      case 'togglePanel':
        this.#patchChrome({ panel: c.panel?.id === command.panel ? null : { id: command.panel, subpage: null } });
        return;
      case 'closePanel':
        this.#patchChrome({ panel: null });
        return;
      case 'toggleShortcuts':
        this.#patchChrome({ overlay: c.overlay ? null : 'shortcuts' });
        return;
      case 'closeOverlay':
        this.#patchChrome({ overlay: null });
        return;
      case 'dismissNotice':
        this.#patchChrome({ notices: c.notices.filter((n) => n.id !== command.id) });
        return;
      case 'noticeAction':
        this.#patchChrome({ notices: c.notices.filter((n) => n.id !== command.id) });
        return;
      case 'showToast':
        this.#toast(command.text, command.ms);
        return;
      case 'dismissToast':
        this.#patchChrome({ toast: null });
        return;
      case 'toggleRail':
        this.#patchChrome({ rail: { ...c.rail, open: !c.rail.open } });
        return;
      case 'setRailWidth':
        this.#patchChrome({ rail: { ...c.rail, width: command.width } });
        return;
      case 'setRailColumns':
        this.#patchChrome({ rail: { ...c.rail, columns: command.columns } });
        return;
      case 'setRailLayout':
        this.#patchChrome({ rail: { ...c.rail, layout: command.layout } });
        return;
      case 'toggleCapture':
        this.#patchChrome({ capture: !c.capture });
        return;
      case 'toggleFullscreen':
        this.#patchChrome({ fullscreen: !c.fullscreen });
        return;
      case 'setAbMark': {
        const frame = command.frame === undefined ? t.frame : clamp(Math.round(command.frame), 0, t.maxFrame);
        const mark = { frame, time: command.frame === undefined ? t.time : frame / FPS };
        const a = command.end === 'a' ? mark : t.ab.a;
        const b = command.end === 'b' ? mark : t.ab.b;
        const isRange = !!(a && b && b.time > a.time);
        this.#patchTransport({ ab: { a, b, isRange, endTarget: isRange && b ? b.frame : null } });
        return;
      }
      case 'clearAb':
        this.#patchTransport({ ab: NO_AB });
        return;
      case 'setTranscodeMode':
        this.#patchChrome({ transcode: command.mode });
        return;
      case 'escape':
        if (c.overlay) this.#patchChrome({ overlay: null });
        else if (c.panel) this.#patchChrome({ panel: null });
        else if (c.capture) this.#patchChrome({ capture: false });
        return;
      default:
        return;
    }
  }

  /** Advances the clock while playing; the surfaces call it every frame. */
  advance(seconds: number): void {
    const t = this.transportState.value;
    if (!t.playing) return;
    const next = t.time + seconds * t.rate;
    if (next < DURATION) this.seekTo(next);
    else if (t.onEnd === 'loop') this.seekTo(0);
    else this.#patchTransport({ playing: false, time: DURATION, frame: DURATION * FPS - 1 });
  }

  seekTo(seconds: number): void {
    const time = clamp(seconds, 0, DURATION);
    this.#patchTransport({ time, frame: Math.min(DURATION * FPS - 1, Math.floor(time * FPS + 1e-6)) });
  }

  #seekFrame(frame: number, playing: boolean): void {
    const f = clamp(Math.round(frame), 0, DURATION * FPS - 1);
    this.#patchTransport({ playing, frame: f, time: f / FPS });
  }

  /** The time `clipId` shows: the clock's, moved by the clip's offset against the clock clip's. */
  clipTime(clipId: ClipId): number {
    const { tiles, clockId } = this.layoutState.peek();
    const offset = (id: ClipId | null): number =>
      offsetSeconds(
        tiles.find((t) => t.clipId === id),
        FPS,
      );
    return clamp(this.transportState.peek().time + offset(clipId) - offset(clockId), 0, DURATION);
  }

  /** How late the scene starts in `clipId`: two files of one take rarely start on the same picture. */
  sceneDelay(_clipId: ClipId): number {
    return 0;
  }

  handleHostEvent(): void {}
  handlePlaybackEvent(): void {}
  adoptTab(): void {}
  dispose(): void {
    this.#unfollow();
    if (this.#toastTimer !== null) clearTimeout(this.#toastTimer);
  }

  #patchTransport(patch: Partial<TransportView>): void {
    this.transportState.value = { ...this.transportState.value, ...patch };
  }

  #patchLayout(patch: Partial<LayoutView>): void {
    this.layoutState.value = { ...this.layoutState.value, ...patch };
  }

  #patchChrome(patch: Partial<ChromeView>): void {
    this.chromeState.value = { ...this.chromeState.value, ...patch };
  }

  #patchTiles(map: (tile: TileView) => TileView): void {
    this.#patchLayout({ tiles: this.layoutState.value.tiles.map(map) });
  }

  #setLayout(layout: LayoutMode): void {
    const l = this.layoutState.value;
    if (layout === 'split' && l.tiles.length !== 2) return;
    const spotlightId = layout === 'spotlight' ? (l.spotlightId ?? l.clockId) : null;
    this.#patchLayout({
      layout,
      spotlightId,
      tiles: l.tiles.map((t) => ({ ...t, isSpotlight: t.clipId === spotlightId, removeConfirm: false })),
    });
  }

  #toggleEnlarge(clipId: ClipId): void {
    const l = this.layoutState.value;
    const off = l.layout === 'spotlight' && l.spotlightId === clipId;
    this.#patchLayout({
      layout: off ? 'grid' : 'spotlight',
      spotlightId: off ? null : clipId,
      tiles: l.tiles.map((t) => ({ ...t, isSpotlight: !off && t.clipId === clipId })),
    });
  }

  #keep(keeps: (tile: TileView) => boolean): void {
    const l = this.layoutState.value;
    if (l.tiles.length < 2) return;
    const kept = l.tiles.filter(keeps);
    const survivors = kept.length ? kept : l.tiles.slice(0, 1);
    const has = (id: ClipId | null): id is ClipId => id !== null && survivors.some((t) => t.clipId === id);
    const clockId = has(l.clockId) ? l.clockId : survivors[0]!.clipId;
    const soundId = has(l.soundId) ? l.soundId : survivors[0]!.clipId;
    const left = survivors.map((t, index) => ({
      ...t,
      index,
      letter: String.fromCharCode(65 + index),
      removeConfirm: false,
      isClock: t.clipId === clockId,
      isSound: t.clipId === soundId,
    }));
    const spotlightId = has(l.spotlightId) ? l.spotlightId : null;
    const layout =
      left.length !== 2 && l.layout === 'split' ? 'grid' : l.layout === 'spotlight' && !spotlightId ? 'grid' : l.layout;
    this.#patchLayout({
      tiles: left,
      mode: left.length > 1 ? 'compare' : 'single',
      clockId,
      soundId,
      spotlightId,
      layout,
      canAdd: left.length < this.capabilities.maxVideos,
    });
  }

  #addClip(): void {
    const l = this.layoutState.value;
    if (!l.canAdd) return;
    const used = new Set(l.tiles.map((t) => t.clipId));
    let n = 0;
    while (used.has(`clip-${n}`)) n++;
    const tiles = [
      ...l.tiles,
      {
        ...tileOf(n, NAMES[n % NAMES.length]!),
        index: l.tiles.length,
        letter: String.fromCharCode(65 + l.tiles.length),
      },
    ];
    this.#patchLayout({ tiles, mode: 'compare', canAdd: tiles.length < this.capabilities.maxVideos });
  }

  #toast(text: string, ms = 1500): void {
    if (this.#toastTimer !== null) clearTimeout(this.#toastTimer);
    this.#patchChrome({ toast: { id: ++this.#toastId, text, ms } });
    this.#toastTimer = setTimeout(() => {
      this.#toastTimer = null;
      this.#patchChrome({ toast: null });
    }, ms);
  }
}

/** The disc that crosses a `w`×`h` picture, `scene` seconds into the take. */
export function discAt(w: number, h: number, scene: number): { x: number; y: number; r: number } {
  const k = Math.min(w, h) / 360;
  return {
    x: (scene / DURATION) * (w + 120 * k) - 60 * k,
    y: h * 0.45 + Math.sin(scene * 2) * h * 0.15,
    r: 44 * k,
  };
}

/** Animated test-pattern canvases, one per clip, drawn from the session's clock. */
export class DemoSurfaces implements ClipSurfacePort {
  readonly clock: Signal<PlaybackClockSnapshot>;
  readonly #canvases = new Map<ClipId, HTMLCanvasElement>();
  readonly #sinks = new Map<ClipId, PresentedEmitter>();
  readonly #upright = new Set<ClipId>();
  readonly #session: DemoSession;
  #timing: PictureTiming = 'source';
  #raf = 0;
  #last = 0;
  readonly #unsubscribe: () => void;

  constructor(session: DemoSession) {
    this.#session = session;
    this.clock = signal(this.#snapshot());
    this.#unsubscribe = session.transportState.subscribe(() => {
      this.clock.value = this.#snapshot();
    });
    const frame = (now: number): void => {
      this.#session.advance(this.#last ? (now - this.#last) / 1000 : 0);
      this.#last = now;
      this.#paint();
      this.#raf = requestAnimationFrame(frame);
    };
    this.#raf = requestAnimationFrame(frame);
  }

  canvasOf(clipId: ClipId): HTMLCanvasElement | null {
    let canvas = this.#canvases.get(clipId);
    if (!canvas) {
      canvas = document.createElement('canvas');
      this.#canvases.set(clipId, canvas);
      this.#sizeCanvas(clipId, canvas);
    }
    return canvas;
  }

  picture(clipId: ClipId): ShownPicture | null {
    const committed = this.#sinks.get(clipId)?.committed;
    return committed ? { ...committed, timing: this.#timing } : null;
  }

  onPicture(clipId: ClipId, poke: () => void): () => void {
    return this.#sinkOf(clipId).on(poke);
  }

  /** Shows `clipId` as a phone clip: stored lying on its side and turned 90° to stand upright. */
  setUpright(clipId: ClipId, on: boolean): void {
    if (on) this.#upright.add(clipId);
    else this.#upright.delete(clipId);
    const canvas = this.#canvases.get(clipId);
    if (canvas) this.#sizeCanvas(clipId, canvas);
    this.#paint(true);
  }

  /** 'resampled': the pictures' times as a Live transcode would give them. */
  setTiming(timing: PictureTiming): void {
    this.#timing = timing;
    this.#paint(true);
  }

  /** Paints the test pattern as it looks at `seconds` for the seek preview; its label names the frame, the picture does not. */
  drawPreview(target: HTMLCanvasElement, clipId: ClipId, seconds: number, shown: (frame: number) => void): boolean {
    const ctx = target.getContext('2d');
    if (!ctx) return false;
    const time = clamp(seconds, 0, DURATION);
    this.#paintFrame(ctx, target.width, target.height, clipId, time, 0, false);
    shown(Math.min(LAST_FRAME, Math.round(time * FPS)));
    return true;
  }

  dispose(): void {
    cancelAnimationFrame(this.#raf);
    this.#unsubscribe();
    for (const sink of this.#sinks.values()) sink.dispose();
  }

  #snapshot(): PlaybackClockSnapshot {
    const t = this.#session.transportState.value;
    return {
      time: t.time,
      frame: t.frame,
      duration: DURATION,
      frames: DURATION * FPS,
      fps: FPS,
      playing: t.playing,
      bufferedEnd: Math.min(DURATION, t.time + 4),
    };
  }

  #sizeCanvas(clipId: ClipId, canvas: HTMLCanvasElement): void {
    const upright = this.#upright.has(clipId);
    canvas.width = upright ? PICTURE.h : PICTURE.w;
    canvas.height = upright ? PICTURE.w : PICTURE.h;
  }

  #sinkOf(clipId: ClipId): PresentedEmitter {
    const sink = this.#sinks.get(clipId) ?? new PresentedEmitter();
    this.#sinks.set(clipId, sink);
    return sink;
  }

  /** Draws each clip's frame and, as a decoder's sink does, tells of every new picture (`again`: of all of them). */
  #paint(again = false): void {
    let i = 0;
    for (const [clipId, canvas] of this.#canvases) {
      const frame = Math.min(LAST_FRAME, Math.floor(this.#session.clipTime(clipId) * FPS + 1e-6));
      const time = frame / FPS;
      const ctx = canvas.getContext('2d');
      if (ctx) this.#paintFrame(ctx, canvas.width, canvas.height, clipId, time, i);
      i++;
      const sink = this.#sinkOf(clipId);
      if (!again && sink.committed?.frame === frame) continue;
      sink.emit({
        pts: time,
        srcPts: this.#timing === 'source' ? time : null,
        sourceTime: time,
        frame,
        width: PICTURE.w,
        height: PICTURE.h,
        sourceWidth: PICTURE.w,
        sourceHeight: PICTURE.h,
        rotation: this.#upright.has(clipId) ? 90 : 0,
        quality: 'full',
        gen: 0,
      });
    }
  }

  #paintFrame(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    clipId: ClipId,
    time: number,
    i: number,
    stamp = true,
  ): void {
    const hue = HUES[Number(clipId.replace(/\D/g, '')) % HUES.length] ?? HUES[i % HUES.length]!;
    const k = Math.min(w, h) / 360;
    const sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, `hsl(${hue} 55% 22%)`);
    sky.addColorStop(1, `hsl(${(hue + 40) % 360} 60% 48%)`);
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    const scene = time - this.#session.sceneDelay(clipId);
    const disc = discAt(w, h, scene);
    ctx.fillStyle = `hsl(${(hue + 180) % 360} 80% 65%)`;
    ctx.beginPath();
    ctx.arc(disc.x, disc.y, disc.r, 0, Math.PI * 2);
    ctx.fill();
    if (!stamp) return;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
    ctx.fillRect(12 * k, h - 44 * k, 210 * k, 32 * k);
    ctx.fillStyle = '#ffffff';
    ctx.font = `${Math.max(9, Math.round(20 * k))}px ui-monospace, Consolas, monospace`;
    const frame = Math.min(LAST_FRAME, Math.floor(time * FPS + 1e-6));
    ctx.fillText(k < 0.6 ? `f${frame}` : `${clipId}  ${time.toFixed(2)}s  f${frame}`, 22 * k, h - 21 * k);
  }
}

/** Logs what the shell reports instead of sending it to a host. */
export function demoPlatform(log: (line: string) => void): IPagePlatform {
  let last = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  const reportTileSize = (read: () => TileSizeReport | null): void => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const tile = read();
      const key = tile ? JSON.stringify(tile) : '';
      if (key === last || !tile) return;
      last = key;
      log(`reportTileSize ${tile.w}×${tile.h} n=${tile.n} ${tile.layout}`);
    }, 120);
  };
  return { reportTileSize } as unknown as IPagePlatform;
}

const row = (id: string, name: string, extra: Partial<FolderRailRow> = {}): FolderRailRow => ({
  id,
  name,
  kind: 'video',
  active: false,
  inCompare: false,
  cursor: false,
  col: '0:12',
  canCompare: true,
  compareTitle: 'Add to Compare',
  compareLabel: 'Compare',
  ...extra,
});

const ROWS: readonly FolderRailRow[] = [
  row('up', '..', { kind: 'up', col: null, canCompare: false }),
  row('d1', 'renders', { kind: 'dir', col: null, canCompare: false }),
  ...NAMES.map((name, i) => row(`v${i}`, name, { active: i === 0, col: `0:${String(12 + i * 7).padStart(2, '0')}` })),
  row('v8', 'interview_take3.mov', { col: '4:31' }),
  row('v9', 'drone_pass.mp4', { col: '1:05' }),
  row('f1', 'notes.txt', { kind: 'file', col: null, canCompare: false }),
];

export function demoFolder(log: (line: string) => void): FolderRailSource {
  const matching = (text: string): readonly FolderRailRow[] =>
    ROWS.filter((r) => r.name.toLowerCase().includes(text.toLowerCase()));
  const view = signal({ rows: matching(''), empty: null as string | null, crumb: 'clips', filter: '' });
  return {
    view,
    activate: (id) => log(`folder.activate ${id}`),
    setFilter: (text) => {
      const rows = matching(text);
      view.value = { rows, empty: rows.length ? null : 'No matches', crumb: 'clips', filter: text };
    },
  };
}

export function demoSubtitles(): SubtitleControls {
  const state = signal<SubtitleLook>({ sizePct: 100, background: 'outline' });
  return {
    state,
    adjustSize: (steps) => {
      state.value = { ...state.value, sizePct: clamp(state.value.sizePct + steps * 10, 50, 250) };
    },
    setBackground: (background: SubtitleBackground) => {
      state.value = { ...state.value, background };
    },
  };
}

export function demoTracks(
  session: DemoSession,
  log: (line: string) => void,
): TrackControls & { setMulti(on: boolean): void } {
  const MULTI: TracksState = {
    audio: [
      { id: 0, label: 'Japanese', short: 'JA', detail: 'FLAC 2.0' },
      { id: 1, label: 'English', short: 'EN', detail: 'AAC 5.1' },
      { id: 2, label: 'Deutsch', short: 'DE', detail: 'Opus 2.0' },
    ],
    activeAudioId: 0,
    subtitles: [
      { id: 'en', label: 'English', short: 'EN', detail: 'ASS' },
      { id: 'en-sdh', label: 'English (SDH)', short: 'EN', detail: 'SRT' },
      { id: 'de', label: 'Deutsch', short: 'DE', detail: 'SRT' },
      { id: 'ja', label: 'Japanese', short: 'JA', detail: 'ASS' },
    ],
    activeSubtitleId: 'en',
    subtitleDelaySec: 0,
  };
  const SINGLE: TracksState = {
    audio: [],
    activeAudioId: null,
    subtitles: [],
    activeSubtitleId: null,
    subtitleDelaySec: 0,
  };
  const state = signal<TracksState>(SINGLE);
  return {
    state,
    setMulti(on) {
      state.value = on ? MULTI : SINGLE;
    },
    selectAudio(id) {
      state.value = { ...state.value, activeAudioId: id };
      log(`tracks.selectAudio ${id}`);
    },
    selectSubtitle(id) {
      state.value = { ...state.value, activeSubtitleId: id };
      log(`tracks.selectSubtitle ${String(id)}`);
    },
    adjustSubtitleDelay(deltaSec) {
      const next = Math.round((state.value.subtitleDelaySec + deltaSec) * 10) / 10;
      state.value = { ...state.value, subtitleDelaySec: next };
      log(`tracks.delay ${next}s`);
    },
    loadSubtitleFile() {
      session.execute({ type: 'showToast', text: 'Open subtitle file picker…', ms: 1200 });
      log('tracks.loadSubtitleFile');
    },
  };
}

export function demoTranscode(
  session: DemoSession,
  log: (line: string) => void,
): TranscodeControls & { setActive(on: boolean): void } {
  const state = signal<TranscodeStatus>({
    active: false,
    height: 1080,
    resolution: 0,
    defaultResolution: 0,
    sourceHeight: 2160,
    maxBitrateMbps: 0,
    pipeline: 'NVENC H.264 · 1080p · 8.2 Mb/s',
  });
  return {
    state,
    setActive(active) {
      state.value = { ...state.value, active };
    },
    setResolution(height) {
      const shown = height || 1080;
      state.value = {
        ...state.value,
        resolution: height,
        height: shown,
        pipeline: `NVENC H.264 · ${shown}p · ${state.value.maxBitrateMbps ? `${state.value.maxBitrateMbps}.0` : '8.2'} Mb/s`,
      };
      log(`transcode.setResolution ${height}`);
    },
    saveDefaultResolution(height) {
      state.value = { ...state.value, defaultResolution: height };
      session.execute({ type: 'showToast', text: 'Saved default transcode resolution', ms: 1400 });
      log(`transcode.saveDefaultResolution ${height}`);
    },
    setMaxBitrate(mbps) {
      state.value = {
        ...state.value,
        maxBitrateMbps: mbps,
        pipeline: `NVENC H.264 · ${state.value.height}p · ${mbps ? `${mbps}.0` : '8.2'} Mb/s`,
      };
      log(`transcode.setMaxBitrate ${mbps}`);
    },
    useOriginal() {
      state.value = { ...state.value, active: false };
      session.execute({ type: 'setTranscodeMode', mode: 'off' });
      session.execute({ type: 'showToast', text: 'Switched to original video', ms: 1400 });
      log('transcode.useOriginal');
    },
  };
}
