import type { CommitKind, TabIntent } from '../playback/index';
import { offsetSeconds } from '../playback/timeline';
import type {
  ClipId,
  EndReason,
  PictureTransform,
  SessionCommand,
  TileMessage,
  TileOffset as SessionOffset,
} from '../session/contracts';
import type { PageSession } from '../session/PageSession';
import { fpsOr } from '../playback/frameRate';
import type { AbLoop, EndInfo, PageEngine, Playback, Session, WorkspaceState } from './types';
import { WorkspaceModel as S, type Offset, type WorkTab } from './WorkspaceModel';

export type { WorkTab } from './WorkspaceModel';

type ClipFacts = {
  readonly name?: string;
  readonly fps?: number;
  readonly frames?: number;
  readonly duration?: number;
  readonly width?: number;
  readonly height?: number;
  readonly hasAudio?: boolean;
  readonly codec?: string;
};

interface ClipInput {
  readonly id: string;
  readonly name: string;
  readonly fps: number;
  readonly frames: number;
  readonly duration: number;
  readonly width: number;
  readonly height: number;
  readonly hasAudio: boolean;
  readonly codec: string;
}

export interface WorkspaceBridgeDeps {
  readonly session: PageSession;
  readonly sessionApi: Session;
  readonly transport: Playback['transport'];
  readonly engine: PageEngine;
  readonly ab: AbLoop;
  readonly initial: WorkspaceState;
  /** The tab's prefs the session adopts at the first seed. */
  readonly prefs: { readonly rate: number; readonly volume: number; readonly muted: boolean; readonly onEnd: string };
  onIntent(tab: TabIntent, commit: number, kind: CommitKind): void;
  /** Paused, `k` pictures from the one the playback core shows or is landing on; the session hears where it lands. */
  step(k: number): void;
  /** After every landing: the page's own work (the old view's render). */
  rendered(): void;
  /** The clock tile's size in CSS px, which the picture is laid out in; null before it shows. */
  viewport(): { readonly w: number; readonly h: number } | null;
  toast(text: string): void;
  /** What decideEnd needs of the page: hidden, and whether a folder plays next. */
  endFacts(clipId: string): { readonly hidden: boolean; readonly inFolder: boolean };
}

type RunOptions = { readonly as?: Exclude<CommitKind, 'retime'>; readonly kind?: CommitKind };

const pos = (v: unknown): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/**
 * The page's workspace (WorkspaceModel) kept in step with the page session, standalone (ADR 0005): the session
 * is the truth the Svelte player drives; the bridge mirrors it into the tab the decoders, tools and probes read, and
 * commits each change of it to the playback core.
 */
export class WorkspaceBridge {
  private ws: WorkspaceState;
  private seeding = false;
  private adopted = false;
  private pageReady = false;
  private depth = 0;
  private sessionKey = '';
  private mirroredKey = '';
  private fedClock = '';
  private readonly fedClips = new Map<string, string>();
  private readonly abPts = new Map<number, { pts: number; synthetic: boolean }>();
  readonly abTileMarks = new Map<number, Record<string, { rel: number; synthetic: boolean } | null>>();
  private commitNumber = 0;
  private committed: WorkspaceState | null = null;
  private disposed = false;
  private readonly stops: (() => void)[] = [];

