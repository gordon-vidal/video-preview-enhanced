import type { Decoder } from './decoder-port';
import { playingOf, presented, tabClockId, type Options, type TabIntent, type TileSet } from './player-model';
import type { StartReadiness } from './start-barrier';
import * as syncApi from './sync';
import type { TabTime } from './tab-time';
import type { TilePlayback } from './tile-playback';

/** What the group sync reads of the playback core. */
export interface GroupSyncHost {
  readonly options: Options;
  readonly tiles: TileSet;
  readonly time: TabTime;
  tab(): TabIntent | undefined;
}

type Paced = { frame: number; from: number; max: number };

/**
 * A Compare group's shared clock: each tick's clock sample (or paced virtual clock), the followers' clocks, the
 * lockstep hold of a lagging group and the sound gate.
 */
export class GroupSync {
  readonly core: syncApi.Sync;
  private pacedNow: Paced | null = null;
  private laggingId: string | null = null;
  private readonly soundGate: syncApi.SoundGate;

  constructor(private readonly host: GroupSyncHost) {
    this.soundGate = new syncApi.SoundGate((err) => host.options.log(`group gate: ${String(err)}`));
    this.core = syncApi.createSync({ clock: host.options.clock });
  }

  /** This tick's virtual clock while the clock tile is outside its range, else null. */
  get paced(): Paced | null {
    return this.pacedNow;
  }

  get lagging(): string | null {
    return this.laggingId;
  }

  gateIntent(t: TabIntent): void {
    const { tiles, options } = this.host;
    this.soundGate.intent(
      t.playing && t.tiles.length >= 2 && !tiles.failed(tabClockId(t)),
      () => this.views(t, '', false).every((v) => !v.st || syncApi.readyToRun(v.st)),
      tiles.portOf(options.soundIdNow() ?? '') ?? null,
    );
  }

  /** The paused group's tiles in range that can still play (`broken`: the page knows one cannot); null: no clock picture. */
  startReadiness(t: TabIntent, broken: (id: string) => boolean): StartReadiness | null {
    const { options, tiles } = this.host;
    const clock = tiles.portOf(tabClockId(t));
    if (!clock || !presented(clock)) return null;
    const awaited = t.tiles.flatMap((id) => {
      const tile = tiles.get(id);
      const out = !tile?.port || tile.end?.reason === 'error' || broken(id) || options.targetOf(t, id) === null;
      return out ? [] : [tile];
    });
    return { ready: awaited.filter(canStart).length, total: awaited.length };
  }

  beginSync(t: TabIntent, now: number): void {
    const { options, tiles } = this.host;
    const cid = tabClockId(t);
    const c = tiles.portOf(cid);
    const outside =
      t.tiles.length >= 2 && !!t.playing && !!c && options.targetOf(t, cid) === null && playingOf(c) !== true;
    const fps = Number(t.fps) || 0;
    const r = this.core.pace({ active: outside, frame: t.frame, fps, rate: options.rateNow(), now });
    const max = Number(t.maxFrame) >= 0 ? Number(t.maxFrame) : Infinity;
    this.pacedNow = r && { frame: Math.max(0, Math.min(max, r.frame)), from: t.frame, max };
    this.core.begin(
      this.pacedNow ? { clockRel: this.pacedNow.frame / fps, clockOffset: 0, virtual: true } : this.sampleClock(),
    );
  }

  endTick(): void {
    this.pacedNow = null;
    this.core.end();
  }

  followerClock(id: string, p: Decoder): () => number {
    return () => {
      const st = p.syncState!();
      const t = this.host.tab();
      if (!t || st.startT === null) return st.pauseT;
      const c = this.host.tiles.portOf(tabClockId(t));
      if (!c || c === p) return st.pauseT;
      const v = this.core.followerTimeOf(
        { startT: st.startT, tileOffset: this.host.time.offsetSecOf(t, id, st.fps), fps: st.fps },
        () => this.sampleClock(),
      );
      return v === null ? st.pauseT : v;
    };
  }

  holdLagging(t: TabIntent, playing: boolean, now?: number): void {
    const { options, tiles } = this.host;
    const cid = tabClockId(t);
    const c = tiles.portOf(cid);
    if (!playing || t.tiles.length < 2 || !c || playingOf(c) !== true) {
      this.laggingId = this.core.lockstep(null).lagging;
      return;
    }
    const cs = c.syncState();
    const s = this.core.sample();
    if (!s || s.virtual) {
      this.laggingId = this.core.lockstep(null).lagging;
      return;
    }
    const followers = this.views(t, cid, true);
    const at = now ?? options.clock.now();
    const r = this.core.lockstep({
      clockKey: c,
      cs,
      clockRel: s.clockRel,
      clockOffset: s.clockOffset,
      followers,
      now: at,
    });
    this.laggingId = r.lagging;
    const sp = tiles.portOf(options.soundIdNow() ?? '') ?? null;
    this.soundGate.step(
      { ms: at, sec: s.clockRel, rate: options.rateNow(), fps: cs.fps, offCadence: r.offCadence },
      sp,
    );
    if (r.holdAt === null) return;
    c.holdAt(r.holdAt);
    if (sp && sp !== c && playingOf(sp) === true) sp.holdAt(sp.now());
  }

  private sampleClock(): syncApi.Sample | null {
    const t = this.host.tab();
    if (!t || t.tiles.length < 2) return null;
    const cid = tabClockId(t);
    const c = this.host.tiles.portOf(cid);
    const paced = this.core.pacedSec(t.frame, Number(t.fps));
    if (paced !== null) return { clockRel: paced, clockOffset: 0, virtual: true };
    if (!c) return null;
    const cs = c.syncState();
    if (cs.startT === null) return null;
    return {
      clockRel: syncApi.clockPosition(cs, () => c.now()),
      clockOffset: this.host.time.offsetSecOf(t, cid, cs.fps),
      virtual: false,
    };
  }

  /** The tiles' sync states; a joining, behind or out-of-range tile (or a paused one, `playing`) has none. */
  private views(t: TabIntent, skip: string, playing: boolean): syncApi.FollowerView[] {
    const { options, tiles } = this.host;
    return t.tiles.flatMap((id) => {
      const p = tiles.portOf(id);
      if (!p || id === skip) return [];
      const st =
        (!playing || playingOf(p) === true) && options.targetOf(t, id) !== null && !tiles.waiting(id)
          ? p.syncState()
          : null;
      return [{ key: p, id, st, tileOffset: st ? this.host.time.offsetSecOf(t, id, st.fps) : 0 }];
    });
  }
}

/** On its picture with no seek on its way and enough after it to play on; a tile with only sound has no picture to wait for. */
function canStart(tile: TilePlayback): boolean {
  const p = tile.port;
  if (!p || tile.waiting || tile.queue.hasPendingPos) return false;
  const st = p.syncState();
  return (syncApi.readyToRun(st) && !st.filling) || (st.shownT === null && st.seekTarget === null && presented(p));
}
