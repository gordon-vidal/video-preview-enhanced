import type {
  AudioRouting, ClipId, ClipInfo, IFrameInspector, IMediaEngine, ISubtitleProvider, IThumbnailProvider,
  ITranscodeController, PlaybackPlan, RenderSurface, TileRenderSpec,
} from './contracts';

/**
 * The session's engine while the page's own playback path (media/playback/) still drives the decoders (ADR 0005
 * phase 1B-2, until 1B-3): the session keeps Compare and chrome, and nothing it plans reaches a decoder twice.
 */
export class DetachedMediaEngine implements IMediaEngine {
  readonly thumbnails: IThumbnailProvider | null = null;
  readonly inspector: IFrameInspector | null = null;
  readonly subtitles: ISubtitleProvider | null = null;
  readonly transcode: ITranscodeController | null = null;
  private readonly open = new Map<ClipId, ClipInfo>();

  clips(): readonly ClipInfo[] { return [...this.open.values()]; }
  openClip(clip: ClipInfo): void { this.open.set(clip.id, clip); }
  closeClip(clipId: ClipId): void { this.open.delete(clipId); }
  showFrame(_clipId: ClipId, frame: number): Promise<number | null> { return Promise.resolve(frame); }
  setPlayback(_plan: PlaybackPlan): void { /* the page plays */ }
  setAudioRouting(_routing: AudioRouting): void { /* the page routes the sound */ }
  renderTile(_surface: RenderSurface, _clipId: ClipId, _spec: TileRenderSpec): void { /* the page draws */ }
}