  constructor(private readonly d: WorkspaceBridgeDeps) {
    this.ws = d.initial;
    const { session } = d;
    this.stops.push(
      session.watchPlan(() => {
        if (!this.depth && !this.seeding && !this.disposed) this.land();
      }),
    );
    const later = (): void => {
      if (!this.depth) this.land();
    };
    this.stops.push(
      session.layout.subscribe(later),
      session.transport.subscribe(later),
      session.chrome.subscribe(later),
    );
    this.seed();
    this.pageReady = true;
    this.depth++;
    try {
      this.adoptCompare();
      this.mirror();
    } finally {
      this.depth--;
    }
    session.take();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const stop of this.stops.splice(0).reverse()) stop();
  }

  getState(): WorkspaceState {
    return this.ws;
  }

  tab(): WorkTab {
    return S.getTab(this.ws);
  }

  fps(): number {
    return fpsOr(this.tab().fps);
  }

  clipFps(id: string): number {
    return pos(this.clip(id).fps) || this.fps();
  }

  /** The clock tile, else the first. */
  clockOf(t: WorkTab = this.tab()): string | undefined {
    return t.clockId && t.tiles.includes(t.clockId) ? t.clockId : t.tiles[0];
  }

  offsetSecOf(t: WorkTab, id: string): number {
    return offsetSeconds(S.getOffset(t, id), this.clipFps(id));
  }

  /** Session commands in one landing. */
  run(cmds: readonly SessionCommand[], o: RunOptions = {}): void {
    this.inSession(() => {
      for (const c of cmds) this.d.session.execute(c);
    }, o);
  }

  inSession(fn: () => void, o: RunOptions = {}): void {
    this.depth++;
    try {
      this.feedClock();
      if (o.as) this.d.session.expect(o.as);
      fn();
      if (this.depth === 1) this.feedTiles();
    } finally {
      this.depth--;
    }
    if (this.depth === 0) this.land(o.kind);
  }

  /** The page moved the workspace (autoplay, a decoder's end): the session hears the difference. */
  setState(next: WorkspaceState, kind: 'presentation' | 'prefs' = 'prefs'): void {
    this.ws = next;
    if (this.compareKey(this.tab()) !== this.sessionKey) {
      this.seed();
      this.render(kind);
      return;
    }
    const t = this.tab();
    const { session } = this.d;
    this.inSession(
      () => {
        const T = session.transport.peek();
        if (t.frame !== T.frame) {
          if (kind === 'presentation')
            session.handlePlaybackEvent({ type: 'frame', clipId: T.clockId || t.tiles[0] || '', frame: t.frame });
          else session.execute({ type: 'seekFrame', frame: t.frame });
        }
        if (t.playing !== T.playing) session.execute({ type: t.playing ? 'play' : 'pause' });
      },
      { as: kind, kind },
    );
  }

  syncClockMeta(): void {
    const before = this.ws;
    this.syncClock(null);
    this.inSession(
      () => {
        for (const id of this.tab().tiles)
          this.d.session.handlePlaybackEvent({ type: 'clipInfo', clip: this.clipInput(id) });
      },
      this.ws !== before ? { kind: 'retime' } : {},
    );
  }

  onAudioBlocked(clipId: string, blocked: boolean): void {
    this.d.session.handlePlaybackEvent({ type: 'audioBlocked', clipId, blocked });
  }

  setLoading(ids: readonly string[], now: number, previewed: readonly string[] = []): void {
    this.inSession(() =>
      this.d.session.handlePlaybackEvent({
        type: 'waiting',
        clipIds: ids.slice(),
        at: now,
        previewed: previewed.slice(),
      }),
    );
  }

  decoderFrame(frame: number): void {
    if (this.disposed || !Number.isFinite(frame)) return;
    const t = this.tab();
    this.inSession(() =>
      this.d.session.handlePlaybackEvent({ type: 'frame', clipId: t.clockId || t.tiles[0] || '', frame }),
    );
  }

  /** The session's decision on the clock decoder's end: 'none' when nothing new was decided. */
  decoderEnded(o: EndInfo & { reason?: EndReason } = {}): string {
    if (this.disposed) return 'none';
    const t = this.tab();
    const clipId = t.clockId || t.tiles[0] || '';
    const { session } = this.d;
    const before = session.transport.peek().end;
    this.inSession(() => {
      session.handlePlaybackEvent({
        type: 'ended',
        clipId,
        natural: o.natural ?? true,
        reason: this.d.transport.reportedReason(o),
        frame: t.frame,
        ...this.d.endFacts(clipId),
      });
      const end = session.transport.peek().end;
      // A seek even onto the frame it is at: the decoder restarts.
      session.expect(end && (end.action === 'range' || end.action === 'loop') ? 'restart' : 'presentation');
    });
    const end = session.transport.peek().end;
    return !end || end === before ? 'none' : end.action;
  }

  /** A Compare tile message: a tab switch is the bridge's; the session hears the rest. */
  onTileMessage(msg: TileMessage): void {
    if (this.disposed) return;
    const r = this.d.sessionApi.applyTileMessage(S, this.ws, msg, (id) => this.d.engine.getClip(id));
    if (S.getTab(r.state).id !== this.tab().id) {
      const prev = this.tab();
      this.ws = r.state;
      this.syncClock(prev);
      this.seed();
      this.render();
      if (r.toast) this.d.toast(r.toast);
      return;
    }
    this.inSession(() => {
      this.d.session.handleHostEvent(msg.event);
    });
  }

  /** A or B at the pictures on screen (their own timestamps), not at the clock's slot; null toggles the next. */
  markAb(which: 'a' | 'b' | null, reset = false): void {
    const t = this.tab();
    const cap = this.captureMark(t);
    const pts = cap ? cap.pts : t.frame / this.fps();
    this.abPts.set(t.frame, { pts, synthetic: cap ? cap.synthetic : false });
    if (cap) this.abTileMarks.set(pts, cap.tiles);
    const v = this.d.session.transport.peek().ab;
    const end = which || (!v.a ? 'a' : !v.b ? 'b' : null);
    this.run(
      [end ? (which && reset ? { type: 'setAbMark', end } : { type: 'toggleAbMark', end }) : { type: 'clearAb' }],
      { kind: 'prefs' },
    );
  }

  setMarkAt(which: 'a' | 'b', frame: number): void {
    this.abPts.set(frame, { pts: frame / this.fps(), synthetic: false });
    this.run([{ type: 'setAbMark', end: which, frame }], { kind: 'prefs' });
  }

  /** One range per Compare tile, or null outside Compare. */
  clipRanges(): ReturnType<Session['compareClipRanges']> | null {
    const t = this.tab();
    const { ab } = this.d;
    const span = ab.presentationRange();
    if (t.tiles.length < 2 || !span || ab.aPts === null || ab.bPts === null) return null;
    const atA = this.abTileMarks.get(ab.aPts) || {};
    const atB = this.abTileMarks.get(ab.bPts) || {};
    const lo = ab.aPts <= ab.bPts;
    return this.d.sessionApi.compareClipRanges({
      a: span.a,
      b: span.b,
      synthetic: !!span.native,
      clockId: this.clockOf(t),
      tiles: t.tiles.map((id) => {
        const m = this.markOf(id);
        return {
          clipId: id,
          offset: this.offsetSecOf(t, id),
          fps: this.clipFps(id),
          synthetic: !!m?.synthetic,
          atA: (lo ? atA : atB)[id] || null,
          atB: (lo ? atB : atA)[id] || null,
        };
      }),
    });
  }

  private clip(id: string): ClipFacts {
    return (this.d.engine.getClip(id) || {}) as ClipFacts;
  }

  private markOf(id: string): { shownRel: number; markRel: number; synthetic: boolean; fps: number } | null {
    const read = this.d.engine['markOf'];
    return typeof read === 'function' ? (read(id) as ReturnType<WorkspaceBridge['markOf']>) : null;
  }

  private captureMark(t: WorkTab) {
    if (typeof this.d.engine['markOf'] !== 'function') return null;
    const clockId = this.clockOf(t);
    if (!clockId) return null;
    return this.d.sessionApi.captureAbMark({
      clockId,
      tiles: t.tiles.map((id) => ({
        clipId: id,
        offset: this.offsetSecOf(t, id),
        fps: this.clipFps(id),
        mark: this.markOf(id),
      })),
    });
  }

  /** 0 = not known yet. */
  clipInput(id: string): ClipInput {
    const c = this.clip(id);
    const nat = typeof this.d.engine.naturalSize === 'function' ? this.d.engine.naturalSize(id) : null;
    return {
      id,
      name: String(c.name || id),
      fps: pos(c.fps),
      frames: pos(c.frames),
      duration: pos(c.duration),
      width: pos(nat && nat.width) || pos(c.width),
      height: pos(nat && nat.height) || pos(c.height),
      hasAudio: c.hasAudio !== false,
      codec: typeof c.codec === 'string' ? c.codec : '',
    };
  }

  private notifyIntent(kind: CommitKind = 'change'): void {
    if (this.disposed || (kind === 'change' && this.ws === this.committed)) return;
    this.committed = this.ws;
    this.d.onIntent(this.tab(), ++this.commitNumber, kind);
  }

  private render(kind?: CommitKind): void {
    if (this.disposed) return;
    this.notifyIntent(kind);
    this.d.rendered();
  }

  private compareKey(t: WorkTab): string {
    return JSON.stringify([
      t.id,
      t.tiles,
      !!t.capture,
      t.layout,
      t.spotlightId,
      t.dock,
      t.heroRatio,
      t.split,
      t.tiles.map((id) => S.getOffset(t, id)),
      t.clockId,
      t.soundId,
      t.statsOpen,
      t.removeConfirmId,
      t.syncMode,
      t.maxVideos,
    ]);
  }

  /** Not a seek: the transport keeps its time. Same clock: the tab's numbers stay (the host may know them better). */
  private syncClock(prev: WorkTab | null): void {
    const t = this.tab();
    if (!t.clockId) return;
    const c = this.clip(t.clockId);
    const meta: { fps?: number; frames?: number } = {};
    if (Number(c.fps) > 0) meta.fps = Number(c.fps);
    if (Number(c.frames) >= 1) meta.frames = Math.floor(Number(c.frames));
    if (prev && prev.id === t.id && prev.clockId === t.clockId) return;
    const stale =
      (meta.fps !== undefined && meta.fps !== t.fps) || (meta.frames !== undefined && meta.frames !== t.maxFrame + 1);
    if (!prev && !stale) return;
    this.ws = S.syncClockMeta(this.ws, meta as { fps: number; frames: number });
  }

  private feedClock(): void {
    const t = this.tab();
    if (!t.clockId || this.seeding) return;
    const nat = this.clipInput(t.clockId);
    const key = `${t.clockId}|${this.fps()}|${t.maxFrame}|${nat.width}|${nat.height}`;
    if (key === this.fedClock) return;
    this.fedClock = key;
    this.d.session.handlePlaybackEvent({
      type: 'clipInfo',
      clip: { id: t.clockId, fps: this.fps(), frames: t.maxFrame + 1, width: nat.width, height: nat.height },
    });
  }

  private feedTiles(): void {
    const tiles = this.d.session.layout.peek().tiles;
    // A video that left and comes back is a new clip to the session.
    for (const id of [...this.fedClips.keys()]) if (!tiles.some((x) => x.clipId === id)) this.fedClips.delete(id);
    for (const x of tiles) {
      const c = this.clipInput(x.clipId);
      const key = JSON.stringify(c);
      if (this.fedClips.get(x.clipId) === key) continue;
      this.fedClips.set(x.clipId, key);
      if (c.fps || c.frames || c.width) this.d.session.handlePlaybackEvent({ type: 'clipInfo', clip: c });
    }
  }

  private mirrorAb(v: ReturnType<PageSession['transport']['peek']>['ab']): void {
    const { ab } = this.d;
    const set = (end: 'a' | 'b', m: { frame: number; time: number }): void => {
      const p = this.abPts.get(m.frame);
      ab.reset(end, m.time, m.frame, p ? p.pts : m.time, p ? p.synthetic : false);
    };
    ab.clear();
    if (v.a) set('a', v.a);
    if (v.b) set('b', v.b);
    for (const f of [...this.abPts.keys()]) if (f !== v.a?.frame && f !== v.b?.frame) this.abPts.delete(f);
    for (const k of [...this.abTileMarks.keys()]) if (k !== ab.aPts && k !== ab.bPts) this.abTileMarks.delete(k);
  }

  /** The session's clock, play state, picture and range into the tab; the Svelte stage pans the picture itself. */
  private mirror(): boolean {
    const { session } = this.d;
    const T = session.transport.peek();
    const P = session.layout.peek().picture;
    const vp = this.d.viewport();
    const key = JSON.stringify([
      T.clockId,
      T.playing,
      T.frame,
      T.rate,
      T.volume,
      T.muted,
      T.audioBlocked,
      T.onEnd,
      T.ab,
      P,
      vp ? [Math.round(vp.w), Math.round(vp.h)] : null,
    ]);
    if (key === this.mirroredKey) return false;
    this.mirroredKey = key;
    if (T.clockId !== null) {
      if (this.tab().playing !== T.playing) this.ws = S.togglePlay(this.ws);
      if (this.tab().frame !== T.frame) this.ws = S.seekFrame(this.ws, T.frame);
    }
    if (this.tab().picMode !== P.mode) this.ws = S.setPicMode(this.ws, P.mode);
    const pan = this.panOf(P, vp);
    if (this.tab().zoom !== P.zoom || this.tab().panX !== pan.x || this.tab().panY !== pan.y)
      this.ws = S.setZoom(this.ws, P.zoom, pan.x, pan.y);
    this.mirrorAb(T.ab);
    return true;
  }

  /** The session pans by the picture's centre (0..1); the tab, and the bitmap subtitles drawn from it, by px from the middle. */
  private panOf(
    P: { mode: string; zoom: number; cx: number; cy: number },
    vp: { w: number; h: number } | null,
  ): { x: number; y: number } {
    const id = this.clockOf();
    const rectOf = this.d.engine['pictureRect'];
    if (!id || !vp || !(vp.w > 0 && vp.h > 0) || typeof rectOf !== 'function') return { x: 0, y: 0 };
    const r = rectOf(id, vp.w, vp.h, P.mode, P.zoom, 0, 0) as { w: number; h: number } | null;
    if (!r || !(r.w > 0 && r.h > 0)) return { x: 0, y: 0 };
    return { x: (0.5 - P.cx) * r.w, y: (0.5 - P.cy) * r.h };
  }

  /** The tile resized: the same centre is a different px offset. */
  syncPan(): boolean {
    if (this.disposed || this.seeding || !this.pageReady) return false;
    const before = this.ws;
    this.mirroredKey = '';
    this.mirror();
    return this.ws !== before;
  }

  private adoptCompare(): boolean {
    const { session } = this.d;
    const L = session.layout.peek();
    if (L.mode === 'empty') return false;
    const prev = this.tab();
    const offsets: Record<string, Offset> = {};
    for (const x of L.tiles) offsets[x.clipId] = { unit: x.offset.unit, v: x.offset.value };
    const confirm = L.tiles.find((x) => x.removeConfirm);
    const next: WorkTab = {
      ...prev,
      tiles: L.tiles.map((x) => x.clipId),
      capture: session.chrome.peek().capture,
      layout: L.layout,
      spotlightId: L.spotlightId,
      dock: L.dock,
      heroRatio: L.heroRatio,
      split: L.split,
      offsets,
      clockId: L.clockId,
      soundId: L.soundId,
      statsOpen: L.tiles.filter((x) => x.statsOpen).map((x) => x.clipId),
      removeConfirmId: confirm ? confirm.clipId : null,
      syncMode: L.syncMode,
      maxVideos: L.maxVideos,
    };
    const key = this.compareKey(next);
    this.sessionKey = key;
    if (key === this.compareKey(prev)) return false;
    this.ws = { ...this.ws, tabs: this.ws.tabs.map((x) => (x.id === prev.id ? next : x)) };
    this.syncClock(prev);
    return true;
  }

  private land(kind?: CommitKind): void {
    if (this.seeding || this.disposed || !this.pageReady) return;
    const before = this.ws;
    let compared = false;
    let mirrored = false;
    this.depth++;
    try {
      compared = this.adoptCompare();
      // The session hears a new clock's rate and length first: they may move the position.
      this.feedClock();
      mirrored = this.mirror();
    } finally {
      this.depth--;
    }
    const intent = this.d.session.take();
    const k = intent?.kind || kind || (compared ? 'change' : this.ws !== before ? 'presentation' : undefined);
    if (k || mirrored || compared) this.render(k);
    for (const frames of intent?.steps ?? []) if (!this.disposed) this.d.step(frames);
  }

  private seed(): void {
    const t = this.tab();
    const { session } = this.d;
    const offsets: Record<ClipId, SessionOffset> = {};
    for (const id of t.tiles) {
      const off = S.getOffset(t, id);
      offsets[id] = { unit: off.unit === 'ms' ? 'ms' : 'frames', value: off.v };
    }
    const P = session.layout.peek().picture;
    // The first seed takes the tab's picture; a later one keeps what the session shows.
    const picture: PictureTransform = this.adopted
      ? { mode: P.mode, zoom: P.zoom, cx: P.cx, cy: P.cy }
      : { mode: t.picMode as PictureTransform['mode'], zoom: t.zoom, cx: 0.5, cy: 0.5 };
    const T = session.transport.peek();
    this.seeding = true;
    try {
      session.adoptTab({
        clips: t.tiles.map((id) => this.clipInput(id)),
        capture: !!t.capture,
        maxVideos: t.maxVideos,
        offsets,
        statsOpen: t.statsOpen.slice(),
        clockId: t.clockId ?? null,
        soundId: t.soundId,
        layout: t.layout as never,
        spotlightId: t.spotlightId,
        dock: t.dock as never,
        heroRatio: t.heroRatio,
        split: t.split,
        syncMode: !!t.syncMode,
        removeConfirmId: t.removeConfirmId,
        prefs: this.adopted
          ? { rate: T.rate, volume: T.volume, muted: T.muted }
          : {
              rate: this.d.prefs.rate,
              volume: this.d.prefs.volume,
              muted: this.d.prefs.muted,
              onEnd: this.d.prefs.onEnd as never,
            },
        clock: t.clockId ? { fps: this.fps(), frames: t.maxFrame + 1 } : null,
        frame: t.frame,
        playing: t.playing,
        viewport: null,
        picture,
      });
      this.adopted = true;
    } finally {
      this.seeding = false;
    }
    this.fedClock = '';
    this.mirroredKey = '';
    this.fedClips.clear();
    this.depth++;
    try {
      this.feedTiles();
      this.adoptCompare();
      this.feedClock();
      this.mirror();
    } finally {
      this.depth--;
    }
    session.take();
  }
}
