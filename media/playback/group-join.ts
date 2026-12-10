import { factsOf, type Decoder, type Want } from './decoder-port';
import type { OpRequest } from './operation-queue';
import {
  hasWantPort,
  playingOf,
  presented,
  readyWithoutPictureCounter,
  type Options,
  type Reconcile,
  type TabIntent,
  type TileSet,
} from './player-model';
import * as syncApi from './sync';
import type { TabTime } from './tab-time';
import { JoinTimings, type TilePlayback } from './tile-playback';
import * as timeline from './timeline';

/** What the group join asks of the playback core. */
export interface JoinHost {
  readonly options: Options;
  readonly tiles: TileSet;
  readonly time: TabTime;
  controlsOf(t: TabIntent, id: string, playing: boolean): Omit<OpRequest, 'pos'>;
  sendWant(tile: TilePlayback, want: Want): void;
  restoreTile(id: string): void;
  failTile(id: string, p: Decoder, error: unknown): void;
  applySettings(p: Decoder, t: TabIntent): void;
  reconcile(t: TabIntent, o: Reconcile): void;
}

export interface JoinLimits {
  readonly openingMs: number;
  readonly holdingMs: number;
  readonly ackMs: number;
  readonly maxPrerollAttempts: number;
}

/**
 * How a tile joins a playing Compare group (ADR 0007): it opens, prerolls ahead of the clock, holds, then plays once
 * the clock reaches it; a tile that cannot keep up waits for its range or stays behind until the group pauses.
 */
export class GroupJoin {
  private readonly timings = new JoinTimings();
  private readonly drift = new syncApi.DriftPolicy();
  private readonly options: Options;
  private readonly tiles: TileSet;
  private readonly time: TabTime;

  constructor(
    private readonly host: JoinHost,
    private readonly limits: JoinLimits,
  ) {
    this.options = host.options;
    this.tiles = host.tiles;
    this.time = host.time;
  }

  canJoinGroup(t: TabIntent, tile: TilePlayback): boolean {
    const p = tile.port;
    if (!p || !hasWantPort(p) || typeof p.syncState !== 'function' || typeof p.setFollowerMode !== 'function')
      return false;
    if (!t.playing || !t.tiles.includes(tile.id)) return false;
    const leader = syncApi.leaderOf(t.tiles, t.clockId, tile.id);
    const lt = leader === null ? undefined : this.tiles.get(leader);
    return !!lt?.port && !lt.waiting && !lt.failed && !lt.end;
  }

  maybeSupersedeJoin(t: TabIntent, tile: TilePlayback, now: number): void {
    const lc = tile.lifecycle;
    if (lc.kind !== 'prerolling' && lc.kind !== 'holding') return;
    const p = tile.port;
    if (!p) return;
    const dueSec = this.time.clockSecOf(t);
    const leadSec = this.timingOf(tile.id, p).leadSec(this.options.rateNow());
    const loop = this.time.loopOf(t);
    const step = syncApi.joinStep(lc.targetSec, dueSec, leadSec, lc.kind === 'prerolling', {
      tickSec: Math.max(1 / this.time.clockFpsOf(t), 1 / this.time.tileFpsOf(t, p)) * this.options.rateNow(),
      loop,
    });
    if (step === 'retry') this.preroll(t, tile, now, 0);
  }

  preroll(t: TabIntent, tile: TilePlayback, now: number, attempts = 0, ackRetries = 0): void {
    const p = tile.port!;
    if (attempts >= this.limits.maxPrerollAttempts) {
      this.park(t, tile, now, { kind: 'behind', since: now });
      return;
    }
    const leadSec = this.timingOf(tile.id, p).leadSec(this.options.rateNow());
    const pred = this.time.predictForTile(t, tile.id, p, leadSec);
    if (pred.tileFrame === null) {
      this.park(t, tile, now, { kind: 'waiting-range' });
      return;
    }
    const frame = pred.tileFrame;
    try {
      tile.queue.cancel();
      const want = tile.queue.enqueue({ ...this.host.controlsOf(t, tile.id, false), pos: { frame, now: true } }, now);
      if (!want) return;
      this.host.sendWant(tile, want);
      tile.lifecycle = {
        kind: 'prerolling',
        frame,
        targetSec: pred.sec,
        gen: want.gen,
        sentAt: now,
        attempts,
        ackRetries,
      };
    } catch (err) {
      this.options.log(`decoder ${tile.id} preroll: ${String(err)}`);
      this.host.restoreTile(tile.id);
    }
  }

