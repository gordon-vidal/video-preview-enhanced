import type { Player, TabIntent } from '../playback/index';
import { factsOf } from '../playback/decoder-port';
import { offsetFrames } from '../playback/timeline';
import type { PageSession } from '../session/PageSession';
import { fpsOr } from '../playback/frameRate';
import type { ClipCatalog } from './ClipCatalog';
import type { PageScope } from './PageScope';
import type {
  ClipSpec,
  EngineAdapterApi,
  PageAdapter,
  PageEngine,
  Playback,
  TabState,
  TileOffset,
  ViewPrefs,
} from './types';
import { WorkspaceModel as S } from './WorkspaceModel';

export interface TabReadingsDeps {
  readonly api: Playback;
  readonly catalog: ClipCatalog;
  readonly engine: PageEngine;
  readonly engineApi: EngineAdapterApi;
  /** Undefined while the page is still being made. */
  session(): PageSession | undefined;
  playback(): Player;
}

/** What the page reads of its tab, the view's settings and the clips: frames, rates, loops, offsets and lengths. */
export class TabReadings {
  constructor(
    private readonly scope: PageScope,
    private readonly deps: TabReadingsDeps,
  ) {}

  private get adapter(): PageAdapter {
    return this.deps.catalog.adapter;
  }

  /** The frame a tile shows now: the realised playback's, else the engine's mapping of the clock frame. */
  shownFrame(id: string): number {
    const st = this.deps.playback().state();
    if (id in st.outOfRange) return st.shown[id] ?? st.target[id] ?? 0;
    const t = this.scope.tab();
    const s = this.adapter.shownFrame(id, t.frame, this.offsetOf(t, id), t.fps);
    return s && s.frame !== null && s.frame !== undefined ? s.frame : t.frame;
  }

  shownSeconds(id: string, frame: number | undefined): number {
    const p = this.scope.players.get(id);
    let t = NaN;
    try {
      t = p && typeof p.currentTime === 'function' ? Number(p.currentTime()) : NaN;
    } catch {
      t = NaN;
    }
    if (Number.isFinite(t)) return t;
    const c = this.deps.engine.getClip(id);
    const f = frame !== undefined ? frame : p ? factsOf(p).frame : 0;
    return c && c.fps > 0 ? (Number(f) || 0) / c.fps : 0;
  }

  manyTiles(): boolean {
    return this.scope.view ? this.scope.tab().tiles.length >= 2 : this.deps.catalog.specs.size >= 2;
  }

  nameOf(id: string): string {
    return (this.deps.catalog.specs.get(id) || { name: undefined }).name || id;
  }

  rateNow(): number {
    return Number(this.prefsNow()?.rate) || 1;
  }

  prefsNow(): ViewPrefs | null {
    const ui = this.scope.view;
    return ui ? ui.getPrefs() : null;
  }

  loopPref(pr: ViewPrefs | null): boolean {
    return !!pr && (pr.onEnd !== undefined ? pr.onEnd === 'loop' : !!pr.loop);
  }

  effectiveLoop(t: TabIntent | null): boolean {
    const abSet = Boolean(this.sessionAbRange() || this.prefsNow()?.abSet);
    return this.deps.api.transport.decoderLoop(t?.tiles?.length ?? 1, this.loopPref(this.prefsNow()) && !abSet);
  }

  /** The A–B range the clock repeats, or null when the marks set none (no B after A). */
  abRangeOf(t: TabIntent | null) {
    const { timeline } = this.deps.api;
    const abRange = this.sessionAbRange() ?? this.prefsNow()?.abRange;
    if (!abRange) return null;
    const start = abRange.a ?? 0;
    const end = abRange.b ?? this.durationOf(t);
    return end > start ? { start: timeline.timelineSec(start), end: timeline.timelineSec(end) } : null;
  }

  loopRangeOf(t: TabIntent | null) {
    const ab = this.abRangeOf(t);
    if (ab) return ab;
    const { timeline } = this.deps.api;
    const dur = this.durationOf(t);
    if (this.loopPref(this.prefsNow()) && dur > 0)
      return { start: timeline.timelineSec(0), end: timeline.timelineSec(dur) };
    return null;
  }

  private durationOf(t: TabIntent | null): number {
    return t && t.maxFrame > 0 ? t.maxFrame / fpsOr(t.fps) : 0;
  }

  offsetOf(t: TabIntent, id: string): TileOffset {
    return S.getOffset(t as TabState, id);
  }

  clockIdOf(t: TabIntent): string | null {
    return this.deps.api.sync.clockIdOf(t.tiles, t.clockId) ?? null;
  }

  /** The enlarged tile in Spotlight, else null. */
  spotlightIdOf(t: TabState): string | null {
    if (t.layout !== 'spotlight' || t.tiles.length < 2) return null;
    return t.spotlightId && t.tiles.includes(t.spotlightId) ? t.spotlightId : (t.tiles[0] ?? null);
  }

  sharedFrameOf(t: TabIntent, id: string, frame: number): number {
    const off = this.offsetOf(t, id);
    const adapter = this.adapter;
    if (typeof adapter.clockFrameFromDecoder === 'function')
      return adapter.clockFrameFromDecoder(id, frame, off, t.fps);
    const c = this.deps.engine.getClip(id);
    const fps = (c && c.fps) || fpsOr(t.fps);
    const { engineApi } = this.deps;
    if (engineApi && typeof engineApi.sharedFrameAt === 'function')
      return engineApi.sharedFrameAt(frame, fps, t.fps, off);
    return Math.round(frame) - Math.round(offsetFrames(off, fps));
  }

  targetOf(t: TabIntent, id: string, frame = t.frame): number | null {
    const s = this.adapter.shownFrame(id, frame, this.offsetOf(t, id), t.fps);
    return s && s.frame !== null && s.frame !== undefined ? s.frame : null;
  }

  /** A clip's length as far as it is known (0 when not): its spec, else its decoder. */
  // Not engine.getClip: it fills an unknown length with a made-up one (240 frames) that a resume would land in.
  knownLength(cid: string): { fps: number; frames: number; duration: number } {
    const spec: ClipSpec = this.deps.catalog.specs.get(cid) || { id: cid };
    const p = this.scope.players.get(cid);
    const pos = (v: unknown) => (Number(v) > 0 ? Number(v) : 0);
    const fps = pos(spec.fps) || pos(p && p.fps);
    const duration = pos(spec.duration);
    const frames =
      pos(spec.frames) || pos(p && factsOf(p).frames) || (duration && fps ? Math.round(duration * fps) : 0);
    return { fps, frames, duration };
  }

  private sessionAbRange(): { a: number | null; b: number | null } | null {
    const ab = this.deps.session()?.transport.peek().ab;
    if (!ab || (!ab.a && !ab.b)) return null;
    return { a: ab.a?.time ?? null, b: ab.b?.time ?? null };
  }
}
