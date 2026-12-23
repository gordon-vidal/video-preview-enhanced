import { describe, expect, it } from 'vitest';
import { GroupSync, type GroupSyncHost } from '../../media/playback/group-sync';
import type { TileSync } from '../../media/playback/sync';

const READY: TileSync = {
  startT: 0,
  shownT: 0,
  pauseT: 0,
  seekTarget: null,
  nextQueuedT: 1 / 24,
  eof: false,
  gen: 1,
  fps: 24,
  shownCount: 1,
  current: true,
};

/** A paused comparison of tiles in these states, read by GroupSync as the playback core hands them over. */
function readiness(states: Readonly<Record<string, Partial<TileSync>>>) {
  const tiles = new Map(
    Object.entries(states).map(([id, over]) => [
      id,
      {
        waiting: null,
        end: null,
        queue: { hasPendingPos: false },
        port: { syncState: () => ({ ...READY, ...over }), portFacts: () => ({ presented: true }) },
      },
    ]),
  );
  const host = {
    options: { targetOf: () => 0 },
    tiles: { get: (id: string) => tiles.get(id), portOf: (id: string) => tiles.get(id)?.port ?? null },
  } as unknown as GroupSyncHost;
  const ids = [...tiles.keys()];
  const tab = { tiles: ids, clockId: ids[0] } as unknown as Parameters<GroupSync['startReadiness']>[0];
  return new GroupSync(host).startReadiness(tab, () => false);
}

describe('what a comparison waits for before it starts by itself', () => {
  it('counts a tile whose stream is still filling as not ready', () => {
    expect(readiness({ a: {}, b: { filling: true }, c: { filling: false } })).toEqual({ ready: 2, total: 3 });
  });

  it('counts a tile without its next picture as not ready, unless the file ends there', () => {
    expect(readiness({ a: {}, b: { nextQueuedT: null }, c: { nextQueuedT: null, eof: true } })).toEqual({
      ready: 2,
      total: 3,
    });
  });
});
