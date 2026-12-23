import type { Player } from '../playback/index';
import type { IPagePlatform } from '../session/contracts';
import type { PageSession } from '../session/PageSession';
import type { StartTarget } from '../session/StartTarget';
import type { PageRootMessage, WireClip } from '../session/VsCodePageWire';
import type { ClipCatalog } from './ClipCatalog';
import { applySessionState, descriptorOf } from './clipSpecs';
import type { DecoderRoster } from './DecoderRoster';
import { deliverToDecoder, isDecoderType, keyOf } from './decoderRoutes';
import type { ExactFrames } from './ExactFrames';
import type { OpeningOverlay } from './OpeningOverlay';
import type { PageScope } from './PageScope';
import type { AudioTracks, ClipSpec, PageConfig, RawMessage, Session } from './types';
import { isRec } from '../wire/schema';

const messageOf = (err: unknown): unknown => (isRec(err) && err['message']) || err;

/** The session state the host last sent: the clips, capture and the limit. */
export interface SessionSnapshot {
  readonly ids: string[];
  readonly capture: boolean;
  readonly maxVideos: number | null;
}

export interface HostRouterDeps {
  readonly cfg: PageConfig;
  readonly sessionApi: Session;
  readonly platform: IPagePlatform;
  readonly session: PageSession;
  readonly catalog: ClipCatalog;
  readonly exact: ExactFrames;
  readonly roster: DecoderRoster;
  readonly overlay: OpeningOverlay;
  readonly start: StartTarget;
  readonly audioTracks: AudioTracks;
  readonly playback: Player;
  /** False when no decoder can be made: the overlay has nothing to wait for. */
  readonly makesDecoders: boolean;
  scheduleTick(): void;
}

/**
 * Each host message to where it goes: the page root's own (session state, open, libav, frames, exact frames,
 * streams), the decoders', then the platform, the session and the view.
 */
export class HostRouter {
  private sessionNow: SessionSnapshot | null = null;

  constructor(
    private readonly scope: PageScope,
    private readonly deps: HostRouterDeps,
  ) {}

  /** The session state the host last sent, or null before it sent one. */
  get snapshot(): SessionSnapshot | null {
    return this.sessionNow;
  }

  route(msg: unknown): void {
    const { scope, deps } = this;
    if (scope.disposed || !isRec(msg) || typeof msg['type'] !== 'string') return;
    const m = msg as RawMessage;
    if (deps.sessionApi.isPageRootType(m.type)) {
      const root = deps.sessionApi.pageRootMessageOf(m);
      if (root) this.onRootMessage(root);
      return;
    }
    if (isDecoderType(m.type)) {
      this.routeDecoder(m);
      return;
    }
    const tile = deps.sessionApi.tileMessageOf(m);
    if (tile && tile.type !== 'removeVideo') {
      const id = tile.event.clip.id;
      if (!(tile.type === 'replaceTile' && deps.catalog.replaceJoined(tile.event.oldId, id))) deps.catalog.join(id);
      deps.catalog.add({ ...m, clipId: id });
      deps.roster.ensure(id);
    }
    const ui = scope.view$();
    deps.sessionApi.routeHostMessage(m, { platform: deps.platform, session: deps.session, view: ui });
    // A message the controller declined (a duplicate, a full view) must leave no decoder behind.
    deps.roster.sync(ui.getState());
  }

  private onRootMessage(r: PageRootMessage): void {
    switch (r.type) {
      case 'sessionState':
        this.onSessionState(r);
        return;
      case 'open':
        this.onOpen(r.clips);
        return;
      case 'libav':
        this.onLibav(r);
        return;
      case 'frame':
        this.onFrame(r);
        return;
      // The tile's own decoder reads these as they came, checked: the reply's own keys, the variants the decoder kept.
      case 'exactFrame':
        this.routeDecoder({ ...r.reply, type: 'exactFrame' });
        return;
      case 'stream':
        this.onStream(r);
        return;
      default: {
        const never: never = r;
        return never;
      }
    }
  }

