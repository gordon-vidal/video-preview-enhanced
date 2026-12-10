import type {
  AbortSignalLike,
  ClipId,
  IFrameInspector,
  ISubtitleProvider,
  IThumbnailProvider,
  PixelSample,
  Point,
  SubtitleTrack,
  ThumbnailImage,
  TranscodeStatus,
} from '../session/contracts';
import type { PageEngineCapabilities as Capabilities, PageTranscodeSource } from '../session/PageMediaEngineAdapter';
import type { PageDecoder, PageEngine } from './types';
import { isRec } from '../wire/schema';

export interface PageEngineCapabilitiesDeps {
  /** The page's engine facade: its adapter reads the decoder of each clip. */
  readonly engine: PageEngine;
  readonly players: ReadonlyMap<string, PageDecoder>;
  post(message: { type: string; [k: string]: unknown }): void;
  selectSubtitle(clipId: ClipId, track: number | null): void;
}

const pos = (v: unknown): number => (Number(v) > 0 ? Number(v) : 0);

/**
 * The page's decoders behind the media engine's capabilities (contracts IMediaEngine): seek thumbnails, pixel reads and
 * facts, embedded subtitle streams and Live transcode. Each reads the decoder of its clip at the call, never a copy.
 */
export class PageEngineCapabilities implements Capabilities {
  readonly transcode: PageTranscodeSource;
  readonly thumbnails: IThumbnailProvider;
  readonly inspector: IFrameInspector;
  readonly subtitles: ISubtitleProvider;

  constructor(private readonly d: PageEngineCapabilitiesDeps) {
    this.transcode = {
      status: (clipId) => this.transcodeStatus(clipId),
      setResolution: (clipId, height) => d.post({ type: 'transcodeResolution', clipId, height }),
    };
    this.thumbnails = { request: (clipId, seconds, signal) => this.thumbnail(clipId, seconds, signal) };
    this.inspector = {
      pixelAt: (clipId, at) => this.pixelAt(clipId, at),
      facts: (clipId) => this.facts(clipId),
    };
    this.subtitles = {
      tracks: (clipId) => this.subtitleTracks(clipId),
      select: (clipId, track) => d.selectSubtitle(clipId, track),
    };
  }

  private transcodeStatus(clipId: ClipId): TranscodeStatus | null {
    const read = this.d.engine['transcodeInfo'];
    const info =
      typeof read === 'function'
        ? (read(clipId) as { lossy?: boolean; transcode?: { h?: unknown } | null } | null)
        : null;
    if (!info) return null;
    return { active: true, lossy: !!info.lossy, height: Number(info.transcode?.h) || null };
  }

  /** The decoder's own hover thumbnail of the clip at `seconds`; null when it has none (or the ask was dropped). */
  private thumbnail(clipId: ClipId, seconds: number, signal?: AbortSignalLike): Promise<ThumbnailImage | null> {
    const { engine } = this.d;
    if (
      typeof engine.thumbnail !== 'function' ||
      !this.d.players.has(clipId) ||
      !Number.isFinite(seconds) ||
      signal?.aborted
    ) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: ThumbnailImage | null): void => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', abort);
        resolve(v);
      };
      const abort = (): void => finish(null);
      signal?.addEventListener('abort', abort);
      const give = (shot: unknown): void => {
        const picture = isRec(shot) ? shot['picture'] : null;
        if (!isRec(picture) || signal?.aborted) {
          finish(null);
          return;
        }
        const width = pos(picture['displayWidth']) || pos(picture['width']) || pos(isRec(shot) ? shot['width'] : 0);
        const height = pos(picture['displayHeight']) || pos(picture['height']) || pos(isRec(shot) ? shot['height'] : 0);
        finish(width && height ? { width, height, image: picture as never } : null);
      };
      try {
        engine.thumbnail?.(clipId, Math.max(0, seconds), give as never, false);
      } catch {
        finish(null);
      }
    });
  }

  private pixelAt(clipId: ClipId, at: Point): PixelSample | null {
    const read = this.d.engine['pixelAt'];
    if (typeof read !== 'function') return null;
    let v: unknown = null;
    try {
      v = read(clipId, at.x, at.y);
    } catch {
      return null;
    }
    if (!isRec(v)) return null;
    const [r, g, b] = [v['r'], v['g'], v['b']].map(Number) as [number, number, number];
    if (![r, g, b].every(Number.isFinite)) return null;
    return { r, g, b, text: typeof v['text'] === 'string' ? v['text'] : `rgb=(${r},${g},${b})` };
  }

  private facts(clipId: ClipId): readonly (readonly [string, string])[] {
    const read = this.d.engine['facts'];
    if (typeof read !== 'function') return [];
    try {
      const f: unknown = read(clipId);
      const rows = isRec(f) && Array.isArray(f['rows']) ? (f['rows'] as unknown[]) : [];
      return rows
        .filter((r): r is [unknown, unknown] => Array.isArray(r) && r.length === 2)
        .map(([k, v]) => [String(k), String(v)] as const);
    } catch {
      return [];
    }
  }

  private subtitleTracks(clipId: ClipId): readonly SubtitleTrack[] {
    const p = this.d.players.get(clipId);
    let list: unknown = null;
    try {
      list = p && typeof p.tracks === 'function' ? p.tracks()?.sub : null;
    } catch {
      list = null;
    }
    if (!Array.isArray(list)) return [];
    return list.filter(isRec).map((t, i) => {
      const lang = typeof t['lang'] === 'string' && t['lang'] ? t['lang'] : null;
      const index = Number.isFinite(Number(t['id'])) ? Number(t['id']) : i;
      const label = typeof t['title'] === 'string' && t['title'] ? t['title'] : lang || `Track ${i + 1}`;
      return { index, label, language: lang };
    });
  }
}
