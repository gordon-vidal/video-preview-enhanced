import type { Clock } from './clock';
import {
  applyLoop, factsOf, type Decoder, type DecoderFacts, type DecoderPhase as Phase, type Gen, type Want,
} from './decoder-port';
import { ACK_TIMEOUT_MS, type OpRequest } from './operation-queue';
import * as syncApi from './sync';
import {
  HOLDING_TIMEOUT_MS, JoinTimings, MAX_PREROLL_ATTEMPTS, OPENING_TIMEOUT_MS, TilePlayback,
} from './tile-playback';
import * as timeline from './timeline';
import * as transport from './transport';

export interface TabIntent {
  readonly tiles: readonly string[];
  readonly clockId?: string | null;
  readonly frame: number;
  readonly maxFrame: number;
  readonly playing: boolean;
  readonly fps: number;
}

export type CommitKind = 'change' | 'presentation' | 'play' | 'restart' | 'prefs';
type Reconcile = { frame?: number; playing?: boolean; tick?: boolean; now?: number;
  record?: boolean; force?: boolean; seek?: boolean; ids?: readonly string[] };

export interface Options {
  clock: Clock;
  targetOf(tab: TabIntent, id: string, frame?: number): number | null;
  sharedFrameOf(tab: TabIntent, id: string, frame: number): number;
  offsetOf(tab: TabIntent, id: string): Parameters<typeof timeline.offsetSeconds>[0];
  rateNow(): number;
  effectiveLoop(tab: TabIntent): boolean;
  loopRangeOf?(tab: TabIntent): timeline.TimelineLoop | null;
  soundIdNow(): string | null;
  scheduleTick(): void;
  log(message: string): void;
  afterTileTick?(id: string, port: Decoder, shown: boolean): void;
  onRestored?(id: string, tab: TabIntent): void;
  timeouts?: {
    readonly openingMs?: number;
    readonly holdingMs?: number;
    readonly ackMs?: number;
    readonly maxPrerollAttempts?: number;
  };
}

export interface PlayerState {
  shown: Record<string, number | null>;
  phase: Phase;
  endReason?: transport.EndReason;
  landedGen: Record<string, number | null>;
  target: Record<string, number | null>;
  loading: string[];
  behind: string[];
  outOfRange: Record<string, boolean>;
  lagging: string | null;
  settled: boolean;
  busy: boolean;
  owesFrame: boolean;
}

type EndInfo = { natural?: boolean; stopped?: boolean; reason?: transport.EndReason };
interface Events {
  state: PlayerState;
  discontinuity: { id: string; target: number };
  ended: { id: string; info?: EndInfo };
  landed: { id: string; gen: number };
  intent: { frame: number; id: string };
  error: { id: string; error: unknown };
}

export const presented = (p: Decoder | undefined) => factsOf(p).presented;
const seekPending = (p: Decoder) => factsOf(p).pendingSeek;
const decoderBusy = (p: Decoder) => factsOf(p).busy;
const playingOf = (p: Decoder) => factsOf(p).playing;
const frameOf = (p: Decoder) => factsOf(p).frame;
const atEndOf = (f: DecoderFacts) => f.frames > 1 && f.frame >= f.frames - 1;
const atEnd = (p: Decoder) => atEndOf(factsOf(p));
const hasWantPort = (p: Decoder | null | undefined): boolean =>
  !!p && typeof p.setWant === 'function' && typeof p.portHave === 'function';

/**
 * Player-owned playback core (ADR 0007): owns per-tile lifecycle, operation queues,
 * masking, shared-clock preroll/join, drift correction, and bounded waiting exits.
 */
export class PlaybackCore {
  private tab: TabIntent | undefined;
  private committed = -1;
  private lagging: string | null = null;
  private wantGen: Gen = 0;
  private hidden = false;
  private paced: { frame: number; from: number; max: number } | null = null;
  private readonly tiles = new Map<string, TilePlayback>();
  private readonly timings = new JoinTimings();
  private readonly drift = new syncApi.DriftPolicy();
  private readonly syncCore: syncApi.Sync;
  private readonly applied = new WeakMap<Decoder, { rate?: number; loop?: boolean }>();
  private readonly openingTimeoutMs: number;
  private readonly holdingTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly maxPrerollAttempts: number;
  private readonly listeners: { [K in keyof Events]: Set<(event: Events[K]) => void> } = {
    state: new Set(), discontinuity: new Set(), ended: new Set(), landed: new Set(), intent: new Set(), error: new Set(),
  };

  constructor(private readonly options: Options) {
    this.syncCore = syncApi.createSync({ clock: options.clock });
    this.openingTimeoutMs = options.timeouts?.openingMs ?? OPENING_TIMEOUT_MS;
    this.holdingTimeoutMs = options.timeouts?.holdingMs ?? HOLDING_TIMEOUT_MS;
    this.ackTimeoutMs = options.timeouts?.ackMs ?? ACK_TIMEOUT_MS;
    this.maxPrerollAttempts = options.timeouts?.maxPrerollAttempts ?? MAX_PREROLL_ATTEMPTS;
  }

  on = <K extends keyof Events>(event: K, cb: (event: Events[K]) => void): (() => void) => {
    const group = this.listeners[event];
    group.add(cb);
    return () => { group.delete(cb); };
  };

  setIntent = (t: TabIntent, commit: number, kind: CommitKind = 'change'): void => {
    if (commit <= this.committed) return;
    this.committed = commit;
    this.tab = t;
    this.applyIntent(kind);
  };

