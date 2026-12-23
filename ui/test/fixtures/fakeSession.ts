import type {
  ClipId,
  ClipInfo,
  ClipInput,
  HostCommand,
  HostEvent,
  IMediaEngine,
  IPlatformHost,
  IScheduler,
  ISessionController,
  IStateStorage,
  ITranscodeController,
  LayoutMode,
  NoticeView,
  OnEndMode,
  PictureMode,
  PlaybackEvent,
  PlaybackCommand,
  SessionCommand,
  StoredValue,
  TimerHandle,
  TransportView,
} from '../../../media/session/contracts';
import { SessionController } from '../../../media/session/SessionController';
import type { PlaybackClockSnapshot } from '../../src/lib/clock';

export interface FakeSession extends ISessionController {
  readonly commands: SessionCommand[];
  readonly hostCommands: HostCommand[];
  /** Runs a command on the real SessionController without recording it in `commands`. */
  apply(command: SessionCommand): void;
  /** Re-adopts the tab with `count` clips through the real SessionController. */
  setTiles(count: number): void;
  /** Runs the session's due timers (the loading delay). */
  flushTimers(): void;
  /** Moves the session's clock, running the timers that come due. */
  advanceTimers(ms: number): void;
  pendingTimers(): number;
}

export interface FakeOptions {
  readonly tiles?: number;
  readonly capture?: boolean;
  readonly maxVideos?: number;
  readonly audioBlocked?: boolean;
  readonly muted?: boolean;
  readonly ab?: TransportView['ab'];
  readonly liveTranscode?: boolean;
  readonly nextInFolder?: boolean;
  readonly panel?: 'settings' | 'compare' | null;
  readonly notices?: readonly NoticeView[];
  readonly toast?: string | null;
  readonly onEnd?: OnEndMode;
  readonly picture?: PictureMode;
  readonly loading?: boolean;
  readonly detailRuler?: boolean;
  readonly layout?: LayoutMode;
  readonly folderRail?: boolean;
  readonly overlay?: 'shortcuts' | null;
  readonly railColumns?: number;
  readonly fps?: number;
  readonly frames?: number;
}

const NO_AB: TransportView['ab'] = { a: null, b: null, isRange: false, endTarget: null };

const clip = (index: number, fps: number, frames: number): ClipInput => ({
  id: `clip-${index}`,
  name: `clip-${index}.mp4`,
  fps,
  frames,
  duration: frames / fps,
  width: 1920,
  height: 1080,
});

function memoryStorage(): IStateStorage {
  const data = new Map<string, StoredValue>();
  return {
    read: (key) => data.get(key),
    write: (key, value) => {
      data.set(key, value);
    },
  };
}

function testScheduler() {
  let seq = 1;
  let nowMs = 0;
  const timers = new Map<TimerHandle, { readonly fn: () => void; readonly at: number }>();
  const scheduler: IScheduler = {
    now: () => nowMs,
    setTimeout(callback, ms) {
      const handle = { id: seq++ } as unknown as TimerHandle;
      timers.set(handle, { fn: callback, at: nowMs + ms });
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle);
    },
  };
  return {
    scheduler,
    pending: () => timers.size,
    advance(ms: number) {
      const end = nowMs + ms;
      for (;;) {
        const [next] = [...timers].filter(([, t]) => t.at <= end).sort(([, a], [, b]) => a.at - b.at);
        if (!next) break;
        timers.delete(next[0]);
        nowMs = next[1].at;
        next[1].fn();
      }
      nowMs = end;
    },
    flush() {
      const due = [...timers.entries()];
      timers.clear();
      for (const [, entry] of due) {
        if (entry.at > nowMs) nowMs = entry.at;
        entry.fn();
      }
    },
  };
}

/** One picture per frame: a step lands its frames from the last seek or landing, reported as the decoder would. */
function fakeEngine(liveTranscode: boolean, landed: (event: PlaybackEvent) => void): IMediaEngine {
  const open = new Map<ClipId, ClipInfo>();
  let at = 0;
  const playback = (command: PlaybackCommand): void => {
    if (command.type === 'seek' || command.type === 'restart') at = command.frame;
    const [clock] = open.values();
    if (command.type !== 'step' || !clock) return;
    at = Math.max(0, Math.min(clock.frames - 1, at + command.frames));
    landed({ type: 'frame', clipId: clock.id, frame: at });
  };
  const transcode: ITranscodeController | null = liveTranscode ? { status: () => null, setResolution: () => {} } : null;
  return {
    unlockAudio: () => {},
    clips: () => [...open.values()],
    openClip: (c) => {
      open.set(c.id, c);
    },
    closeClip: (id) => {
      open.delete(id);
    },
    playback,
    setAudioRouting: () => {},
    renderTile: () => {},
    thumbnails: null,
    inspector: null,
    subtitles: null,
    transcode,
  };
}

/**
 * Sociable test fixture: runs the real headless `SessionController` over minimal fake I/O ports
 * (storage, host send log, no-op media engine) so UI tests exercise real session invariants with zero mock drift.
 */
