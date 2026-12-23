import type { Player } from '../playback/index';
import type { ClipCatalog } from './ClipCatalog';
import type { ExactFrames } from './ExactFrames';
import type { OpeningOverlay } from './OpeningOverlay';
import type { PageScope } from './PageScope';
import type { PresentationHub } from './PresentationHub';
import type { StartupLog } from './StartupLog';
import type { SubtitleRouter } from './SubtitleRouter';
import type { TabReadings } from './TabReadings';
import type { TileBudgets } from './TileBudgets';
import type {
  ClipSpec,
  CreatePlayer,
  PageDecoder,
  PageEngine,
  PagePort,
  PageProbes,
  Playback,
  PlayerHooks,
  WorkspaceState,
} from './types';
import { factsOf } from '../playback/decoder-port';
import { bestEffort } from '../playback/best-effort';
import { isRec } from '../wire/schema';

const messageOf = (err: unknown): unknown => (isRec(err) && err['message']) || err;

export interface DecoderRosterDeps {
  readonly host: PagePort;
  readonly api: Playback;
  readonly catalog: ClipCatalog;
  readonly engine: PageEngine;
  readonly read: TabReadings;
  readonly overlay: OpeningOverlay;
  readonly startup: StartupLog;
  readonly exact: ExactFrames;
  readonly budgets: TileBudgets;
  readonly subtitles: SubtitleRouter;
  readonly presentations: PresentationHub;
  readonly createPlayer: CreatePlayer | null;
  playback(): Player;
  probes(): PageProbes;
  scheduleTick(): void;
  toast(text: unknown, ms?: unknown): void;
  syncBudgets(): void;
  /** The group waits for its tiles to start by itself. */
  aboutToPlay(): boolean;
  onTracks(id: string, pl: PageDecoder): void;
  /** Drops what the page kept of a tile's decoder (its shown count, its debug restore). */
  forget(id: string): void;
}

/** The page's decoders, one per clip a tab shows: started once the host opened, restarted, learnt from and disposed. */
export class DecoderRoster {
  constructor(
    private readonly scope: PageScope,
    private readonly deps: DecoderRosterDeps,
  ) {}

  /** Ready once its first picture is shown. */
  isReady(p: PageDecoder | undefined): boolean {
    return !!p && this.deps.api.presented(p);
  }

  /** Not before 'open': the host serves blocks only from then on. */
  ensure(id: string, replacing = false): PageDecoder | null {
    const { scope, deps } = this;
    const { players } = scope;
    const { createPlayer } = deps;
    if (players.has(id) || !scope.opened || scope.disposed || typeof createPlayer !== 'function') {
      return players.get(id) || null;
    }
    const spec = deps.catalog.specs.get(id) || { id };
    let port: PageDecoder | null = null;
    const current = () => !!port && players.get(id) === port;
    const hooks = this.hooksOf(id, current);
    try {
      // openWith is kept, not taken once: a reopened or restarted clip opens with the host's meta again.
      const p = createPlayer({ ...spec, ...(deps.catalog.openWith.get(id) || {}) }, deps.host, hooks);
      if (p) {
        port = p;
        players.set(id, p);
        // Before its first request: N soundtracks would take a slow link from the first pictures.
        if (!deps.engine.carriesSound(id)) p.setWantsAudio?.(false);
        if (replacing) deps.playback().restartTile(id, p);
        else deps.playback().addTile({ id }, p);
        deps.presentations.attach(id, p);
        if (typeof p === 'object') p.onSubCue = (c) => deps.subtitles.onCue(id, c);
        deps.probes().syncLumaCapture();
        deps.syncBudgets();
      }
      if (p && this.isReady(p)) deps.overlay.markReady();
      return p || null;
    } catch (err) {
      const msg = String(messageOf(err));
      scope.log(`decoder could not start for ${id}: ${msg}`);
      deps.overlay.show(id, 'The decoder failed to start.', msg);
      return null;
    }
  }

  dispose(id: string): void {
    this.deps.playback().removeTile(id);
    this.detach(id);
  }

  /** The decoder and what the page kept of it go; the playback core's tile (its target, its steps) stays. */
  private detach(id: string): void {
    const { scope, deps } = this;
    const p = scope.players.get(id);
    scope.players.delete(id);
    if (p && !scope.disposed) {
      scope.view?.onAudioBlocked(id, false);
      // A clip's message goes with its decoder: a session state that drops a broken clip leaves nothing over the next.
      deps.overlay.show(id, '');
    }
    deps.forget(id);
    deps.presentations.detach(id);
    deps.budgets.forget(id);
    deps.exact.invalidate(id);
    deps.subtitles.forgetCues(id);
    if (p) bestEffort(() => p.dispose?.());
    try {
      p?.engineHost?.dispose();
    } catch (err) {
      scope.log(`engine host ${id}: ${messageOf(err)}`);
    }
  }

