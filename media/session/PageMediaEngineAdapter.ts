import type {
  AudioRouting,
  ClipId,
  ClipInfo,
  IFrameInspector,
  IMediaEngine,
  ISubtitleProvider,
  IThumbnailProvider,
  ITranscodeController,
  PlaybackCommand,
  RenderSurface,
  TileRenderSpec,
  TranscodeStatus,
} from './contracts';

/** The host transcodes, the page's decoders play its stream; without a source no clip reports one. */
export interface PageTranscodeSource {
  /** The clip's Live transcode stream, or null while it plays its own pixels. */
  status(clipId: ClipId): TranscodeStatus | null;
  setResolution(clipId: ClipId, height: number): void;
}

/** The page's decoders behind the engine's optional capabilities; one left out stays null. */
export interface PageEngineCapabilities {
  readonly transcode?: PageTranscodeSource;
  readonly thumbnails?: IThumbnailProvider;
  readonly inspector?: IFrameInspector;
  readonly subtitles?: ISubtitleProvider;
}

export interface PageEngineSink extends PageEngineCapabilities {
  unlockAudio(): void;
  setAudioRouting(routing: AudioRouting): void;
  playback(command: PlaybackCommand): void;
}

export class PageMediaEngineAdapter implements IMediaEngine {
  readonly thumbnails: IThumbnailProvider | null;
  readonly inspector: IFrameInspector | null;
  readonly subtitles: ISubtitleProvider | null;
  /** Never null: whether Live transcode exists is the host's capability (`liveTranscode`), not the page engine's. */
  readonly transcode: ITranscodeController;
  private readonly open = new Map<ClipId, ClipInfo>();
  private audioKey = '';

  constructor(private readonly sink: PageEngineSink) {
    this.transcode = {
      status: (clipId) => sink.transcode?.status(clipId) ?? null,
      setResolution: (clipId, height) => sink.transcode?.setResolution(clipId, height),
    };
    this.thumbnails = sink.thumbnails ?? null;
    this.inspector = sink.inspector ?? null;
    this.subtitles = sink.subtitles ?? null;
  }

  unlockAudio(): void {
    this.sink.unlockAudio();
  }

  clips(): readonly ClipInfo[] {
    return [...this.open.values()];
  }
  openClip(clip: ClipInfo): void {
    this.open.set(clip.id, clip);
  }
  closeClip(clipId: ClipId): void {
    this.open.delete(clipId);
  }

  playback(command: PlaybackCommand): void {
    this.sink.playback(command);
  }

  setAudioRouting(routing: AudioRouting): void {
    const key = `${routing.source ?? ''}|${routing.volume}|${routing.muted ? 1 : 0}`;
    if (key === this.audioKey) return;
    this.audioKey = key;
    this.sink.setAudioRouting(routing);
  }

  renderTile(_surface: RenderSurface, _clipId: ClipId, _spec: TileRenderSpec): void {}
}