export function fakeSession({
  tiles = 1,
  capture = false,
  maxVideos = 4,
  audioBlocked = false,
  muted = false,
  ab = NO_AB,
  liveTranscode = false,
  nextInFolder = false,
  panel = null,
  notices = [],
  toast = null,
  onEnd = 'off',
  picture = 'fit',
  loading = false,
  layout = 'split',
  folderRail = false,
  overlay = null,
  railColumns = 1,
  fps = 24,
  frames = 240,
  detailRuler = false,
}: FakeOptions = {}): FakeSession {
  const commands: SessionCommand[] = [];
  const hostCommands: HostCommand[] = [];
  const hasFolder = folderRail || nextInFolder;
  const host: IPlatformHost = {
    capabilities: {
      folderRail: hasFolder,
      nativeFfmpeg: false,
      liveTranscode,
      fullscreen: true,
      clipboard: true,
      maxVideos,
      hostCommands: true,
      detailRuler,
    },
    storage: memoryStorage(),
    send: (cmd) => {
      hostCommands.push(cmd);
    },
    subscribe: () => () => {},
    dispose: () => {},
  };
  const timers = testScheduler();
  const controller: SessionController = new SessionController({
    engine: fakeEngine(liveTranscode, (event) => controller.handlePlaybackEvent(event)),
    host,
    scheduler: timers.scheduler,
  });

  const clipsFor = (n: number): ClipInput[] => Array.from({ length: n }, (_, i) => clip(i, fps, frames));
  const initialLayout: LayoutMode = tiles !== 2 && layout === 'split' ? 'grid' : layout;

  controller.adoptTab({
    clips: clipsFor(tiles),
    capture,
    maxVideos,
    offsets: {},
    statsOpen: [],
    clockId: tiles > 0 ? 'clip-0' : null,
    soundId: tiles > 0 ? 'clip-0' : null,
    layout: initialLayout,
    spotlightId: null,
    dock: 'top',
    heroRatio: 0.7,
    split: 0.5,
    syncMode: true,
    removeConfirmId: null,
    prefs: { rate: 1, volume: 0.8, muted, onEnd },
    clock: tiles > 0 ? { fps, frames } : null,
    frame: 0,
    playing: false,
    viewport: null,
    picture: { mode: picture, zoom: 1, cx: 0.5, cy: 0.5 },
  });

  if (audioBlocked && tiles > 0)
    controller.handlePlaybackEvent({ type: 'audioBlocked', clipId: 'clip-0', blocked: true });
  if (loading && tiles > 0) {
    controller.handlePlaybackEvent({ type: 'waiting', clipIds: ['clip-0'] });
    timers.flush();
  }
  if (ab.a !== null) controller.execute({ type: 'setAbMark', end: 'a', frame: ab.a.frame });
  if (ab.b !== null) controller.execute({ type: 'setAbMark', end: 'b', frame: ab.b.frame });
  if (folderRail) {
    controller.execute({ type: 'toggleRail' });
    if (railColumns !== 1) controller.execute({ type: 'setRailColumns', columns: railColumns });
  }
  if (panel) controller.execute({ type: 'openPanel', panel });
  if (overlay === 'shortcuts') controller.execute({ type: 'toggleShortcuts' });
  for (const notice of notices) controller.handleHostEvent({ type: 'notice', notice });
  if (toast !== null) controller.handleHostEvent({ type: 'toast', text: toast, ms: 1500 });

  // Clear setup side-effects so tests only see commands triggered by user/UI actions.
  hostCommands.length = 0;

  return {
    commands,
    hostCommands,
    get capabilities() {
      return controller.capabilities;
    },
    get transport() {
      return controller.transport;
    },
    get layout() {
      return controller.layout;
    },
    get chrome() {
      return controller.chrome;
    },
    apply(command) {
      controller.execute(command);
    },
    flushTimers() {
      timers.flush();
    },
    advanceTimers(ms) {
      timers.advance(ms);
    },
    pendingTimers: () => timers.pending(),
    setTiles(n) {
      const s = controller.layout.peek();
      const t = controller.transport.peek();
      const nextLayout: LayoutMode = n !== 2 && s.layout === 'split' ? 'grid' : s.layout;
      controller.adoptTab({
        clips: clipsFor(n),
        capture: controller.chrome.peek().capture,
        maxVideos,
        offsets: {},
        statsOpen: [],
        clockId: n > 0 ? 'clip-0' : null,
        soundId: n > 0 ? 'clip-0' : null,
        layout: nextLayout,
        spotlightId: null,
        dock: s.dock,
        heroRatio: s.heroRatio,
        split: s.split,
        syncMode: s.syncMode,
        removeConfirmId: null,
        prefs: { rate: t.rate, volume: t.volume, muted: t.muted, onEnd: t.onEnd },
        clock: n > 0 ? { fps: t.fps, frames: t.maxFrame + 1 } : null,
        frame: t.frame,
        playing: t.playing,
        viewport: null,
        picture: { mode: s.picture.mode, zoom: s.picture.zoom, cx: s.picture.cx, cy: s.picture.cy },
      });
    },
    execute(command) {
      commands.push(command);
      controller.execute(command);
    },
    handleHostEvent(event: HostEvent) {
      controller.handleHostEvent(event);
    },
    handlePlaybackEvent(event) {
      controller.handlePlaybackEvent(event);
    },
    adoptTab(tab) {
      controller.adoptTab(tab);
    },
    dispose() {
      controller.dispose();
    },
  };
}

export function clockAt(time: number, extra: Partial<PlaybackClockSnapshot> = {}): PlaybackClockSnapshot {
  const fps = extra.fps ?? 24;
  return {
    time,
    frame: Math.floor(time * fps + 1e-6),
    duration: 10,
    frames: 240,
    fps,
    playing: false,
    bufferedEnd: 6,
    ...extra,
  };
}
