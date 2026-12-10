import { applyLoop, factsOf, type Decoder, type Gen, type Want } from './decoder-port';
import { GroupJoin } from './group-join';
import { GroupSync } from './group-sync';
import { ACK_TIMEOUT_MS, type OpRequest } from './operation-queue';
import {
  atEnd,
  decoderBusy,
  frameOf,
  hasWantPort,
  playingOf,
  presented,
  readyWithoutPictureCounter,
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
import * as syncApi from './sync';
import { TabTime } from './tab-time';
import { HOLDING_TIMEOUT_MS, MAX_PREROLL_ATTEMPTS, OPENING_TIMEOUT_MS, TilePlayback } from './tile-playback';
import * as transport from './transport';

export { presented } from './player-model';
export type { CommitKind, Options, PlayerState, TabIntent } from './player-model';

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
  private readonly applied = new WeakMap<Decoder, { rate?: number; loop?: boolean }>();
  private readonly ackTimeoutMs: number;
  private readonly listeners: { [K in keyof Events]: Set<(event: Events[K]) => void> } = {
    state: new Set(),
    discontinuity: new Set(),
    ended: new Set(),
    landed: new Set(),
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
        applySettings: (p, t) => this.applySettings(p, t),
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
        const want = tile.queue.enqueue(
          this.controlsOf(t, tile.id, t.playing && !this.tiles.failed(tabClockId(t))),
          now,
        );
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
    this.group.gateIntent(t);
    const now = this.options.clock.now();
    if (kind !== 'presentation') {
      for (const [id, p] of this.tiles.visible(t)) {
        const tile = this.tiles.get(id);
        if (!tile) continue;
        if (tile.opening) {
          this.applySettings(p, t);
          if (readyWithoutPictureCounter(p)) this.restoreTile(id);
        } else if (kind === 'change' && tile.behind) {
          if (!t.playing) this.restoreTile(id);
          else this.join.preroll(t, tile, now, 0);
        } else if (kind === 'change' && (tile.lifecycle.kind === 'prerolling' || tile.lifecycle.kind === 'holding')) {
          if (!this.join.canJoinGroup(t, tile)) this.restoreTile(id);
          else this.join.maybeSupersedeJoin(t, tile, now);
        } else if (!hasWantPort(p)) {
          this.applySettings(p, t);
        }
      }
    }
    if (kind === 'play' && t.playing && this.restartAtEnd(t)) {
      this.options.scheduleTick();
      return;
    }
    this.reconcile(t, { record: kind === 'presentation', seek: kind !== 'presentation', force: kind === 'restart' });
  };

  addTile = (spec: { id: string }, port: Decoder): void => {
    this.newTile(spec.id, port);
    if (readyWithoutPictureCounter(port)) this.restoreTile(spec.id);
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
    if (readyWithoutPictureCounter(port)) this.restoreTile(id);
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
    const at = p ? frameOf(p) : NaN;
    tile.queue.noteStopped();
    if (Number.isFinite(at)) tile.ended(at, reason);
    else if (tile.waiting) tile.lifecycle = { kind: 'running' };
    const tab = this.tab;
    if (!tab || id !== tabClockId(tab)) return;
    const now = this.options.clock.now();
    for (const [other, port] of this.tiles.visible(tab)) {
      if (other === id) continue;
      const ot = this.tiles.get(other);
      try {
        if (ot && hasWantPort(port)) {
          const w = ot.queue.enqueue(this.controlsOf(tab, other, false), now);
          if (w) this.sendWant(ot, w);
        }
        port.pause?.();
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
    if (!o.tick) this.group.syncFollowers(t);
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
        p.tick?.(now);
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
    for (const tile of this.tiles.values()) tile.dispose();
    this.tiles.clear();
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
    if (hasWantPort(p)) {
      p.setWant!(want, want.follow !== null ? this.group.followerClock(tile.id, p) : undefined);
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
    if (want.playing) {
      if (is !== true) p.play?.();
    } else if (is === true) p.pause?.();
    // Synchronous legacy test stubs (no setWant/portHave, often driven with noRaf) land immediately.
    if (!factsOf(p).pendingSeek && !factsOf(p).stale)
      tile.queue.poll(this.legacyHave(tile, p), this.options.clock.now());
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
    try {
      p.pause?.();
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

  private restartAtEnd(t: TabIntent): boolean {
    const cid = tabClockId(t);
    const tile = this.tiles.get(cid);
    const p = tile?.port;
    if (!tile || !p || tile.waiting) return false;
    if (t.tiles.length >= 2 && t.frame < t.maxFrame && this.options.targetOf(t, cid) === null) return false;
    const pending = seekPending(p) || tile.queue.hasPendingPos;
    const end = tile.end;
    if (end?.reason === 'error') return false;
    const restart = transport.playFrom({
      playing: playingOf(p) === true,
      pending,
      atEnd: atEnd(p),
      start: 0,
      reason: end?.reason,
      stop: end?.frame,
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
    } catch (error) {
      this.options.log(String(error));
    }
  }

  private newTile(id: string, port: Decoder | null, restart = false): TilePlayback {
    const tile = new TilePlayback(
      id,
      port,
      {
        nextGen: () => ++this.wantGen,
        now: this.options.clock.now(),
        ackTimeoutMs: this.ackTimeoutMs,
      },
      restart,
    );
    this.tiles.set(id, tile);
    return tile;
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
    const target = this.time.decoderTarget(tab, id, tab.frame);
    const f = factsOf(p);
    // A new decoder whose first picture is its target already needs no second seek there.
    const onTarget = fresh && target !== null && f.shown === target && !f.pendingSeek && !f.stale;
    if (onTarget) tile.queue.notePosition(target);
    if (joining && hasWantPort(p) && onTarget) {
      try {
        const w = tile.queue.enqueue(this.controlsOf(tab, id, tab.playing), this.options.clock.now());
        if (w) this.sendWant(tile, w);
      } catch (err) {
        this.options.log(`decoder ${id}: ${String(err)}`);
      }
    }
    this.reconcile(tab, { force: !onTarget, ids: [id] });
    this.options.onRestored?.(id, tab);
  }
}

export function createPlayer(options: Options): PlaybackCore {
  return new PlaybackCore(options);
}

export type Player = PlaybackCore;
