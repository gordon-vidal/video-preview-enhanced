import { factsOf } from '../playback/decoder-port';
import type { ClipCatalog } from './ClipCatalog';
import type { PreviewPainter } from './ClipSurfaces';
import { committedOf, type ExactFrames } from './ExactFrames';
import { type PictureProvenance, samePicture } from '../ui/PictureProvenance';
import type { PageScope } from './PageScope';
import type { PageAdapter, PageDecoder, PageEngine, ToolHosts } from './types';
import type { WidgetLookup } from './WidgetLookup';
import { isRec } from '../wire/schema';

const EXACT_TOOLS = new Set(['inspector', 'scopes', 'save', 'copy']);

export interface PageEngineDeps {
  readonly widgets: WidgetLookup;
  readonly catalog: ClipCatalog;
  readonly exact: ExactFrames;
  /** The tool hosts: made after the engine, read at each call. */
  tools(): ToolHosts;
  selectSubtitleStream(clipId: string, trackId: number | string | null): void;
}

/**
 * The engine the view and the session talk to: the clip catalog's current adapter, with the page's own answers
 * (sound unlock, subtitles, stats, packet index, exact frames, stills) over it.
 */
export class PageEngineFacade {
  readonly engine: PageEngine;
  private readonly statsMarks = new Map<string, unknown>();

  constructor(
    private readonly scope: PageScope,
    private readonly deps: PageEngineDeps,
  ) {
    this.engine = this.facade();
  }

  private get adapter(): PageAdapter {
    return this.deps.catalog.adapter;
  }

  previewPainter(): PreviewPainter {
    // Read at each call: the engine is a facade over the clip catalog's current adapter.
    return {
      show: (clipId, seconds, target, shown) => {
        const { engine } = this;
        if (typeof engine.thumbnail !== 'function') return false;
        engine.thumbnail(clipId, seconds, target, false, shown);
        return true;
      },
      leave: (immediate) => {
        this.engine.thumbnailLeave?.(immediate);
      },
    };
  }

  private facade(): PageEngine {
    const { players } = this.scope;
    const { exact } = this.deps;
    const own: Record<string, (...a: never[]) => unknown> = {
      unlockAudio: () => {
        for (const player of players.values()) player.unlockAudio?.();
      },
      selectSubtitleStream: (clipId: string, trackId: number | string | null) =>
        this.deps.selectSubtitleStream(clipId, trackId),
      subtitleFrame: (id: string) => {
        const p = players.get(id);
        let seconds = NaN;
        try {
          seconds = p ? Number(p.currentTime?.()) : NaN;
        } catch {
          seconds = NaN;
        }
        return { seconds, gen: p ? factsOf(p).gen : undefined };
      },
      subtitlePicture: () => this.deps.tools().pictureClientRect(),
      packetIndex: (id: string) => this.deps.tools().xrayHost.packetIndex(id),
      indexKeys: (id: string, dir: number) => this.deps.tools().xrayHost.indexKeys(id, dir),
      chapters: (id: string) => this.deps.tools().chaptersOf(id),
      exactFrames: (id: string, tool: string) => EXACT_TOOLS.has(tool) && exact.usable(players.get(id)),
      still: (picture: PictureProvenance) => this.still(picture),
    };
    const has = (k: string | symbol) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(own, k);
    const statsText = (id: string): string => {
      const p = players.get(id);
      if (!p) return '';
      if (typeof p.statsText === 'function') return p.statsText();
      const I = this.deps.widgets.get('VpeInspect');
      if (!I || typeof I.formatStats !== 'function') return '';
      const res = I.formatStats(p, this.scope.clock.now(), p.cv || p.canvas, this.statsMarks.get(id) || null);
      this.statsMarks.set(id, res.mark);
      return res.text;
    };
    // The view's tools read these once, so each must always exist (null / [] while nothing applies).
    return new Proxy({} as PageEngine, {
      get: (_t, k) => {
        if (k === 'quality') return (id: string) => this.deps.catalog.streams.get(id) || null;
        if (k === 'statsText') return statsText;
        if (has(k)) return own[k as string];
        const adapter = this.adapter;
        const v: unknown = Reflect.get(adapter, k);
        return typeof v === 'function' ? v.bind(adapter) : v;
      },
      has: (_t, k) => k === 'statsText' || has(k) || k in this.adapter,
    });
  }

  private still(picture: PictureProvenance): unknown {
    const { players } = this.scope;
    const { exact } = this.deps;
    const id = picture.clip;
    const p = players.get(id);
    if (!exact.usable(p)) return this.displayed(p, picture);
    return Promise.resolve(exact.grab(id, p, { picture })).then(
      (r: unknown) => {
        const grab = isRec(r) ? r : null;
        if (grab && grab['png']) {
          const { frame } = picture;
          return { clipId: id, frame, width: grab['w'], height: grab['h'], mimeType: 'image/png', data: grab['png'] };
        }
        if (!grab || this.scope.disposed || players.get(id) !== p) return null;
        return this.displayed(p, picture);
      },
      () => null,
    );
  }

  /** The display pixels, while they still show `picture` and are not a quick still of it. */
  private displayed(p: PageDecoder | undefined, picture: PictureProvenance): unknown {
    const now = committedOf(p);
    if (!now || now.quality === 'quick' || !samePicture(picture, now)) return null;
    return this.adapter.snapshot(picture.clip, picture.frame ?? undefined);
  }
}
