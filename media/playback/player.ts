import { pictureAnchor, type PictureAnchor } from './anchor';
import { factsOf, type Decoder, type Gen, type PortReceipt, type Want } from './decoder-port';
import { GroupJoin } from './group-join';
import { GroupSync } from './group-sync';
import { NO_STEPS, type Navigation } from './navigation';
import { ACK_TIMEOUT_MS, type OpRequest, type SeekPos } from './operation-queue';
import {
  atEnd,
  decoderBusy,
  frameOf,
  playingOf,
  presented,
  seekPending,
  tabClockId,
  TileSet,
  type CommitKind,
  type EndInfo,
  type Events,
  type Options,
  type PlayerState,
  type Reconcile,
  type TabIntent,
} from './player-model';
import { realisedState } from './player-state';
import type { StartReadiness } from './start-barrier';
import * as syncApi from './sync';
import { TabTime } from './tab-time';
import {
  HOLDING_TIMEOUT_MS,
  MAX_PREROLL_ATTEMPTS,
  OPENING_TIMEOUT_MS,
  type OwedSeek,
  TileCourse,
  TilePlayback,
} from './tile-playback';
import * as transport from './transport';

export { presented } from './player-model';
export type { CommitKind, Options, PlayerState, TabIntent } from './player-model';

/** landed: the receipt that answered it (null: a port without pictures); sent: its logical request, to wait for. */
export type FrameRequest =
  | { readonly kind: 'landed'; readonly frame: number; readonly receipt: PortReceipt | null }
  | { readonly kind: 'sent'; readonly request: number }
  | { readonly kind: 'waiting' };

/** The tab's frame follows the decoders (a landing) or is renumbered (a retime): nothing to seek, nothing superseded. */
const projected = (kind: CommitKind): boolean => kind === 'presentation' || kind === 'retime';
/** A new position the page asked for: a tile opening, joining or behind is put there. */
const moved = (kind: CommitKind): boolean => kind === 'change' || kind === 'seek';

/**
 * The playback core: turns the page's tab intent into each tile decoder's wants and reports the realised playback.
 * A Compare group's shared clock is GroupSync's, a tile joining a playing group is GroupJoin's.
 */
export class PlaybackCore {
  private tab: TabIntent | undefined;
  private committed = -1;
  private wantGen: Gen = 0;
  private hidden = false;
  private readonly tiles = new TileSet();
  private readonly time: TabTime;
  private readonly group: GroupSync;
  private readonly join: GroupJoin;
  private readonly syncCore: syncApi.Sync;
  private readonly ackTimeoutMs: number;
  private readonly listeners: { [K in keyof Events]: Set<(event: Events[K]) => void> } = {
    state: new Set(),
    discontinuity: new Set(),
    ended: new Set(),
    landed: new Set(),
    dropped: new Set(),
    intent: new Set(),
    error: new Set(),
  };

  constructor(private readonly options: Options) {
    const limits = options.timeouts;
    this.time = new TabTime(options);
    this.group = new GroupSync({ options, tiles: this.tiles, time: this.time, tab: () => this.tab });
    this.syncCore = this.group.core;
    this.ackTimeoutMs = limits?.ackMs ?? ACK_TIMEOUT_MS;
    this.join = new GroupJoin(
      {
        options,
        tiles: this.tiles,
        time: this.time,
        controlsOf: (t, id, playing) => this.controlsOf(t, id, playing),
        sendWant: (tile, want) => this.sendWant(tile, want),
        restoreTile: (id) => this.restoreTile(id),
        failTile: (id, p, error) => this.failTile(id, p, error),
        standBy: (t, tile, now) => this.standBy(t, tile, now),
        reconcile: (t, o) => this.reconcile(t, o),
      },
      {
        openingMs: limits?.openingMs ?? OPENING_TIMEOUT_MS,
        holdingMs: limits?.holdingMs ?? HOLDING_TIMEOUT_MS,
        ackMs: this.ackTimeoutMs,
        maxPrerollAttempts: limits?.maxPrerollAttempts ?? MAX_PREROLL_ATTEMPTS,
      },
    );
  }

