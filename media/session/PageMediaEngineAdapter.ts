import type {
  AudioRouting,
  ClipId,
  ClipInfo,
  IFrameInspector,
  IMediaEngine,
  ISubtitleProvider,
  IThumbnailProvider,
  ITranscodeController,
  PlaybackPlan,
  RenderSurface,
  TileRenderSpec,
  TranscodeStatus,
} from './contracts';

export type PageCommitKind = 'change' | 'presentation' | 'play' | 'restart' | 'prefs';

export interface PagePlaybackIntent {
  readonly kind: PageCommitKind;
  readonly plan: PlaybackPlan;
  /** The pictures its seeks all stepped, net; null when one seeks to `plan.frame` (or none moves). */
  readonly steps: number | null;
}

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
  planChanged(): void;
}

const RANK: Readonly<Record<PageCommitKind, number>> = { presentation: 0, prefs: 1, change: 2, play: 3, restart: 4 };

const stronger = (a: PageCommitKind | null, b: PageCommitKind): PageCommitKind =>
  a !== null && RANK[a] >= RANK[b] ? a : b;

const sameTiles = (a: PlaybackPlan['tiles'], b: PlaybackPlan['tiles']): boolean =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i];
    return (
      y !== undefined && x.clipId === y.clipId && x.offset.unit === y.offset.unit && x.offset.value === y.offset.value
    );
  });

function kindOf(prev: PlaybackPlan, next: PlaybackPlan): PageCommitKind | null {
  // The decoder stopped at its end, so it must hear the seek even onto the frame it shows.
  if (next.seekId !== prev.seekId) return next.playing && !prev.playing ? 'restart' : 'change';
  if (next.playing !== prev.playing) return 'play';
  if (next.clockId !== prev.clockId || !sameTiles(prev.tiles, next.tiles)) return 'change';
  if (next.rate !== prev.rate || next.loop !== prev.loop) return 'prefs';
  return null;
}

export class PageMediaEngineAdapter implements IMediaEngine {
  readonly thumbnails: IThumbnailProvider | null;
  readonly inspector: IFrameInspector | null;
  readonly subtitles: ISubtitleProvider | null;
  /** Never null: whether Live transcode exists is the host's capability (`liveTranscode`), not the page engine's. */
  readonly transcode: ITranscodeController;
  private readonly open = new Map<ClipId, ClipInfo>();
  private last: PlaybackPlan | null = null;
  private pending: PageCommitKind | null = null;
  private override: PageCommitKind | null = null;
  /** This take's seeks: none, one to a frame (whatever else they did), or the pictures they stepped. */
  private moves: number | 'seek' | null = null;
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

  showFrame(_clipId: ClipId, frame: number): Promise<number | null> {
    return Promise.resolve(frame);
  }

  setPlayback(plan: PlaybackPlan): void {
    const prev = this.last;
    this.last = plan;
    // The first plan is where the page already is: its boot commits that itself.
    if (prev === null) return;
    const kind = kindOf(prev, plan);
    if (kind === null) return;
    // Seek, then step in one take: no picture lands between, so its frame says where they both go.
    if (plan.seekId !== prev.seekId)
      this.moves = plan.step === 0 || this.moves === 'seek' ? 'seek' : (this.moves ?? 0) + plan.step;
    this.pending = stronger(this.pending, kind);
    this.sink.planChanged();
  }

  setAudioRouting(routing: AudioRouting): void {
    const key = `${routing.source ?? ''}|${routing.volume}|${routing.muted ? 1 : 0}`;
    if (key === this.audioKey) return;
    this.audioKey = key;
    this.sink.setAudioRouting(routing);
  }

  renderTile(_surface: RenderSurface, _clipId: ClipId, _spec: TileRenderSpec): void {}

  /** Dropped at the next `take()` when no plan change arrives first. */
  expect(kind: PageCommitKind): void {
    this.override = kind;
  }

  take(): PagePlaybackIntent | null {
    const kind = this.pending === null ? null : (this.override ?? this.pending);
    const steps = typeof this.moves === 'number' ? this.moves : null;
    this.pending = null;
    this.override = null;
    this.moves = null;
    return kind !== null && this.last !== null ? { kind, plan: this.last, steps } : null;
  }
}