  setHidden = (hidden: boolean): void => {
    const next = !!hidden;
    if (this.hidden === next) return;
    this.hidden = next;
    const t = this.tab;
    const now = this.options.clock.now();
    for (const tile of this.tiles.values()) {
      const p = tile.port;
      if (!p) continue;
      if (hasWantPort(p) && t && tile.lifecycle.kind === 'running') {
        const want = tile.queue.enqueue(this.controlsOf(t, tile.id, t.playing && !this.failedTile(this.clockIdOf(t))), now);
        if (want) this.sendWant(tile, want);
      } else {
        p.setHidden?.(next);
      }
    }
    this.options.scheduleTick();
  };

  applyIntent = (kind: CommitKind = 'change'): void => {
    const t = this.tab;
    if (!t) return;
    this.setup(t);
    const now = this.options.clock.now();
    if (kind !== 'presentation') {
      for (const [id, p] of this.visiblePlayers(t)) {
        const tile = this.tiles.get(id);
        if (!tile) continue;
        if (tile.opening) {
          this.applySettings(p, t);
          if (this.readyWithoutPictureCounter(p)) this.restoreTile(id);
        } else if (kind === 'change' && tile.behind) {
          // A user seek or pause gives a behind tile a fresh chance.
          if (!t.playing) this.restoreTile(id);
          else this.preroll(t, tile, now, 0);
        } else if (kind === 'change' && (tile.lifecycle.kind === 'prerolling' || tile.lifecycle.kind === 'holding')) {
          if (!this.canJoinGroup(t, tile)) this.restoreTile(id);
          else this.maybeSupersedeJoin(t, tile, now);
        } else if (!hasWantPort(p)) {
          this.applySettings(p, t);
        }
      }
    }
    if (kind === 'play' && t.playing && this.restartAtEnd(t)) { this.options.scheduleTick(); return; }
    this.reconcile(t, { record: kind === 'presentation', seek: kind !== 'presentation', force: kind === 'restart' });
  };

  addTile = (spec: { id: string }, port: Decoder): void => {
    this.newTile(spec.id, port);
    if (this.readyWithoutPictureCounter(port)) this.restoreTile(spec.id);
    this.options.scheduleTick();
  };

  removeTile = (id: string): void => {
    this.tiles.get(id)?.dispose();
    this.tiles.delete(id);
    this.syncCore.release(id);
  };

  restartTile = (id: string, port: Decoder): void => {
    this.removeTile(id);
    this.newTile(id, port, true);
    if (this.tab?.tiles.includes(id)) this.applySettings(port, this.tab);
    this.syncCore.invalidate();
    if (this.readyWithoutPictureCounter(port)) this.restoreTile(id);
    this.options.scheduleTick();
  };

  reset = (): void => {
    this.syncCore.reset();
    for (const tile of this.tiles.values()) {
      tile.queue.cancel();
      tile.clearEnd();
    }
    this.applyIntent();
  };

  onFrame = (id: string, frame: number): void => {
    const tab = this.tab;
    if (!tab || id !== this.clockIdOf(tab) || this.failedTile(id) || this.waitingTile(id) || !Number.isFinite(frame)) return;
    if (tab.tiles.length >= 2 && this.options.targetOf(tab, id) === null) return;
    const max = tab.maxFrame > 0 ? tab.maxFrame : Infinity;
    const f = Math.max(0, Math.min(max, this.options.sharedFrameOf(tab, id, Math.round(frame))));
    if (f !== tab.frame) this.emit('intent', { id, frame: f });
  };

  onEnded = (id: string, info?: EndInfo): void => {
    const tile = this.tiles.get(id);
    if (!tile || tile.failed) return;
    const reason = transport.reportedReason(info);
    // Not yet put on the tile's position (a restarted or joining decoder): its natural end is not the tile's.
    if ((tile.restarting || tile.joining) && reason === 'natural') return;
    const p = tile.port;
    const at = p ? frameOf(p) : NaN;
    tile.queue.noteStopped();
    if (Number.isFinite(at)) tile.ended(at, reason);
    else if (tile.waiting) tile.lifecycle = { kind: 'running' };
    const tab = this.tab;
    if (!tab || id !== this.clockIdOf(tab)) return;
    const now = this.options.clock.now();
    for (const [other, port] of this.visiblePlayers(tab)) {
      if (other === id) continue;
      const ot = this.tiles.get(other);
      try {
        if (ot && hasWantPort(port)) {
          const w = ot.queue.enqueue(this.controlsOf(tab, other, false), now);
          if (w) this.sendWant(ot, w);
        }
        port.pause?.();
      } catch (error) { this.emit('error', { id: other, error }); }
    }
    this.emit('ended', { id, info });
  };

  pump = (): void => {
    const tab = this.tab;
    if (!tab) return;
    const id = this.clockIdOf(tab);
    if (this.paced) {
      const { frame, from, max } = this.paced;
      if (tab.frame !== from || !tab.playing) return;
      this.syncCore.paced(frame);
      if (frame !== from) this.emit('intent', { id, frame });
      if (frame >= max && tab.playing && tab.frame === frame) this.onEnded(id, { natural: true });
      return;
    }
    const tile = this.tiles.get(id);
    const p = tile?.port;
    if (!tile || !p || tile.waiting || tile.queue.hasPendingPos) return;
    const f = factsOf(p);
    if ((!tab.playing && f.owesFrame) || f.pendingSeek) return;
    this.onFrame(id, f.frame);
  };