  on = <K extends keyof Events>(event: K, cb: (event: Events[K]) => void): (() => void) => {
    const group = this.listeners[event];
    group.add(cb);
    return () => {
      group.delete(cb);
    };
  };

  setIntent = (t: TabIntent, commit: number, kind: CommitKind = 'change'): void => {
    if (commit <= this.committed) return;
    this.committed = commit;
    const kept = this.tab?.frame === t.frame && !moved(kind);
    // A new position or an explicit seek while a decoder opens supersedes what its course owed: steps and a restart's
    // picture alike.
    if (!projected(kind) && this.tab && (kind === 'seek' || this.tab.frame !== t.frame)) {
      for (const tile of this.tiles.values())
        if (tile.opening) tile.course.owed = this.owedOnOpening(this.tab, t, tile);
    }
    this.tab = t;
    this.applyIntent(kind, kept);
  };

  setHidden = (hidden: boolean): void => {
    const next = !!hidden;
    if (this.hidden === next) return;
    this.hidden = next;
    const t = this.tab;
    const now = this.options.clock.now();
    // A hidden page may never tick: each decoder hears it now. Before the first intent, its first Want says it.
    if (t) {
      const playing = t.playing && !this.tiles.failed(tabClockId(t));
      for (const tile of this.tiles.values()) {
        if (!tile.port) continue;
        if (tile.lifecycle.kind !== 'running') this.standBy(t, tile, now);
        else this.send(tile, this.controlsOf(t, tile.id, playing && t.tiles.includes(tile.id)), now);
      }
    }
    this.options.scheduleTick();
  };

  applyIntent = (kind: CommitKind = 'change', kept = false): void => {
    const t = this.tab;
    if (!t) return;
    this.setup(t);
    this.group.gateIntent(t);
    const now = this.options.clock.now();
    if (!projected(kind)) {
      for (const [id] of this.tiles.visible(t)) {
        const tile = this.tiles.get(id);
        if (!tile) continue;
        if (tile.opening) {
          this.join.positionTile(t, tile, now);
        } else if (moved(kind) && tile.behind) {
          if (!t.playing) this.restoreTile(id);
          else this.join.preroll(t, tile, now, 0);
        } else if (moved(kind) && (tile.lifecycle.kind === 'prerolling' || tile.lifecycle.kind === 'holding')) {
          if (!this.join.canJoinGroup(t, tile)) this.restoreTile(id);
          else this.join.maybeSupersedeJoin(t, tile, now);
        }
      }
    }
    if (kind === 'play' && t.playing && this.playStart(t)) {
      this.options.scheduleTick();
      return;
    }
    this.reconcile(t, {
      record: projected(kind),
      renumbered: kind === 'retime',
      seek: !projected(kind),
      force: kind === 'restart',
      kept,
      explicit: kind === 'seek',
    });
  };

  addTile = (spec: { id: string }, port: Decoder): void => {
    this.newTile(spec.id, port, new TileCourse());
    this.positionOpening(spec.id);
    this.options.scheduleTick();
  };

  removeTile = (id: string): void => this.dropTile(id);

  /** A new decoder for the same clip: it resumes the moves of the tile's course the old one did not land, once. */
  restartTile = (id: string, port: Decoder): void => {
    const old = this.tiles.get(id);
    const t = this.tab;
    const course = old && !old.failed && t && t.tiles.length < 2 ? old.retire() : new TileCourse();
    this.dropTile(id);
    this.newTile(id, port, course, true);
    this.syncCore.invalidate();
    this.positionOpening(id);
    this.options.scheduleTick();
  };

