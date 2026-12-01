import type { ReadonlySignal } from '@preact/signals-core';
import type {
  AudioRouting, ChromeView, HostEvent, IMessageHost, IScheduler, ISessionController, LayoutView, PlatformCapabilities,
  PlaybackEvent, SessionCommand, TabSnapshot, TransportView,
} from './contracts';
import { PageMediaEngineAdapter, type PageCommitKind, type PagePlaybackIntent } from './PageMediaEngineAdapter';
import { SessionController } from './SessionController';

export interface PageAudioSink {
  unlockAudio(): void;
  setAudioRouting(routing: AudioRouting): void;
}

export interface PageSessionDeps {
  /** Owned: disposed with the session. */
  readonly host: IMessageHost;
  readonly audio: PageAudioSink;
  readonly scheduler: IScheduler;
}

/** The session of a page whose playback path takes commits: built by the page's composition root, lent to its view. */
export class PageSession implements ISessionController {
  private readonly controller: SessionController;
  private readonly engine: PageMediaEngineAdapter;
  private readonly host: IMessageHost;
  private planListener: (() => void) | null = null;
  private disposed = false;

  constructor(deps: PageSessionDeps) {
    this.host = deps.host;
    this.engine = new PageMediaEngineAdapter({
      unlockAudio: () => deps.audio.unlockAudio(),
      setAudioRouting: (routing) => deps.audio.setAudioRouting(routing),
      planChanged: () => this.planListener?.(),
    });
    this.controller = new SessionController({ engine: this.engine, host: deps.host, scheduler: deps.scheduler });
  }

  get capabilities(): Readonly<PlatformCapabilities> { return this.controller.capabilities; }
  get transport(): ReadonlySignal<TransportView> { return this.controller.transport; }
  get layout(): ReadonlySignal<LayoutView> { return this.controller.layout; }
  get chrome(): ReadonlySignal<ChromeView> { return this.controller.chrome; }

  execute(command: SessionCommand): void { this.controller.execute(command); }
  handleHostEvent(event: HostEvent): void { this.controller.handleHostEvent(event); }
  handlePlaybackEvent(event: PlaybackEvent): void { this.controller.handlePlaybackEvent(event); }
  adoptTab(tab: TabSnapshot): void { this.controller.adoptTab(tab); }

  /** A host message as the host adapter decodes it; null when it is none of the session's. */
  receive(message: unknown): HostEvent | null {
    return this.disposed ? null : this.host.receive(message);
  }

  /** One view at a time hears that the playback plan changed. */
  watchPlan(listener: () => void): () => void {
    if (this.disposed) return () => undefined;
    if (this.planListener) throw new Error('PageSession: a view already watches the plan');
    this.planListener = listener;
    return () => { if (this.planListener === listener) this.planListener = null; };
  }

  /** Dropped at the next `take()` when no plan change arrives first. */
  expect(kind: PageCommitKind): void { this.engine.expect(kind); }

  take(): PagePlaybackIntent | null { return this.engine.take(); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.planListener = null;
    try {
      this.controller.dispose();
    } finally {
      this.host.dispose();
    }
  }
}