  reconcile = (t: TabIntent, o: Reconcile = {}): void => {
    const frame = o.frame === undefined ? t.frame : o.frame;
    const clockId = this.clockIdOf(t);
    const playing = !this.failedTile(clockId) && (o.playing ?? t.playing);
    const now = o.now ?? this.options.clock.now();
    if (!o.tick) this.syncFollowers(t);
    for (const id of o.ids || t.tiles) {
      const tile = this.tiles.get(id);
      const p = tile?.port;
      // Opening, joining, waiting-range, and behind tiles are managed by positionTile.
      if (!tile || !p || tile.waiting) continue;
      try {
        const target = this.decoderTarget(t, id, frame);
        const failed = tile.end?.reason === 'error';
        if (failed && id !== clockId) continue;

        const before = tile.queue.lastRequestedFrame ?? tile.queue.landedFrame;
        let seekTarget: { readonly frame: number; readonly land?: number; readonly now?: boolean } | null = null;

        if (o.record) {
          tile.queue.notePosition(target);
        } else if (o.force || o.seek) {
          if (target === null) {
            tile.queue.clearPosition();
          } else if (o.force || before !== target) {
            const land = t.tiles.length < 2 && !playing && typeof before === 'number' ? Math.sign(target - before) : 0;
            tile.clearEnd();
            seekTarget = { frame: target, land, now: failed };
          }
        }

        if (!playing || target === null) {
          if (target === null) tile.queue.clearPosition();
          else if (!this.hidden && o.tick && !failed && !seekTarget && t.tiles.length >= 2 && !decoderBusy(p)
            && !tile.queue.hasPendingPos && this.syncCore.correct(id, target, frameOf(p))) {
            seekTarget = { frame: target };
          }
          const want = tile.queue.enqueue({ ...this.controlsOf(t, id, false), pos: seekTarget }, now, seekPending(p));
          if (want) this.dispatchWant(tile, want);
          continue;
        }

        this.syncCore.release(id);
        let wantPlaying = true;
        if (!seekTarget && tile.queue.hasHeld && tile.queue.lastRequestedFrame !== null) {
          tile.clearEnd();
          seekTarget = { frame: tile.queue.lastRequestedFrame, now: true };
        } else if (!seekTarget && playingOf(p) !== true && !tile.queue.hasPendingPos) {
          const ended = tile.end?.frame ?? (atEnd(p) ? frameOf(p) : null);
          if (!failed && ended !== null && target >= ended) {
            wantPlaying = false;
          } else if (!failed && (ended !== null || before === null || o.tick)) {
            tile.clearEnd();
            seekTarget = { frame: target, now: true };
          }
        }
        if (failed && wantPlaying) tile.clearEnd();
        const want = tile.queue.enqueue({ ...this.controlsOf(t, id, wantPlaying), pos: seekTarget }, now);
        if (want) this.dispatchWant(tile, want);
      } catch (err) { this.options.log(`decoder ${id}: ${String(err)}`); }
    }
    if (o.tick) {
      try { this.holdLagging(t, playing, o.now); } catch (err) { this.options.log(`lockstep: ${String(err)}`); }
    } else this.options.scheduleTick();
  };

  state = (): PlayerState => {
    const shown: PlayerState['shown'] = Object.create(null);
    const landedGen: PlayerState['landedGen'] = Object.create(null);
    const target: PlayerState['target'] = Object.create(null);
    const outOfRange: PlayerState['outOfRange'] = Object.create(null);
    const tab = this.tab;
    if (!tab) {
      return {
        shown, phase: 'idle', landedGen, target, outOfRange, loading: [], behind: [], lagging: null,
        settled: true, busy: false, owesFrame: false,
      };
    }

    const loading = this.waitingTiles(tab);
    const behind = tab.tiles.filter((id) => this.tiles.get(id)?.behind === true);
    const clockId = this.clockIdOf(tab);
    const leader = this.portOf(clockId);
    const endReason = this.failedTile(clockId) ? 'error' : this.tiles.get(clockId)?.end?.reason;
    const phase = this.waitingTile(clockId) && !this.tiles.get(clockId)?.behind ? 'loading'
      : endReason === 'natural' ? 'ended' : endReason
      ?? (loading.includes(clockId) && !presented(leader) ? 'loading'
        : leader && (seekPending(leader) || this.tiles.get(clockId)?.queue.hasPendingPos) ? 'seeking'
        : (leader && factsOf(leader).phase) ?? (leader ? playingOf(leader) ? 'playing' : 'paused' : 'idle'));
    let working = tab.playing && !this.failedTile(clockId);
    let settled = true;
    for (const id of tab.tiles) {
      const tile = this.tiles.get(id);
      const p = tile?.port ?? undefined;
      const want = this.decoderTarget(tab, id, tab.frame);
      outOfRange[id] = want === null;
      const masked = tile ? tile.queue.maskedTarget() : null;
      target[id] = masked ?? want;
      const f = factsOf(p);
      shown[id] = f.shown;
      landedGen[id] = tile?.queue.landedGen ?? null;
      const pending = (tile ? tile.loading || tile.queue.hasPendingPos : false) || (p ? f.busy : false);
      working ||= pending;
      settled &&= !!p && !tile?.failed && (want === null || (!pending && (!Number.isFinite(f.frame) || f.frame === want)));
    }
    return {
      shown, phase, endReason, landedGen, target, loading, behind, outOfRange, lagging: this.lagging, settled,
      busy: working, owesFrame: loading.length > 0,
    };
  };