  /**
   * Paused, `k` pictures from the target: a single clip steps its decoder (held while it opens or seeks), a Compare
   * group moves its shared timeline k clock frames and maps each tile there.
   */
  step = (k: number): void => {
    const t = this.tab;
    if (!t || t.playing || !Number.isSafeInteger(k) || k === 0) return;
    const id = tabClockId(t);
    if (t.tiles.length >= 2) {
      const frame = Math.max(0, Math.min(t.maxFrame >= 0 ? t.maxFrame : Infinity, t.frame + k));
      if (frame === t.frame) return;
      this.reconcile(t, { seek: true, frame });
      this.emit('intent', { id, frame });
      return;
    }
    const tile = this.tiles.get(id);
    const p = tile?.port;
    if (!tile || !p) return;
    if (tile.opening) {
      tile.course.step(k);
      return;
    }
    try {
      tile.clearEnd();
      const want = tile.queue.enqueue(
        { ...this.controlsOf(t, id, false), step: k },
        this.options.clock.now(),
        seekPending(p),
        factsOf(p).amendable,
      );
      if (want) this.dispatchWant(tile, want);
    } catch (err) {
      this.options.log(`decoder ${id}: ${String(err)}`);
    }
    this.options.scheduleTick();
  };

  /**
   * Paused, puts one tile on its own `frame` through its operation queue, as any seek. 'sent': the 'landed' event
   * naming its request answers it, and requestPending turns false when a later move superseded it; 'landed' here: the tile
   * already shows that landing, or its decoder landed it before this returned; 'waiting': ask again once the tile runs
   * paused; null: no live tile.
   */
  requestFrame = (id: string, frame: number): FrameRequest | null => {
    const t = this.tab;
    const tile = this.tiles.get(id);
    const p = tile?.port;
    if (!t || !tile || !p || tile.failed || !t.tiles.includes(id)) return null;
    if (t.playing || tile.waiting) return { kind: 'waiting' };
    const k = Math.max(0, Math.round(frame));
    const last = tile.queue.landed;
    if (last && last.frame === k && tile.course.confirmed?.frame === k && !tile.queue.hasPendingPos && !seekPending(p))
      return { kind: 'landed', frame: k, receipt: last.receipt };
    let request: number;
    try {
      tile.clearEnd();
      const want = tile.queue.enqueue(
        { ...this.controlsOf(t, id, false), pos: { frame: k } },
        this.options.clock.now(),
        seekPending(p),
      );
      request = tile.queue.lastRequest;
      if (want) this.dispatchWant(tile, want);
    } catch (err) {
      this.options.log(`decoder ${id}: ${String(err)}`);
      return null;
    }
    this.options.scheduleTick();
    // A tile dropped meanwhile disposed its queue: nothing of it is pending.
    const now = tile.queue.status(request);
    if (typeof now === 'object') return { kind: 'landed', frame: now.frame, receipt: now.receipt };
    return now === 'pending' ? { kind: 'sent', request } : null;
  };

  /** Whether a request requestFrame sent is still on its way: false once it landed, or a later move superseded it. */
  requestPending = (id: string, request: number): boolean => this.tiles.get(id)?.queue.status(request) === 'pending';