  /** Nothing counts as positioned until its decoder acknowledged it. */
  positionTile(t: TabIntent, tile: TilePlayback, now: number): void {
    const p = tile.port;
    if (!p) return;
    const lc = tile.lifecycle;

    if (lc.kind === 'opening') {
      this.host.applySettings(p, t);
      if (this.canJoinGroup(t, tile)) {
        if (presented(p) && !factsOf(p).pendingSeek) {
          this.preroll(t, tile, now, 0);
          return;
        }
      } else if (presented(p) || readyWithoutPictureCounter(p)) {
        this.host.restoreTile(tile.id);
        return;
      }
      if (now - lc.since >= this.limits.openingMs) {
        if (lc.retries < 1) {
          this.options.log(`decoder ${tile.id}: opening timed out, retrying once`);
          tile.lifecycle = { ...lc, since: now, retries: lc.retries + 1 };
          if (factsOf(p).ready) p.seekFrame?.(0);
        } else {
          this.options.log(`decoder ${tile.id}: opening timed out after retry, marking failed`);
          this.host.failTile(tile.id, p, new Error(`Decoder ${tile.id} timed out while opening`));
        }
      }
      return;
    }

    if (lc.kind === 'waiting-range') {
      if (!this.canJoinGroup(t, tile)) {
        this.host.restoreTile(tile.id);
        return;
      }
      const leadSec = this.timingOf(tile.id, p).leadSec(this.options.rateNow());
      if (this.time.predictForTile(t, tile.id, p, leadSec).tileFrame !== null) this.preroll(t, tile, now, 0);
      return;
    }

    if (lc.kind === 'behind') {
      if (!t.playing) this.host.restoreTile(tile.id);
      return;
    }

    if (lc.kind === 'joining') {
      if (!this.canJoinGroup(t, tile)) {
        this.host.restoreTile(tile.id);
        return;
      }
      if (p.portHave!().applied.controls === lc.gen) {
        tile.lifecycle = { kind: 'running' };
        return;
      }
      if (now - lc.sentAt >= this.limits.ackMs) {
        if (lc.retries < 1) {
          this.options.log(`decoder ${tile.id}: join ack timed out, retrying once`);
          this.joinGroup(t, tile, now, lc.retries + 1);
        } else {
          this.options.log(`decoder ${tile.id}: join ack timed out after retry, marking failed`);
          this.host.failTile(tile.id, p, new Error(`Decoder ${tile.id} did not acknowledge join`));
        }
      }
      return;
    }

    if (lc.kind !== 'prerolling' && lc.kind !== 'holding') return;
    if (!this.canJoinGroup(t, tile)) {
      this.host.restoreTile(tile.id);
      return;
    }

    const dueSec = this.time.clockSecOf(t);
    const timing = this.timingOf(tile.id, p);
    const rate = this.options.rateNow();
    const leadSec = timing.leadSec(rate);
    const loop = this.time.loopOf(t);
    const tileFps = this.time.tileFpsOf(t, p);
    const tickSec = Math.max(1 / this.time.clockFpsOf(t), 1 / tileFps) * rate;
    let targetSec: timeline.TimelineSec;
    let frame: timeline.TileFrame;
    let step: syncApi.JoinStep;

    if (lc.kind === 'prerolling') {
      if (p.portHave!().applied.pos !== lc.gen) {
        if (now - lc.sentAt >= this.limits.ackMs) {
          if (lc.ackRetries < 1) {
            this.options.log(`decoder ${tile.id}: preroll ack timed out, retrying once`);
            this.preroll(t, tile, now, lc.attempts, lc.ackRetries + 1);
          } else {
            this.options.log(`decoder ${tile.id}: preroll ack timed out after retry, marking failed`);
            this.host.failTile(tile.id, p, new Error(`Decoder ${tile.id} did not acknowledge preroll`));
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
      if (now - lc.since >= this.limits.holdingMs) {
        this.options.log(`decoder ${tile.id}: hold timed out, retrying preroll`);
        this.preroll(t, tile, now, lc.attempts + 1);
        return;
      }
      step = syncApi.joinStep(targetSec, dueSec, leadSec, false, { tickSec, loop });
    }

    if (step === 'join') this.joinGroup(t, tile, now);
    else if (step === 'retry') {
      if (dueSec > targetSec) timing.missed();
      this.options.log(
        `decoder ${tile.id}: prerolled ${frame} (${targetSec.toFixed(3)}s) but clock is at ${dueSec.toFixed(3)}s, prerolling again`,
      );
      this.preroll(t, tile, now, lc.attempts + 1);
    }
  }

  correctDrift(t: TabIntent, now: number): void {
    if (!t.playing || t.tiles.length < 2) return;
    const dueSec = this.time.clockSecOf(t);
    for (const id of t.tiles) {
      const tile = this.tiles.get(id);
      const p = tile?.port;
      if (!tile || !p || tile.lifecycle.kind !== 'running' || !this.canJoinGroup(t, tile)) continue;
      const f = factsOf(p);
      if (f.playing !== true || f.pendingSeek || f.stale || f.phase !== 'playing') continue;
      if (this.time.decoderTarget(t, id, t.frame) === null) continue;
      const shownSec =
        f.shown === null
          ? null
          : timeline.tileFrameToSec(
              timeline.tileFrame(f.shown),
              this.time.tileFpsOf(t, p),
              this.options.offsetOf(t, id),
            );
      if (!this.drift.late({ shownSec, dueSec })) continue;
      this.options.log(
        `decoder ${id}: ${f.shown} (${shownSec?.toFixed(3)}s) is late for ${dueSec.toFixed(3)}s, prerolling again`,
      );
      this.preroll(t, tile, now, 0);
    }
  }

  private timingOf(id: string, p: Decoder): syncApi.JoinTiming {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    return this.timings.of(id, info?.kind);
  }

  /** Paused outside the group: until its range comes ('waiting-range') or the group pauses ('behind'). */
  private park(t: TabIntent, tile: TilePlayback, now: number, lifecycle: TilePlayback['lifecycle']): void {
    const p = tile.port!;
    tile.queue.cancel();
    tile.lifecycle = lifecycle;
    if (lifecycle.kind === 'behind')
      this.options.log(`decoder ${tile.id}: too slow to keep up with group playback, marking behind`);
    try {
      const w = tile.queue.enqueue({ ...this.host.controlsOf(t, tile.id, false), pos: null }, now);
      if (w) this.host.sendWant(tile, w);
    } catch (err) {
      this.options.log(`decoder ${tile.id} ${lifecycle.kind}: ${String(err)}`);
    }
    if (playingOf(p) === true) p.pause?.();
  }

  private joinGroup(t: TabIntent, tile: TilePlayback, now: number, retries = 0): void {
    const p = tile.port!;
    this.timingOf(tile.id, p).joined();
    try {
      tile.queue.cancel();
      const want = tile.queue.enqueue({ ...this.host.controlsOf(t, tile.id, true), pos: null }, now);
      if (!want) {
        tile.lifecycle = { kind: 'running' };
        return;
      }
      this.host.sendWant(tile, want);
      // Do not publish 'running' until the port acknowledges playing: true (ADR 0007).
      tile.lifecycle = { kind: 'joining', gen: want.gen, sentAt: now, retries };
    } catch (err) {
      this.options.log(`decoder ${tile.id} join: ${String(err)}`);
      tile.lifecycle = { kind: 'running' };
      this.host.reconcile(t, { force: true, ids: [tile.id] });
    }
  }
}