  tick = (now: number): { busy: boolean } => {
    const tab = this.tab;
    if (!tab) return { busy: false };
    const clockId = this.clockIdOf(tab);
    const visible = this.visiblePlayers(tab);
    for (const [id] of visible) {
      const tile = this.tiles.get(id);
      if (tile && this.tab) this.positionTile(this.tab, tile, now);
    }

    const tickTile = ([id, p]: readonly [string, Decoder]) => {
      if (this.portOf(id) !== p) return;
      try {
        p.tick?.(now);
      } catch (error) {
        if (this.portOf(id) === p) {
          this.failTile(id, p, error);
        }
        return;
      }
      const tile = this.tiles.get(id);
      if (this.portOf(id) !== p || !this.tab || !tile) return;
      const shown = presented(p);
      if (shown && tile.opening && !this.canJoinGroup(this.tab, tile)) this.restoreTile(id);
      this.options.afterTileTick?.(id, p, shown);
    };
    try {
      // Followers share the clock tile's picture from this tick.
      const leader = visible.find(([id]) => id === clockId);
      if (leader) tickTile(leader);
      this.beginSync(tab, now);
      for (const tile of visible) if (tile[0] !== clockId) tickTile(tile);
      this.pollQueues(now);
      this.pump();
      if (this.tab) this.reconcile(this.tab, { tick: true, now });
      if (this.tab) this.correctDrift(this.tab, now);
    } finally {
      this.paced = null;
      this.syncCore.end();
    }
    const realised = this.state();
    this.emit('state', realised);
    return { busy: realised.busy };
  };

  dispose = (): void => {
    for (const tile of this.tiles.values()) tile.dispose();
    this.tiles.clear();
    this.syncCore.reset();
    for (const group of Object.values(this.listeners)) group.clear();
  };

  // ---- private helpers ----

  private emit<K extends keyof Events>(event: K, data: Events[K]): void {
    for (const cb of this.listeners[event]) cb(data);
  }

  private portOf(id: string): Decoder | undefined { return this.tiles.get(id)?.port ?? undefined; }
  private failedTile(id: string): boolean { return this.tiles.get(id)?.failed === true; }
  private waitingTile(id: string): boolean { return this.tiles.get(id)?.waiting === true; }
  private clockIdOf(t: TabIntent): string { return syncApi.clockIdOf(t.tiles, t.clockId) ?? ''; }
  private clockFpsOf(t: TabIntent): number { return Number(t.fps) > 0 ? Number(t.fps) : 30; }
  private clockSecOf(t: TabIntent): timeline.TimelineSec {
    return timeline.clockFrameToSec(timeline.clockFrame(t.frame), this.clockFpsOf(t));
  }
  private durationSecOf(t: TabIntent): timeline.TimelineSec {
    return timeline.timelineSec(t.maxFrame > 0 ? t.maxFrame / this.clockFpsOf(t) : 0);
  }
  private loopOf(t: TabIntent): timeline.TimelineLoop | null {
    if (this.options.loopRangeOf) return this.options.loopRangeOf(t);
    return this.options.effectiveLoop(t) && t.maxFrame > 0
      ? { start: timeline.timelineSec(0), end: this.durationSecOf(t) }
      : null;
  }
  private offsetSecOf(t: TabIntent, id: string, fps: number): number {
    return timeline.offsetSeconds(this.options.offsetOf(t, id), fps);
  }

  private visiblePlayers(t: TabIntent): readonly (readonly [string, Decoder])[] {
    return t.tiles.flatMap((id) => {
      const p = this.portOf(id);
      return p ? [[id, p] as const] : [];
    });
  }

  private waitingTiles(t: TabIntent): string[] {
    return this.visiblePlayers(t).filter(([id, p]) => {
      const tile = this.tiles.get(id);
      if (tile?.loading) return true;
      if (tile?.lifecycle.kind === 'waiting-range' || tile?.behind) return false;
      if (this.options.targetOf(t, id) === null) return false;
      if (tile?.queue.hasPendingPos) return true;
      const f = factsOf(p);
      if (f.phase !== null) {
        if (f.phase === 'loading' || f.phase === 'seeking') return true;
        if (f.phase === 'playing') return f.waitingPicture;
        if (f.phase !== 'paused') return false;
      } else if (f.playing) return false;
      return f.owesFrame;
    }).map((e) => e[0]);
  }

  private decoderTarget(t: TabIntent, id: string, frame: number): number | null {
    const target = this.options.targetOf(t, id, frame);
    return target === null && t.tiles.length < 2 ? Math.max(0, Math.round(Number(frame) || 0)) : target;
  }

  private controlsOf(t: TabIntent, id: string, playing: boolean): Omit<OpRequest, 'pos'> {
    return {
      playing,
      rate: this.options.rateNow(),
      loop: this.options.effectiveLoop(t),
      follow: syncApi.leaderOf(t.tiles, t.clockId, id),
      hidden: this.hidden,
    };
  }

  private dispatchWant(tile: TilePlayback, want: Want): void {
    if (want.pos) this.emit('discontinuity', { id: tile.id, target: want.pos.frame });
    this.sendWant(tile, want);
  }

  private sendWant(tile: TilePlayback, want: Want): void {
    const p = tile.port!;
    if (hasWantPort(p)) {
      p.setWant!(want, want.follow !== null ? this.followerClock(tile.id, p) : undefined);
      this.syncCore.follow(p, want.follow);
      return;
    }
    if (want.pos) {
      if (typeof p.seekFrame === 'function') p.seekFrame(want.pos.frame, false, want.pos.land ?? 0);
      else if (typeof p.seekTime === 'function' && typeof p.frameSeekTime === 'function') {
        p.seekTime(p.frameSeekTime(want.pos.frame), false, false, want.pos.land ?? 0);
      }
    }
    const is = playingOf(p);
    if (want.playing) { if (is !== true) p.play?.(); }
    else if (is === true) p.pause?.();
    // Synchronous legacy test stubs (no setWant/portHave, often driven with noRaf) land immediately.
    if (!factsOf(p).pendingSeek && !factsOf(p).stale) tile.queue.poll(this.legacyHave(tile, p), this.options.clock.now());
  }

