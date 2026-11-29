import type {
  AudioRouting, ClipId, ClipInfo, IFrameInspector, IMediaEngine, ISubtitleProvider, IThumbnailProvider,
  ITranscodeController, PlaybackPlan, RenderSurface, TileRenderSpec,
} from './contracts';

/** How the page's playback path takes a change (media/playback/player.ts CommitKind). */
export type PageCommitKind = 'change' | 'presentation' | 'play' | 'restart' | 'prefs';

/** What the page owes its playback path after a session change: one commit of this kind, for this plan. */
export interface PagePlaybackIntent {
  readonly kind: PageCommitKind;
  readonly plan: PlaybackPlan;
}

/** The page's side of the bridge. */
export interface PageEngineSink {
  unlockAudio(): void;
  /** The sound source, volume or mute changed (deduplicated here). */
  setAudioRouting(routing: AudioRouting): void;
  /** A plan change is waiting in `take()`; the page lands it unless it is already inside a session change. */
  planChanged(): void;
}

/** The strongest kind wins when one page action changes several things (a seek and a play is a restart). */
const RANK: Readonly<Record<PageCommitKind, number>> = { presentation: 0, prefs: 1, change: 2, play: 3, restart: 4 };

const stronger = (a: PageCommitKind | null, b: PageCommitKind): PageCommitKind => (a !== null && RANK[a] >= RANK[b] ? a : b);

const sameTiles = (a: PlaybackPlan['tiles'], b: PlaybackPlan['tiles']): boolean =>
  a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return y !== undefined && x.clipId === y.clipId && x.offset.unit === y.offset.unit && x.offset.value === y.offset.value;
  });

/** The commit a plan change needs; null when the decoders have nothing new to hear. */
function kindOf(prev: PlaybackPlan, next: PlaybackPlan): PageCommitKind | null {
  // Seek and start in one go: the decoder stopped (its end), so it must hear the seek even onto the frame it shows.
  if (next.seekId !== prev.seekId) return next.playing && !prev.playing ? 'restart' : 'change';
  if (next.playing !== prev.playing) return 'play';
  if (next.clockId !== prev.clockId || !sameTiles(prev.tiles, next.tiles)) return 'change';
  if (next.rate !== prev.rate || next.loop !== prev.loop) return 'prefs';
  return null;
}

/**
 * The session's engine on the VS Code page (ADR 0005 phase 1B-3). The page's playback path (media/playback/) owns the
 * decoders and reads the page's tab, so the session's plans become commits of the page: each plan change turns into
 * at most one pending intent that the page takes once per action and hands to `playback.setIntent`. Paused frames
 * ride on that intent ('change' seeks every tile), so `showFrame` commands no decoder a second time.
 */
export class PageMediaEngineAdapter implements IMediaEngine {
  readonly thumbnails: IThumbnailProvider | null = null;
  readonly inspector: IFrameInspector | null = null;
  readonly subtitles: ISubtitleProvider | null = null;
  readonly transcode: ITranscodeController | null = null;
  private readonly open = new Map<ClipId, ClipInfo>();
  private last: PlaybackPlan | null = null;
  private pending: PageCommitKind | null = null;
  private override: PageCommitKind | null = null;
  private audioKey = '';

  constructor(private readonly sink: PageEngineSink) {}

  unlockAudio(): void { this.sink.unlockAudio(); }

  clips(): readonly ClipInfo[] { return [...this.open.values()]; }
  openClip(clip: ClipInfo): void { this.open.set(clip.id, clip); }
  closeClip(clipId: ClipId): void { this.open.delete(clipId); }

  /** The page's own 'change' commit shows the paused frame on every tile. */
  showFrame(_clipId: ClipId, frame: number): Promise<number | null> { return Promise.resolve(frame); }

  setPlayback(plan: PlaybackPlan): void {
    const prev = this.last;
    this.last = plan;
    // The first plan is where the page already is: its boot commits that itself.
    if (prev === null) return;
    const kind = kindOf(prev, plan);
    if (kind === null) return;
    this.pending = stronger(this.pending, kind);
    this.sink.planChanged();
  }

  setAudioRouting(routing: AudioRouting): void {
    const key = `${routing.source ?? ''}|${routing.volume}|${routing.muted ? 1 : 0}`;
    if (key === this.audioKey) return;
    this.audioKey = key;
    this.sink.setAudioRouting(routing);
  }

  renderTile(_surface: RenderSurface, _clipId: ClipId, _spec: TileRenderSpec): void { /* the page draws its cells */ }

  /**
   * The next plan change goes to the page as `kind`: the page knows what the decoder did (it ended and stopped, or
   * already presented the frame). Without a plan change it is dropped at the next `take()`.
   */
  expect(kind: PageCommitKind): void {
    this.override = kind;
  }

  /** The intent owed since the last take (null: none), clearing it and any expectation. */
  take(): PagePlaybackIntent | null {
    const kind = this.pending === null ? null : (this.override ?? this.pending);
    this.pending = null;
    this.override = null;
    return kind !== null && this.last !== null ? { kind, plan: this.last } : null;
  }
}
