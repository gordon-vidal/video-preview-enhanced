import type { ReadonlySignal } from '@preact/signals-core';
import type {
  AudioRouting,
  ChromeView,
  ClipId,
  HostEvent,
  IMessageHost,
  IScheduler,
  ISessionController,
  LayoutView,
  PlatformCapabilities,
  PlaybackCommand,
  PlaybackEvent,
  SessionCommand,
  TabSnapshot,
  TimerHandle,
  TransportView,
} from './contracts';
import type { INoticeCenter } from './NoticeCenter';
import { PageMediaEngineAdapter, type PageEngineCapabilities } from './PageMediaEngineAdapter';
import { SessionController } from './SessionController';

export interface PageAudioSink {
  unlockAudio(): void;
  setAudioRouting(routing: AudioRouting): void;
}

/** The sound controls of the page's engine adapter; one it lacks is skipped. */
export interface PageSoundEngine {
  unlockAudio?(): void;
  setSoundSource?(clipId: ClipId | null): void;
  setVolume?(volume: number, muted: boolean): void;
}

export function pageAudioOf(engine: PageSoundEngine): PageAudioSink {
  return {
    unlockAudio: () => engine.unlockAudio?.(),
    setAudioRouting: (routing) => {
      engine.setSoundSource?.(routing.muted ? null : routing.source);
      engine.setVolume?.(routing.volume, routing.muted);
    },
  };
}

export interface PageTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: never): void;
  readonly performance?: { now(): number };
}

export function pageSchedulerOf(timers: PageTimers): IScheduler {
  return {
    now: () => (timers.performance ? timers.performance.now() : Date.now()),
    setTimeout: (callback, ms) => timers.setTimeout(callback, ms) as TimerHandle,
    clearTimeout: (handle) => timers.clearTimeout(handle as never),
  };
}

export interface PageSessionDeps {
  /** Owned: disposed with the session. */
  readonly host: IMessageHost;
  readonly audio: PageAudioSink;
  readonly scheduler: IScheduler;
  /** The page's decoders behind the engine's capabilities; Live transcode's mode itself goes to the host as `transcodePref`. */
  readonly capabilities?: PageEngineCapabilities;
}

/** The session of a page whose playback path takes commands: built by the page's composition root, lent to its view. */
export class PageSession implements ISessionController {
  private readonly controller: SessionController;
  private readonly engine: PageMediaEngineAdapter;
  private readonly host: IMessageHost;
  private playbackListener: ((command: PlaybackCommand) => void) | null = null;
  private markListener: ((frame: number, fps: number) => void) | null = null;
  private commandListener: ((command: SessionCommand) => void) | null = null;
  private disposed = false;

  constructor(deps: PageSessionDeps) {
    this.host = deps.host;
    this.engine = new PageMediaEngineAdapter({
      unlockAudio: () => deps.audio.unlockAudio(),
      setAudioRouting: (routing) => deps.audio.setAudioRouting(routing),
      playback: (command) => this.playbackListener?.(command),
      ...deps.capabilities,
    });
    this.controller = new SessionController({
      engine: this.engine,
      host: deps.host,
      scheduler: deps.scheduler,
      onMarkPicture: (frame, fps) => this.markListener?.(frame, fps),
    });
  }

  get capabilities(): Readonly<PlatformCapabilities> {
    return this.controller.capabilities;
  }
  get transport(): ReadonlySignal<TransportView> {
    return this.controller.transport;
  }
  get layout(): ReadonlySignal<LayoutView> {
    return this.controller.layout;
  }
  get chrome(): ReadonlySignal<ChromeView> {
    return this.controller.chrome;
  }
  get notices(): INoticeCenter {
    return this.controller.notices;
  }

  execute(command: SessionCommand): void {
    this.commandListener?.(command);
    this.controller.execute(command);
  }
  handleHostEvent(event: HostEvent): void {
    this.controller.handleHostEvent(event);
  }
  handlePlaybackEvent(event: PlaybackEvent): void {
    this.controller.handlePlaybackEvent(event);
  }
  adoptTab(tab: TabSnapshot): void {
    this.controller.adoptTab(tab);
  }

  /** A host message as the host adapter decodes it; null when it is none of the session's. */
  receive(message: unknown): HostEvent | null {
    return this.disposed ? null : this.host.receive(message);
  }

  /** One view at a time hears what the session asks of playback, each command once and in order. */
  watchPlayback(listener: (command: PlaybackCommand) => void): () => void {
    if (this.disposed) return () => undefined;
    if (this.playbackListener) throw new Error('PageSession: a view already watches playback');
    this.playbackListener = listener;
    return () => {
      if (this.playbackListener === listener) this.playbackListener = null;
    };
  }

  /** The view that watches playback hears each A–B mark of the picture on screen, before the session sets it. */
  watchMarks(listener: (frame: number, fps: number) => void): () => void {
    if (this.disposed) return () => undefined;
    if (this.markListener) throw new Error('PageSession: a view already watches the marks');
    this.markListener = listener;
    return () => {
      if (this.markListener === listener) this.markListener = null;
    };
  }

  /** The page hears each command before the session runs it, also one that changes nothing (Pause while paused). */
  watchCommands(listener: (command: SessionCommand) => void): () => void {
    if (this.disposed) return () => undefined;
    if (this.commandListener) throw new Error('PageSession: the page already watches the commands');
    this.commandListener = listener;
    return () => {
      if (this.commandListener === listener) this.commandListener = null;
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.playbackListener = null;
    this.markListener = null;
    this.commandListener = null;
    try {
      this.controller.dispose();
    } finally {
      this.host.dispose();
    }
  }
}