  private pollQueues(now: number): void {
    for (const tile of [...this.tiles.values()]) {
      const p = tile.port;
      if (!p || tile.waiting || tile.failed) continue;
      const have = hasWantPort(p) ? p.portHave!() : this.legacyHave(tile, p);
      const res = tile.queue.poll(have, now);
      if (res.ackedPos) this.emit('landed', { id: tile.id, gen: res.ackedPos.gen });
      if (res.dispatch) {
        if (res.retried) this.options.log(`decoder ${tile.id}: operation ack timeout, retrying once`);
        this.dispatchWant(tile, res.dispatch);
      } else if (res.timedOut && hasWantPort(p)) {
        this.options.log(`decoder ${tile.id}: operation timed out after retry, marking failed`);
        this.failTile(tile.id, p, new Error(`Decoder ${tile.id} did not acknowledge operation`));
      }
    }
  }

  private legacyHave(tile: TilePlayback, p: Decoder) {
    const f = factsOf(p);
    const cur = tile.queue.inFlightGen;
    const settled = !f.pendingSeek && !f.stale;
    return { facts: f, applied: { controls: cur.controls, pos: settled ? cur.pos : null } };
  }

  private failTile(id: string, p: Decoder, error: unknown): void {
    this.removeTile(id);
    const failed = this.newTile(id, null);
    failed.lifecycle = { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
    try { p.pause?.(); } catch { /* Keep the original error. */ }
    this.emit('error', { id, error });
  }

  private sampleClock(): syncApi.Sample | null {
    const t = this.tab;
    if (!t || t.tiles.length < 2) return null;
    const cid = this.clockIdOf(t);
    const c = this.portOf(cid);
    const paced = this.syncCore.pacedSec(t.frame, Number(t.fps));
    if (paced !== null) return { clockRel: paced, clockOffset: 0, virtual: true };
    if (!c || typeof c.syncState !== 'function') return null;
    const cs = c.syncState();
    if (cs.startT === null) return null;
    return {
      clockRel: syncApi.clockPosition(cs, () => c.now?.() ?? cs.pauseT),
      clockOffset: this.offsetSecOf(t, cid, cs.fps),
      virtual: false,
    };
  }

  private followerClock(id: string, p: Decoder): () => number {
    return () => {
      const st = p.syncState!();
      const t = this.tab;
      if (!t || st.startT === null) return st.pauseT;
      const c = this.portOf(this.clockIdOf(t));
      if (!c || c === p) return st.pauseT;
      const v = this.syncCore.followerTimeOf(
        { startT: st.startT, tileOffset: this.offsetSecOf(t, id, st.fps), fps: st.fps },
        () => this.sampleClock(),
      );
      return v === null ? st.pauseT : v;
    };
  }

  private holdLagging(t: TabIntent, playing: boolean, now?: number): void {
    const cid = this.clockIdOf(t);
    const c = this.portOf(cid);
    if (!playing || t.tiles.length < 2 || !c || typeof c.syncState !== 'function' || typeof c.holdAt !== 'function'
      || typeof c.rel !== 'function' || playingOf(c) !== true) {
      this.lagging = this.syncCore.lockstep(null).lagging;
      return;
    }
    const cs = c.syncState();
    const s = this.syncCore.sample();
    if (!s || s.virtual) { this.lagging = this.syncCore.lockstep(null).lagging; return; }
    const followers: syncApi.FollowerView[] = [];
    for (const id of t.tiles) {
      const p = this.portOf(id);
      if (!p || id === cid) continue;
      // A joining or behind tile never holds the group.
      if (typeof p.syncState !== 'function' || playingOf(p) !== true || this.options.targetOf(t, id) === null || this.waitingTile(id)) {
        followers.push({ key: p, id, st: null, tileOffset: 0 });
        continue;
      }
      const st = p.syncState();
      followers.push({ key: p, id, st, tileOffset: this.offsetSecOf(t, id, st.fps) });
    }
    const at = now ?? this.options.clock.now();
    const r = this.syncCore.lockstep({ clockKey: c, cs, clockRel: s.clockRel, clockOffset: s.clockOffset, followers, now: at });
    this.lagging = r.lagging;
    if (r.holdAt === null) return;
    c.holdAt(r.holdAt);
    const sid = this.options.soundIdNow();
    const sp = sid && sid !== cid ? this.portOf(sid) : null;
    if (sp && playingOf(sp) === true && typeof sp.holdAt === 'function' && typeof sp.now === 'function') sp.holdAt(sp.now());
  }

  private syncFollowers(t: TabIntent): void {
    for (const id of t.tiles) {
      const p = this.portOf(id);
      if (!p || typeof p !== 'object' || typeof p.setFollowerMode !== 'function' || typeof p.syncState !== 'function') continue;
      const want = syncApi.leaderOf(t.tiles, t.clockId, id);
      if (!this.syncCore.follow(p, want)) continue;
      try { p.setFollowerMode(want ? this.followerClock(id, p) : null); } catch (err) { this.options.log(`decoder ${id} follow: ${String(err)}`); }
    }
  }

  private beginSync(t: TabIntent, now: number): void {
    const cid = this.clockIdOf(t);
    const c = this.portOf(cid);
    const outside = t.tiles.length >= 2 && !!t.playing && !!c && this.options.targetOf(t, cid) === null && playingOf(c) !== true;
    const fps = Number(t.fps) || 0;
    const r = this.syncCore.pace({ active: outside, frame: t.frame, fps, rate: this.options.rateNow(), now });
    const max = Number(t.maxFrame) > 0 ? Number(t.maxFrame) : Infinity;
    this.paced = r && { frame: Math.max(0, Math.min(max, r.frame)), from: t.frame, max };
    this.syncCore.begin(this.paced ? { clockRel: this.paced.frame / fps, clockOffset: 0, virtual: true } : this.sampleClock());
  }

  private setup(t: TabIntent): void {
    const changed = this.syncCore.setup(t.tiles, this.clockIdOf(t));
    if (!changed) return;
    for (const tile of this.tiles.values()) {
      if (t.tiles.includes(tile.id)) continue;
      tile.queue.cancel();
      tile.clearEnd();
    }
  }

  private restartAtEnd(t: TabIntent): boolean {
    const cid = this.clockIdOf(t);
    const tile = this.tiles.get(cid);
    const p = tile?.port;
    if (!tile || !p || tile.waiting) return false;
    if (t.tiles.length >= 2 && t.frame < t.maxFrame && this.options.targetOf(t, cid) === null) return false;
    const pending = seekPending(p) || tile.queue.hasPendingPos;
    const end = tile.end;
    if (end?.reason === 'error') return false;
    const restart = transport.playFrom({
      playing: playingOf(p) === true, pending, atEnd: atEnd(p), start: 0, reason: end?.reason, stop: end?.frame,
    });
    if (restart === null) return false;
    tile.clearEnd();
    const now = this.options.clock.now();
    if (hasWantPort(p)) {
      const want = tile.queue.enqueue({ ...this.controlsOf(t, cid, true), pos: { frame: restart, now: true } }, now);
      if (want) this.dispatchWant(tile, want);
    } else {
      this.emit('discontinuity', { id: cid, target: restart });
      if (restart === 0 && typeof p.seekTime === 'function') p.seekTime(0);
      else if (typeof p.seekFrame === 'function') p.seekFrame(restart);
      p.play?.();
    }
    const start = Math.max(0, this.options.sharedFrameOf(t, cid, restart));
    this.reconcile(t, { force: true, frame: start, playing: true, ids: t.tiles.filter((id) => id !== cid) });
    return true;
  }

  private applySettings(p: Decoder, t: TabIntent): void {
    try {
      const settings = this.applied.get(p) ?? {};
      this.applied.set(p, settings);
      const rate = this.options.rateNow();
      if (settings.rate !== rate) {
        p.setRate?.(rate);
        settings.rate = rate;
      }
      const loop = this.options.effectiveLoop(t);
      const now = factsOf(p).loop;
      if (settings.loop !== loop || (now !== null && now !== loop)) {
        applyLoop(p, loop);
        settings.loop = loop;
      }
    } catch (error) { this.options.log(String(error)); }
  }

  private newTile(id: string, port: Decoder | null, restart = false): TilePlayback {
    const tile = new TilePlayback(id, port, {
      nextGen: () => ++this.wantGen,
      now: this.options.clock.now(),
      ackTimeoutMs: this.ackTimeoutMs,
    }, restart);
    this.tiles.set(id, tile);
    return tile;
  }

  private readyWithoutPictureCounter(p: Decoder): boolean {
    const f = factsOf(p);
    return f.ready && !f.reportsPictures;
  }

  /** The group's commands take the tile over: sought to its target, playing with the tab. */
  private restoreTile(id: string): void {
    const tab = this.tab;
    const tile = this.tiles.get(id);
    const p = tile?.port;
    if (!tab || !tile || !p || !tile.waiting || !tab.tiles.includes(id)) return;
    const fresh = tile.opening && !tile.restarting && tile.queue.lastRequestedFrame === null;
    const joining = tile.joining || tile.behind;
    tile.lifecycle = { kind: 'running' };
    tile.queue.cancel();
    const target = this.decoderTarget(tab, id, tab.frame);
    const f = factsOf(p);
    // A new decoder whose first picture is its target already needs no second seek there.
    const onTarget = fresh && target !== null && f.shown === target && !f.pendingSeek && !f.stale;
    if (onTarget) tile.queue.notePosition(target);
    if (joining && hasWantPort(p) && onTarget) {
      try {
        const w = tile.queue.enqueue(this.controlsOf(tab, id, tab.playing), this.options.clock.now());
        if (w) this.sendWant(tile, w);
      } catch (err) { this.options.log(`decoder ${id}: ${String(err)}`); }
    }
    this.reconcile(tab, { force: !onTarget, ids: [id] });
    this.options.onRestored?.(id, tab);
  }

  // ---- joining a playing group (ADR 0007): preroll ahead of the clock, hold, then follow ----

  private tileFpsOf(t: TabIntent, p: Decoder): number {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    if (info && info.fps > 0) return info.fps;
    const st = typeof p.syncState === 'function' ? p.syncState() : null;
    if (st && st.fps > 0) return st.fps;
    return this.clockFpsOf(t);
  }

  private timingOf(id: string, p: Decoder): syncApi.JoinTiming {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    return this.timings.of(id, info?.kind);
  }

  private predictForTile(t: TabIntent, id: string, p: Decoder, deltaSec: timeline.TimelineSec) {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    const tileRange = info && info.fps > 0
      ? { timing: { fps: info.fps, frames: info.frames > 0 ? info.frames : null }, offset: this.options.offsetOf(t, id) }
      : undefined;
    const pred = timeline.predictTimeline(this.clockSecOf(t), deltaSec, {
      durationSec: this.durationSecOf(t),
      loop: this.loopOf(t),
      tile: tileRange,
    });
    if (tileRange) return pred;
    const f = this.decoderTarget(t, id, timeline.secToClockFrame(pred.sec, this.clockFpsOf(t)));
    return { ...pred, tileFrame: f === null ? null : timeline.tileFrame(f) };
  }

  private canJoinGroup(t: TabIntent, tile: TilePlayback): boolean {
    const p = tile.port;
    if (!p || !hasWantPort(p) || typeof p.syncState !== 'function' || typeof p.setFollowerMode !== 'function') return false;
    if (!t.playing || !t.tiles.includes(tile.id)) return false;
    const leader = syncApi.leaderOf(t.tiles, t.clockId, tile.id);
    const lt = leader === null ? undefined : this.tiles.get(leader);
    return !!lt?.port && !lt.waiting && !lt.failed && !lt.end;
  }

  private waitOutOfRange(t: TabIntent, tile: TilePlayback, now: number): void {
    const p = tile.port!;
    tile.queue.cancel();
    tile.lifecycle = { kind: 'waiting-range' };
    try {
      const w = tile.queue.enqueue({ ...this.controlsOf(t, tile.id, false), pos: null }, now);
      if (w) this.sendWant(tile, w);
    } catch (err) { this.options.log(`decoder ${tile.id} wait-range: ${String(err)}`); }
    if (playingOf(p) === true) p.pause?.();
  }

  private markBehind(t: TabIntent, tile: TilePlayback, now: number): void {
    const p = tile.port!;
    tile.queue.cancel();
    tile.lifecycle = { kind: 'behind', since: now };
    this.options.log(`decoder ${tile.id}: too slow to keep up with group playback, marking behind`);
    try {
      const w = tile.queue.enqueue({ ...this.controlsOf(t, tile.id, false), pos: null }, now);
      if (w) this.sendWant(tile, w);
    } catch (err) { this.options.log(`decoder ${tile.id} behind: ${String(err)}`); }
    if (playingOf(p) === true) p.pause?.();
  }

  private maybeSupersedeJoin(t: TabIntent, tile: TilePlayback, now: number): void {
    const lc = tile.lifecycle;
    if (lc.kind !== 'prerolling' && lc.kind !== 'holding') return;
    const p = tile.port;
    if (!p) return;
    const dueSec = this.clockSecOf(t);
    const leadSec = this.timingOf(tile.id, p).leadSec(this.options.rateNow());
    const loop = this.loopOf(t);
    const step = syncApi.joinStep(lc.targetSec, dueSec, leadSec, lc.kind === 'prerolling', {
      tickSec: Math.max(1 / this.clockFpsOf(t), 1 / this.tileFpsOf(t, p)) * this.options.rateNow(),
      loop,
    });
    if (step === 'retry') this.preroll(t, tile, now, 0);
  }

  private preroll(t: TabIntent, tile: TilePlayback, now: number, attempts = 0, ackRetries = 0): void {
    const p = tile.port!;
    if (attempts >= this.maxPrerollAttempts) {
      this.markBehind(t, tile, now);
      return;
    }
    const leadSec = this.timingOf(tile.id, p).leadSec(this.options.rateNow());
    const pred = this.predictForTile(t, tile.id, p, leadSec);
    if (pred.tileFrame === null) { this.waitOutOfRange(t, tile, now); return; }
    const frame = pred.tileFrame;
    try {
      tile.queue.cancel();
      const want = tile.queue.enqueue({ ...this.controlsOf(t, tile.id, false), pos: { frame, now: true } }, now);
      if (!want) return;
      this.sendWant(tile, want);
      tile.lifecycle = { kind: 'prerolling', frame, targetSec: pred.sec, gen: want.gen, sentAt: now, attempts, ackRetries };
    } catch (err) {
      this.options.log(`decoder ${tile.id} preroll: ${String(err)}`);
      this.restoreTile(tile.id);
    }
  }

  private joinGroup(t: TabIntent, tile: TilePlayback, now: number, retries = 0): void {
    const p = tile.port!;
    this.timingOf(tile.id, p).joined();
    try {
      tile.queue.cancel();
      const want = tile.queue.enqueue({ ...this.controlsOf(t, tile.id, true), pos: null }, now);
      if (!want) { tile.lifecycle = { kind: 'running' }; return; }
      this.sendWant(tile, want);
      // Do not publish 'running' until the port acknowledges playing: true (ADR 0007).
      tile.lifecycle = { kind: 'joining', gen: want.gen, sentAt: now, retries };
    } catch (err) {
      this.options.log(`decoder ${tile.id} join: ${String(err)}`);
      tile.lifecycle = { kind: 'running' };
      this.reconcile(t, { force: true, ids: [tile.id] });
    }
  }

  /** Opening and joining tiles, each tick: nothing counts as positioned until its decoder acknowledged it. */
  private positionTile(t: TabIntent, tile: TilePlayback, now: number): void {
    const p = tile.port;
    if (!p) return;
    const lc = tile.lifecycle;

    if (lc.kind === 'opening') {
      this.applySettings(p, t);
      if (this.canJoinGroup(t, tile)) {
        if (presented(p) && !factsOf(p).pendingSeek) { this.preroll(t, tile, now, 0); return; }
      } else if (presented(p) || this.readyWithoutPictureCounter(p)) {
        this.restoreTile(tile.id);
        return;
      }
      // Bounded exit for Opening (ADR 0007 Rule 4).
      if (now - lc.since >= this.openingTimeoutMs) {
        if (lc.retries < 1) {
          this.options.log(`decoder ${tile.id}: opening timed out, retrying once`);
          tile.lifecycle = { ...lc, since: now, retries: lc.retries + 1 };
          if (factsOf(p).ready) p.seekFrame?.(0);
        } else {
          this.options.log(`decoder ${tile.id}: opening timed out after retry, marking failed`);
          this.failTile(tile.id, p, new Error(`Decoder ${tile.id} timed out while opening`));
        }
      }
      return;
    }

    if (lc.kind === 'waiting-range') {
      if (!this.canJoinGroup(t, tile)) { this.restoreTile(tile.id); return; }
      const leadSec = this.timingOf(tile.id, p).leadSec(this.options.rateNow());
      if (this.predictForTile(t, tile.id, p, leadSec).tileFrame !== null) this.preroll(t, tile, now, 0);
      return;
    }

    if (lc.kind === 'behind') {
      if (!t.playing) this.restoreTile(tile.id);
      return;
    }

    if (lc.kind === 'joining') {
      if (!this.canJoinGroup(t, tile)) { this.restoreTile(tile.id); return; }
      if (p.portHave!().applied.controls === lc.gen) {
        tile.lifecycle = { kind: 'running' };
        return;
      }
      if (now - lc.sentAt >= this.ackTimeoutMs) {
        if (lc.retries < 1) {
          this.options.log(`decoder ${tile.id}: join ack timed out, retrying once`);
          this.joinGroup(t, tile, now, lc.retries + 1);
        } else {
          this.options.log(`decoder ${tile.id}: join ack timed out after retry, marking failed`);
          this.failTile(tile.id, p, new Error(`Decoder ${tile.id} did not acknowledge join`));
        }
      }
      return;
    }

    if (lc.kind !== 'prerolling' && lc.kind !== 'holding') return;
    if (!this.canJoinGroup(t, tile)) { this.restoreTile(tile.id); return; }

    const dueSec = this.clockSecOf(t);
    const timing = this.timingOf(tile.id, p);
    const rate = this.options.rateNow();
    const leadSec = timing.leadSec(rate);
    const loop = this.loopOf(t);
    const tileFps = this.tileFpsOf(t, p);
    const tickSec = Math.max(1 / this.clockFpsOf(t), 1 / tileFps) * rate;
    let targetSec: timeline.TimelineSec;
    let frame: timeline.TileFrame;
    let step: syncApi.JoinStep;

    if (lc.kind === 'prerolling') {
      if (p.portHave!().applied.pos !== lc.gen) {
        // Bounded ack timeout for Prerolling (ADR 0007 Rule 4).
        if (now - lc.sentAt >= this.ackTimeoutMs) {
          if (lc.ackRetries < 1) {
            this.options.log(`decoder ${tile.id}: preroll ack timed out, retrying once`);
            this.preroll(t, tile, now, lc.attempts, lc.ackRetries + 1);
          } else {
            this.options.log(`decoder ${tile.id}: preroll ack timed out after retry, marking failed`);
            this.failTile(tile.id, p, new Error(`Decoder ${tile.id} did not acknowledge preroll`));
          }
        }
        return;
      }
      timing.landed(now - lc.sentAt);
      frame = timeline.tileFrame(factsOf(p).shown ?? lc.frame);
      targetSec = timeline.tileFrameToSec(frame, tileFps, this.options.offsetOf(t, tile.id));
      step = syncApi.joinStep(targetSec, dueSec, leadSec, true, { tickSec, loop });
      if (step !== 'retry') {
        tile.lifecycle = { kind: 'holding', frame, targetSec, since: now, attempts: lc.attempts };
      }
    } else {
      frame = lc.frame;
      targetSec = lc.targetSec;
      // Bounded exit for Holding (ADR 0007 Rule 4).
      if (now - lc.since >= this.holdingTimeoutMs) {
        this.options.log(`decoder ${tile.id}: hold timed out, retrying preroll`);
        this.preroll(t, tile, now, lc.attempts + 1);
        return;
      }
      step = syncApi.joinStep(targetSec, dueSec, leadSec, false, { tickSec, loop });
    }

    if (step === 'join') this.joinGroup(t, tile, now);
    else if (step === 'retry') {
      if (dueSec > targetSec) timing.missed();
      this.options.log(`decoder ${tile.id}: prerolled ${frame} (${targetSec.toFixed(3)}s) but clock is at ${dueSec.toFixed(3)}s, prerolling again`);
      this.preroll(t, tile, now, lc.attempts + 1);
    }
  }

  /** A joined follower later than the drift policy allows prerolls again instead of decoding up to the clock. */
  private correctDrift(t: TabIntent, now: number): void {
    if (!t.playing || t.tiles.length < 2) return;
    const dueSec = this.clockSecOf(t);
    for (const id of t.tiles) {
      const tile = this.tiles.get(id);
      const p = tile?.port;
      if (!tile || !p || tile.lifecycle.kind !== 'running' || !this.canJoinGroup(t, tile)) continue;
      const f = factsOf(p);
      if (f.playing !== true || f.pendingSeek || f.stale || f.phase !== 'playing') continue;
      if (this.decoderTarget(t, id, t.frame) === null) continue;
      const shownSec = f.shown === null ? null
        : timeline.tileFrameToSec(timeline.tileFrame(f.shown), this.tileFpsOf(t, p), this.options.offsetOf(t, id));
      if (!this.drift.late({ shownSec, dueSec })) continue;
      this.options.log(`decoder ${id}: ${f.shown} (${shownSec?.toFixed(3)}s) is late for ${dueSec.toFixed(3)}s, prerolling again`);
      this.preroll(t, tile, now, 0);
    }
  }
}

export function createPlayer(options: Options): PlaybackCore {
  return new PlaybackCore(options);
}

export type Player = PlaybackCore;
