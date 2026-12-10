import { factsOf } from './decoder-port';
import {
  playingOf,
  presented,
  seekPending,
  tabClockId,
  type Options,
  type PlayerState,
  type TabIntent,
  type TileSet,
} from './player-model';
import type { TabTime } from './tab-time';

/** What the realised state reads of the playback core. */
export interface StateSource {
  readonly tab: TabIntent | undefined;
  readonly tiles: TileSet;
  readonly time: TabTime;
  readonly options: Options;
  readonly lagging: string | null;
  readonly hidden: boolean;
}

/** The realised playback: what each tile shows and owes, the clock tile's phase, and whether the group settled. */
export function realisedState(src: StateSource): PlayerState {
  const { tab, tiles, time } = src;
  const shown: PlayerState['shown'] = Object.create(null);
  const landedGen: PlayerState['landedGen'] = Object.create(null);
  const target: PlayerState['target'] = Object.create(null);
  const outOfRange: PlayerState['outOfRange'] = Object.create(null);
  if (!tab) {
    return {
      shown,
      phase: 'idle',
      landedGen,
      target,
      outOfRange,
      loading: [],
      previewed: [],
      behind: [],
      lagging: null,
      settled: true,
      busy: false,
      owesFrame: false,
    };
  }

  const loading = waitingTiles(src, tab);
  const previewed = loading.filter((id) => factsOf(tiles.portOf(id)).previewReady);
  const behind = tab.tiles.filter((id) => tiles.get(id)?.behind === true);
  const clockId = tabClockId(tab);
  const leader = tiles.portOf(clockId);
  const endReason = tiles.failed(clockId) ? 'error' : tiles.get(clockId)?.end?.reason;
  const phase =
    tiles.waiting(clockId) && !tiles.get(clockId)?.behind
      ? 'loading'
      : endReason === 'natural'
        ? 'ended'
        : (endReason ??
          (loading.includes(clockId) && !presented(leader)
            ? 'loading'
            : leader && (seekPending(leader) || tiles.get(clockId)?.queue.hasPendingPos)
              ? 'seeking'
              : ((leader && factsOf(leader).phase) ?? (leader ? (playingOf(leader) ? 'playing' : 'paused') : 'idle'))));
  let working = tab.playing && !tiles.failed(clockId);
  let settled = true;
  for (const id of tab.tiles) {
    const tile = tiles.get(id);
    const p = tile?.port ?? undefined;
    const want = time.decoderTarget(tab, id, tab.frame);
    outOfRange[id] = want === null;
    const masked = tile ? tile.queue.maskedTarget() : null;
    target[id] = masked ?? want;
    const f = factsOf(p);
    shown[id] = f.shown;
    landedGen[id] = tile?.queue.landedGen ?? null;
    const pending = (tile ? tile.loading || tile.queue.hasPendingPos : false) || (p ? f.busy : false);
    working ||= pending;
    settled &&=
      !!p && !tile?.failed && (want === null || (!pending && (!Number.isFinite(f.frame) || f.frame === want)));
  }
  // A shown ring must be looked at again: decoder facts can say 'seeking' while the decoder calls itself settled.
  return {
    shown,
    phase,
    endReason,
    landedGen,
    target,
    loading,
    previewed,
    behind,
    outOfRange,
    lagging: src.lagging,
    settled,
    busy: (working || loading.length > 0) && !src.hidden,
    owesFrame: loading.length > 0,
  };
}

function waitingTiles(src: StateSource, t: TabIntent): string[] {
  return src.tiles
    .visible(t)
    .filter(([id, p]) => {
      const tile = src.tiles.get(id);
      if (tile?.loading) return true;
      if (tile?.lifecycle.kind === 'waiting-range' || tile?.behind) return false;
      if (src.options.targetOf(t, id) === null) return false;
      if (tile?.queue.hasPendingPos) return true;
      const f = factsOf(p);
      if (f.phase !== null) {
        if (f.phase === 'loading' || f.phase === 'seeking') return true;
        if (f.phase === 'playing') return f.waitingPicture;
        if (f.phase !== 'paused') return false;
      } else if (f.playing) return false;
      return f.owesFrame;
    })
    .map((e) => e[0]);
}