  private routeDecoder(m: RawMessage): void {
    const { scope, deps } = this;
    const { players } = scope;
    const key = keyOf(m);
    let ids: unknown[] = [];
    if (key !== null) ids = [key];
    else if (m.type === 'resize' && Array.isArray(m['tiles'])) {
      const shown = scope.view ? scope.tab().tiles : [];
      ids = (m['tiles'] as unknown[]).map((i) => (typeof i === 'number' ? shown[i] : i));
    } else if (players.size === 1) ids = [...players.keys()];
    else if (m.type === 'exactFrame' && deps.exact.only() !== null) ids = [deps.exact.only()];
    for (const id of ids) {
      const p = typeof id === 'string' ? players.get(id) : undefined;
      if (m.type === 'exactFrame' && !(p && typeof p.onExactFrame === 'function')) {
        const ex = typeof id === 'string' ? deps.exact.requester(id) : undefined;
        if (ex)
          ex.onReply({ ...m, page: deps.cfg.page }).then(
            () => deps.scheduleTick(),
            () => {},
          );
        continue;
      }
      if (!p) continue;
      const msg = m.type === 'thumb' ? { ...m, page: deps.cfg.page } : m;
      try {
        deliverToDecoder(p, msg);
      } catch (err) {
        scope.log(`${m.type}: ${messageOf(err)}`);
      }
    }
  }

  private onStream(r: Extract<PageRootMessage, { type: 'stream' }>): void {
    const { scope, deps } = this;
    const { streams, specs } = deps.catalog;
    const { quality } = r;
    const id = r.key ?? (scope.players.size === 1 ? [...scope.players.keys()][0] : undefined);
    if (id !== undefined && specs.has(id)) {
      if (quality) streams.set(id, { ...quality, pick: quality.pick ?? 'auto' });
      else streams.delete(id);
      if (scope.view) {
        scope.view.render();
        deps.audioTracks.refreshPanels();
      }
    }
    this.routeDecoder({
      type: 'stream',
      ...(id !== undefined ? { clipId: id } : {}),
      ...(quality ? { quality } : {}),
    });
  }

  private lifecycleClip(key: string | null, index: number | null): string | null {
    const { scope, deps } = this;
    if (key !== null) return deps.catalog.specs.has(key) || scope.players.has(key) ? key : null;
    const tiles = scope.view ? scope.tab().tiles : [...deps.catalog.specs.keys()];
    if (index !== null) {
      const id = tiles[index];
      if (typeof id === 'string') return id;
    }
    return tiles.length === 1 ? (tiles[0] ?? null) : null;
  }

  private onFrame(r: Extract<PageRootMessage, { type: 'frame' }>): void {
    const id = this.lifecycleClip(r.key, null);
    if (id === null) {
      this.scope.log('frame: no clip for it');
      return;
    }
    const p = this.scope.players.get(id);
    if (p && typeof p.onFrame === 'function') p.onFrame(r.index, r.data, r.req ?? undefined);
    this.deps.scheduleTick();
  }

  private onLibav(r: Extract<PageRootMessage, { type: 'libav' }>): void {
    const id = this.lifecycleClip(r.key, r.index);
    if (id === null) {
      this.scope.log('libav: no clip for it');
      return;
    }
    const { catalog } = this.deps;
    const meta = r.meta;
    catalog.openWith.set(id, meta ? { meta } : {});
    const spec = catalog.specs.get(id);
    if (spec && meta) {
      const patch: ClipSpec = { ...spec };
      if (typeof meta['native'] === 'boolean') patch['native'] = meta['native'];
      if (meta['live'] !== undefined) patch['live'] = !!meta['live'];
      if (meta['url']) {
        patch['sourceKind'] = 'url';
        patch['kind'] = 'url';
      }
      if (typeof meta['host'] === 'string' && meta['host']) patch['host'] = meta['host'];
      catalog.update(id, patch);
    }
    this.deps.roster.restart(id);
  }

  private onOpen(clips: readonly WireClip[]): void {
    const { scope, deps } = this;
    for (const c of clips) deps.catalog.add({ clipId: c.clipId, clip: c.clip });
    scope.opened = true;
    deps.roster.sync(scope.view$().getState());
    if (!deps.makesDecoders || [...scope.players.values()].some((p) => deps.roster.isReady(p)))
      deps.overlay.markReady();
    deps.playback.reset();
  }

  private onSessionState(m: Extract<PageRootMessage, { type: 'sessionState' }>): void {
    const { scope, deps } = this;
    const ids = [...m.ids];
    for (const c of m.clips)
      deps.catalog.add({ clipId: c.clipId, label: c.label ?? undefined, clip: descriptorOf(c.clip) });
    const maxVideos = m.maxVideos ?? undefined;
    const capture = m.capture ?? undefined;
    this.sessionNow = { ids, capture: !!capture, maxVideos: maxVideos === undefined ? null : maxVideos };
    const ui = scope.view$();
    const ws = ui.getState();
    const next = applySessionState(ws, ids, { capture, maxVideos });
    // setState before onOpen: no decoder starts for a clip the session dropped.
    scope.opened = true;
    if (next !== ws) ui.setState(next);
    deps.start.offer(m.start);
    this.onOpen([]);
  }
}