  /** The picture the tile's last landed position showed, relative to its clip's first one. */
  committedOf = (id: string): PictureAnchor | null => this.tiles.get(id)?.course.confirmed?.anchor ?? null;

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
    if (!tab || id !== tabClockId(tab) || this.tiles.failed(id) || this.tiles.waiting(id) || !Number.isFinite(frame))
      return;
    if (tab.tiles.length >= 2 && this.options.targetOf(tab, id) === null) return;
    const max = Number(tab.maxFrame) >= 0 ? Number(tab.maxFrame) : Infinity;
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
    // An error leaves the picture before an unlanded seek; Play retries that seek, not the picture.
    const at = (reason === 'error' ? tile.queue.maskedTarget() : null) ?? (p ? frameOf(p) : NaN);
    tile.queue.noteStopped();
    // Play decides from where the superseding move lands.
    if (this.staleEnd(tile, reason)) return;
    if (Number.isFinite(at)) tile.ended(at, reason);
    else if (tile.waiting) tile.lifecycle = { kind: 'running' };
    const tab = this.tab;
    if (!tab || id !== tabClockId(tab)) return;
    const now = this.options.clock.now();
    for (const [other] of this.tiles.visible(tab)) {
      if (other === id) continue;
      const ot = this.tiles.get(other);
      try {
        if (ot) {
          const w = ot.queue.enqueue(this.controlsOf(tab, other, false), now);
          if (w) this.sendWant(ot, w);
        }
      } catch (error) {
        this.emit('error', { id: other, error });
      }
    }
    this.emit('ended', { id, info });
  };

  pump = (): void => {
    const tab = this.tab;
    if (!tab) return;
    const id = tabClockId(tab);
    const paced = this.group.paced;
    if (paced) {
      const { frame, from, max } = paced;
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
    const clockId = tabClockId(t);
    const playing = !this.tiles.failed(clockId) && (o.playing ?? t.playing);
    const now = o.now ?? this.options.clock.now();
    for (const id of o.ids || t.tiles) {
      const tile = this.tiles.get(id);
      const p = tile?.port;
      // Opening, joining, waiting-range, and behind tiles are managed by positionTile.
      if (!tile || !p || tile.waiting) continue;
      try {
        const target = this.time.decoderTarget(t, id, frame);
        const failed = tile.end?.reason === 'error';
        if (failed && id !== clockId) continue;

        const before = tile.queue.lastRequestedFrame ?? tile.queue.landedFrame;
        let seekTarget: SeekPos | null = null;

        if (o.record) {
          tile.queue.notePosition(target);
          const { course } = tile;
          if (o.renumbered && target !== null) tile.renumber(target);
          else if (course.confirmed && course.confirmed.frame !== target) course.confirmed = null;
        } else if (o.force || o.seek) {
          if (target === null) {
            tile.queue.clearPosition();
          } else if (
            o.force ||
            (o.explicit && tile.queue.pendingSteps.length > 0) ||
            (before !== target && !(o.kept && tile.queue.pendingSteps.length > 0))
          ) {
            const land = t.tiles.length < 2 && !playing && typeof before === 'number' ? Math.sign(target - before) : 0;
            tile.clearEnd();
            seekTarget = { frame: target, land, now: failed };
          }
        }

        if (!playing || target === null) {
          if (target === null) tile.queue.clearPosition();
          else if (
            !this.hidden &&
            o.tick &&
            !failed &&
            !seekTarget &&
            t.tiles.length >= 2 &&
            !decoderBusy(p) &&
            !tile.queue.hasPendingPos &&
            this.syncCore.correct(id, target, frameOf(p))
          ) {
            seekTarget = { frame: target };
          }
          const want = tile.queue.enqueue({ ...this.controlsOf(t, id, false), pos: seekTarget }, now, seekPending(p));
          if (want) this.dispatchWant(tile, want);
          continue;
        }

        this.syncCore.release(id);
        let wantPlaying = true;
        const held = tile.queue.heldSeek;
        // Steps held behind a held seek land before Play: the queue plays from where they land.
        if (!seekTarget && held && tile.queue.pendingSteps.length === 0) {
          tile.clearEnd();
          seekTarget = { ...held, now: true };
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
      } catch (err) {
        this.options.log(`decoder ${id}: ${String(err)}`);
      }
    }
    if (o.tick) {
      try {
        this.group.holdLagging(t, playing, o.now);
      } catch (err) {
        this.options.log(`lockstep: ${String(err)}`);
      }
    } else this.options.scheduleTick();
  };

  state = (): PlayerState =>
    realisedState({
      tab: this.tab,
      tiles: this.tiles,
      time: this.time,
      options: this.options,
      lagging: this.group.lagging,
      hidden: this.hidden,
    });

  /** What a Compare group's first start waits for (StartBarrier); null while its clock shows no picture. */
  startReadiness = (broken: (id: string) => boolean): StartReadiness | null =>
    this.tab ? this.group.startReadiness(this.tab, broken) : null;

  tick = (now: number): { busy: boolean } => {
    const tab = this.tab;
    if (!tab) return { busy: false };
    const clockId = tabClockId(tab);
    const visible = this.tiles.visible(tab);
    for (const [id] of visible) {
      const tile = this.tiles.get(id);
      if (tile && this.tab) this.join.positionTile(this.tab, tile, now);
    }

    const tickTile = ([id, p]: readonly [string, Decoder]) => {
      if (this.tiles.portOf(id) !== p) return;
      try {
        p.tick(now, id === clockId ? this.time.abRangeOf(tab, id, p) : null);
      } catch (error) {
        if (this.tiles.portOf(id) === p) {
          this.failTile(id, p, error);
        }
        return;
      }
      const tile = this.tiles.get(id);
      if (this.tiles.portOf(id) !== p || !this.tab || !tile) return;
      const shown = presented(p);
      if (shown && tile.opening && !this.join.canJoinGroup(this.tab, tile)) this.restoreTile(id);
      this.options.afterTileTick?.(id, p, shown);
    };
    try {
      const leader = visible.find(([id]) => id === clockId);
      if (leader) tickTile(leader);
      this.group.beginSync(tab, now);
      for (const tile of visible) if (tile[0] !== clockId) tickTile(tile);
      this.pollQueues(now);
      this.pump();
      if (this.tab) this.reconcile(this.tab, { tick: true, now });
      if (this.tab) this.join.correctDrift(this.tab, now);
    } finally {
      this.group.endTick();
    }
    const realised = this.state();
    this.emit('state', realised);
    return { busy: realised.busy };
  };

  dispose = (): void => {
    for (const id of [...this.tiles.keys()]) this.dropTile(id);
    this.syncCore.reset();
    for (const group of Object.values(this.listeners)) group.clear();
  };

  private emit<K extends keyof Events>(event: K, data: Events[K]): void {
    for (const cb of this.listeners[event]) cb(data);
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
    if (want.pos && !want.pos.step && !want.pos.anchor) tile.course.owed = null;
    if (want.playing) tile.course.confirmed = null;
    p.setWant(want, want.follow !== null ? this.group.followerClock(tile.id, p) : undefined);
    // A decoder may apply a want before setWant returns: its acknowledgement is read now, not a frame later.
    this.pollTile(tile, this.options.clock.now());
  }

  private pollQueues(now: number): void {
    for (const tile of [...this.tiles.values()]) this.pollTile(tile, now);
  }

  private pollTile(tile: TilePlayback, now: number): void {
    const p = tile.port;
    if (!p || tile.waiting || tile.failed || this.tiles.get(tile.id) !== tile) return;
    const have = p.portHave();
    const res = tile.queue.poll(have, now);
    const startT = p.portInfo()?.startT ?? 0;
    if (!res.ackedPos) tile.observe(have, startT);
    else {
      tile.land(res.ackedPos, have, startT);
      const { gen, frame, request, receipt } = res.ackedPos;
      this.emit('landed', { id: tile.id, gen, frame, request, receipt, settled: !tile.queue.hasPendingPos });
      if (this.tiles.get(tile.id) !== tile) return;
    }
    if (res.dispatch) {
      if (res.retried) this.options.log(`decoder ${tile.id}: operation ack timeout, retrying once`);
      this.dispatchWant(tile, res.dispatch);
    } else if (res.timedOut) {
      this.options.log(`decoder ${tile.id}: operation timed out after retry, marking failed`);
      this.failTile(tile.id, p, new Error(`Decoder ${tile.id} did not acknowledge operation`));
    }
  }

  private dropTile(id: string): void {
    const tile = this.tiles.get(id);
    tile?.dispose();
    this.tiles.delete(id);
    this.syncCore.release(id);
    if (tile?.port) this.emit('dropped', { id });
  }

  private failTile(id: string, p: Decoder, error: unknown): void {
    this.dropTile(id);
    const failed = this.newTile(id, null, new TileCourse());
    failed.lifecycle = { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
    const t = this.tab;
    try {
      // Its queue went with the tile: one last Want stops its sound.
      if (t) p.setWant({ gen: ++this.wantGen, pos: null, ...this.controlsOf(t, id, false), follow: null });
    } catch {
      /* Keep the original error. */
    }
    this.emit('error', { id, error });
  }

  private setup(t: TabIntent): void {
    const changed = this.syncCore.setup(t.tiles, tabClockId(t));
    if (!changed) return;
    for (const tile of this.tiles.values()) {
      if (t.tiles.includes(tile.id)) continue;
      tile.queue.cancel();
      tile.clearEnd();
    }
  }

  /**
   * Play's one start decision (transport.playFrom): true when Play starts over, at 0 or where a stop or an error left
   * off, and the tab moves there; false plays on from the picture the movement on its way lands on.
   */
  private playStart(t: TabIntent): boolean {
    const cid = tabClockId(t);
    const tile = this.tiles.get(cid);
    const p = tile?.port;
    if (!tile || !p || (tile.waiting && !tile.opening)) return false;
    if (t.tiles.length >= 2 && (tile.opening || (t.frame < t.maxFrame && this.options.targetOf(t, cid) === null)))
      return false;
    const end = tile.end;
    const restart = transport.playFrom({ ...startFacts(t, tile, p), start: 0, reason: end?.reason, stop: end?.frame });
    if (restart === null) return false;
    const start = Math.max(0, this.options.sharedFrameOf(t, cid, restart));
    if (tile.opening) {
      // An opening tile has no end yet: its restart is always the first picture.
      tile.course.owed = Object.freeze({
        seek: { picture: { anchor: pictureAnchor(0), frame: 0 }, land: 0 },
        steps: NO_STEPS,
      });
    } else {
      tile.clearEnd();
      const want = tile.queue.enqueue(
        { ...this.controlsOf(t, cid, true), pos: { frame: restart, now: true } },
        this.options.clock.now(),
      );
      if (want) this.dispatchWant(tile, want);
      this.reconcile(t, { force: true, frame: start, playing: true, ids: t.tiles.filter((id) => id !== cid) });
    }
    if (start !== t.frame) this.emit('intent', { id: cid, frame: start });
    return true;
  }

  /** An end nobody hears: the tab no longer plays, or a move the decoder has not applied supersedes it. */
  private staleEnd(tile: TilePlayback, reason: transport.EndReason): boolean {
    const p = tile.port;
    return reason !== 'error' && (!this.tab?.playing || (!!p && tile.queue.unapplied(p.portHave())));
  }

  /**
   * The controls of a tile the reconcile does not drive (opening, joining, parked or ended): paused, or playing once it
   * joins, at the rate, Loop, leader and visibility asked now. Only a change is sent, and a preroll on its way stays.
   */
  private standBy(t: TabIntent, tile: TilePlayback, now: number): void {
    const lc = tile.lifecycle;
    const want = this.send(tile, this.controlsOf(t, tile.id, lc.kind === 'joining'), now);
    if (want && lc.kind === 'joining' && tile.lifecycle === lc) tile.lifecycle = { ...lc, gen: want.gen };
  }

  private send(tile: TilePlayback, controls: Omit<OpRequest, 'pos'>, now: number): Want | null {
    try {
      const want = tile.queue.enqueue(controls, now);
      if (want) this.sendWant(tile, want);
      return want;
    } catch (err) {
      this.options.log(`decoder ${tile.id}: ${String(err)}`);
      return null;
    }
  }

  private newTile(id: string, port: Decoder | null, course: TileCourse, restart = false): TilePlayback {
    const tile = new TilePlayback(id, port, course, {
      nextGen: () => ++this.wantGen,
      now: this.options.clock.now(),
      ackTimeoutMs: this.ackTimeoutMs,
      restart,
    });
    this.tiles.set(id, tile);
    return tile;
  }

  /** The tick's opening step at once: a decoder that already shows a picture need not wait for the next frame. */
  private positionOpening(id: string): void {
    const t = this.tab;
    const tile = this.tiles.get(id);
    if (t && tile?.opening && t.tiles.includes(id)) this.join.positionTile(t, tile, this.options.clock.now());
  }

  private restoreTile(id: string): void {
    const tab = this.tab;
    const tile = this.tiles.get(id);
    const p = tile?.port;
    if (!tab || !tile || !p || !tile.waiting || !tab.tiles.includes(id)) return;
    const fresh = tile.opening && !tile.restarting && tile.queue.lastRequestedFrame === null;
    const joining = tile.joining || tile.behind;
    tile.lifecycle = { kind: 'running' };
    tile.queue.cancel();
    if (this.resume(tab, tile, p)) return;
    const target = this.time.decoderTarget(tab, id, tab.frame);
    const f = factsOf(p);
    // A new decoder whose first picture is its target already needs no second seek there.
    const onTarget = fresh && target !== null && f.shown === target && !f.pendingSeek && !f.stale;
    if (onTarget) {
      tile.queue.notePosition(target);
      if (joining) this.send(tile, this.controlsOf(tab, id, tab.playing), this.options.clock.now());
    }
    this.reconcile(tab, { force: !onTarget, ids: [id] });
    this.options.onRestored?.(id, tab);
  }

  /**
   * Puts an opened single-clip decoder on its course: the picture owed by its time, else the tab's request read now,
   * then the steps owed, then the controls asked last.
   */
  private resume(t: TabIntent, tile: TilePlayback, p: Decoder): boolean {
    const owed = tile.course.take();
    if (t.tiles.length >= 2 || !(owed || tile.restarting)) return false;
    const picture = owed?.seek?.picture;
    const at = picture ?? this.requestOf(t, tile.id, p);
    const land = owed?.seek?.land ?? 0;
    const steps = owed?.steps ?? NO_STEPS;
    const now = this.options.clock.now();
    try {
      tile.clearEnd();
      // Play after an owed picture or steps: they land paused, in order, then it plays from there. A clock already
      // running at the picture's own time can pass over it to a neighbour less than a tick later before the first draw.
      const playAfter = t.playing && (!!picture || steps.length > 0);
      const wants = [
        tile.queue.enqueue(
          { ...this.controlsOf(t, tile.id, t.playing && !playAfter), pos: { ...at, land, now: true } },
          now,
        ),
        ...steps.map((step) => tile.queue.enqueue({ ...this.controlsOf(t, tile.id, false), step }, now)),
        playAfter ? tile.queue.enqueue(this.controlsOf(t, tile.id, true), now) : null,
      ];
      for (const want of wants) if (want) this.dispatchWant(tile, want);
    } catch (err) {
      this.options.log(`decoder ${tile.id}: ${String(err)}`);
    }
    this.options.onRestored?.(tile.id, t);
    return true;
  }

  /**
   * What a same-clip replacement still opening owes once the tab asks for a new position: the tab's request, read when
   * it resumes, landing the way it was asked from the request before it (paused only, as every seek of a single clip).
   * The replacement has landed nothing to measure the way from.
   */
  private owedOnOpening(prev: TabIntent, t: TabIntent, tile: TilePlayback): Navigation<OwedSeek> | null {
    if (!tile.restarting || t.tiles.length >= 2 || t.playing) return null;
    const before = this.time.decoderTarget(prev, tile.id, prev.frame);
    const target = this.time.decoderTarget(t, tile.id, t.frame);
    if (before === null || target === null) return null;
    const land = Math.sign(target - before) || (tile.course.owed?.seek?.land ?? 0);
    return land ? Object.freeze({ seek: { picture: null, land }, steps: NO_STEPS }) : null;
  }

  /**
   * The tab's request lands by its frame number, as every seek of it does (two pictures can share one); a decoder that
   * still counts at a rate other than the clock's is put on the request's time instead.
   */
  private requestOf(t: TabIntent, id: string, p: Decoder): SeekPos {
    const frame = this.time.decoderTarget(t, id, t.frame) ?? 0;
    if (Math.abs(this.time.tileFpsOf(t, p) - this.time.clockFpsOf(t)) < 1e-6) return { frame };
    return { frame, anchor: pictureAnchor(this.time.clockSecOf(t)) };
  }
}

/** Where the clock tile stands for Play: playing already, with a movement still on its way, on the last picture. */
function startFacts(
  t: TabIntent,
  tile: TilePlayback,
  p: Decoder,
): { playing: boolean; pending: boolean; atEnd: boolean } {
  if (!tile.opening)
    return { playing: playingOf(p) === true, pending: seekPending(p) || tile.queue.hasPendingPos, atEnd: atEnd(p) };
  const owed = tile.course.owed;
  const picture = owed?.seek?.picture;
  const moving = !!owed && (owed.steps.length > 0 || (!!picture && picture.frame < t.maxFrame));
  return { playing: false, pending: moving, atEnd: t.maxFrame > 0 && t.frame >= t.maxFrame && !picture?.later };
}

export function createPlayer(options: Options): PlaybackCore {
  return new PlaybackCore(options);
}

export type Player = PlaybackCore;
