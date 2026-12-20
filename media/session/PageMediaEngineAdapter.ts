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

/** `seek`: an explicit seek (a new seekId), which supersedes the steps before it even onto the frame shown. */
export type PageCommitKind = 'change' | 'seek' | 'presentation' | 'play' | 'restart' | 'prefs';

/** What the page's playback must hear: the commit of `kind` first (null: none), then each step, in order, from where it lands. */
export interface PagePlaybackIntent {
  readonly kind: PageCommitKind | null;
  readonly plan: PlaybackPlan;
  readonly steps: readonly number[];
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

const RANK: Readonly<Record<PageCommitKind, number>> = {
  presentation: 0,
  prefs: 1,
  change: 2,
  seek: 3,
  play: 4,
  restart: 5,
};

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
  if (next.seekId !== prev.seekId) return next.playing && !prev.playing ? 'restart' : 'seek';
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
  private steps: number[] = [];
  private override: PageCommitKind | null = null;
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

  setPlayback(plan: PlaybackPlan): void {
    const prev = this.last;
    this.last = plan;
    // The first plan is where the page already is: its boot commits that itself.
    if (prev === null) return;
    // A seek supersedes the steps before it; the steps after it count from where it lands, each in its order.
    if (plan.seekId !== prev.seekId) this.steps = [];
    if (plan.steps !== prev.steps) this.steps.push(plan.steps - prev.steps);
    const kind = kindOf(prev, plan);
    if (kind !== null) this.pending = stronger(this.pending, kind);
    if (kind !== null || plan.steps !== prev.steps) this.sink.planChanged();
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
    const { steps } = this;
    this.pending = null;
    this.override = null;
    this.steps = [];
    return (kind !== null || steps.length > 0) && this.last !== null ? { kind, plan: this.last, steps } : null;
  }
}