  /** Every decoder, its errors gathered: the first one is thrown once all are gone. */
  disposeAll(): void {
    const errors: unknown[] = [];
    for (const id of [...this.scope.players.keys()]) {
      try {
        this.dispose(id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  }

  sync(ws: WorkspaceState): void {
    const { players } = this.scope;
    const { catalog } = this.deps;
    const wanted = new Set<string>();
    for (const t of ws.tabs) for (const id of t.tiles) wanted.add(id);
    for (const id of [...players.keys()]) if (!wanted.has(id)) this.dispose(id);
    for (const id of [...catalog.registered]) if (!wanted.has(id)) catalog.forget(id);
    for (const id of wanted) this.ensure(id);
  }

  restart(id: string): PageDecoder | null {
    const replacing = this.scope.players.has(id);
    this.detach(id);
    const p = this.ensure(id, replacing);
    if (!replacing) this.deps.playback().applyIntent();
    else if (!p) this.deps.playback().removeTile(id);
    return p;
  }

  private hooksOf(id: string, current: () => boolean): PlayerHooks {
    const { scope, deps } = this;
    const { read } = deps;
    return {
      clock: scope.clock,
      onAudioBlocked: (blocked) => {
        if (current()) scope.view?.onAudioBlocked(id, blocked);
      },
      onFrame: (f) => {
        if (current()) deps.playback().onFrame(id, f);
        deps.overlay.markReady();
        deps.startup.notePresented(id, f);
      },
      // media/engine.js says ready before a picture: the overlay waits for one (isReady).
      onReady: () => {
        if (this.isReady(scope.players.get(id))) deps.overlay.markReady();
        if (scope.view) scope.view.render();
        deps.scheduleTick();
      },
      onMeta: () => this.onMeta(id),
      onEnded: (info) => {
        if (current()) deps.playback().onEnded(id, info);
      },
      post: (m) => {
        if (!scope.disposed) deps.host.post(m);
      },
      log: (...a) => deps.startup.decoderLog(id, a),
      wake: () => deps.scheduleTick(),
      showMessage: (msg, hint) => deps.overlay.show(id, msg, hint),
      toast: (text, ms) => deps.toast(text, ms),
      getRate: () => read.rateNow(),
      getLoop: () => read.effectiveLoop(scope.tabNow()),
      getMuted: () => {
        const { soundSource, muted } = deps.engine.sound();
        return soundSource !== id || muted;
      },
      getVolume: () => deps.engine.sound().volume,
      onTracks: (pl) => deps.onTracks(id, pl),
      isClock: () => {
        const t = scope.tabNow();
        return !t || t.tiles.length < 2 || read.clockIdOf(t) === id;
      },
      isPriority: () => {
        const t = scope.tabNow();
        return !t || t.tiles.length < 2 || read.clockIdOf(t) === id || read.spotlightIdOf(t) === id;
      },
      tileCount: () => {
        const t = scope.tabNow();
        return t ? Math.max(1, t.tiles.length) : 1;
      },
      aboutToPlay: () => deps.aboutToPlay(),
    };
  }

  private onMeta(id: string): void {
    const { scope } = this;
    const { catalog } = this.deps;
    if (scope.disposed) return;
    const p = scope.players.get(id);
    const spec = catalog.specs.get(id);
    if (p && spec) {
      const meta = p.meta || {};
      const frames = factsOf(p).frames;
      const video = (p.info && p.info.video) || {};
      const learnt: Record<string, unknown> = {
        fps: Number(p.fps) > 0 ? Number(p.fps) : meta['fps'],
        frames: frames > 0 ? frames : meta['frames'],
        duration: meta['duration'],
        width: video.sourceWidth || video.width,
        height: video.sourceHeight || video.height,
        size: meta['size'],
      };
      const next: ClipSpec = { ...spec };
      for (const [k, v] of Object.entries(learnt)) if (!(Number(next[k]) > 0) && Number(v) > 0) next[k] = Number(v);
      // Decoder-measured rate and length win over the probe: a container header can lie (AVI: 600 fps for 30).
      if (Number(p.fps) > 0) next.fps = Number(p.fps);
      if (frames > 0) next.frames = frames;
      catalog.update(id, next);
    }
    const ui = scope.view;
    if (!ui) return;
    // Any tile, not just the clock: the session converts each tile's offset at that tile's own rate.
    ui.syncClockMeta();
    ui.render();
    this.deps.scheduleTick();
  }
}
