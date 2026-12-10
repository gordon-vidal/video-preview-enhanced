import type { TileMessage } from './contracts';

/** The page's workspace (media/page/WorkspaceModel.ts), as a Compare tile message moves it. */
export interface TileStateApi<
  W,
  T extends { readonly tiles: readonly string[]; readonly capture: boolean; readonly playing: boolean },
> {
  getTab(ws: W): T;
  removeTile(ws: W, clipId: string): { state: W; toast?: string };
  replaceTile(ws: W, oldId: string, newId: string): W;
  replaceVideo(ws: W, clipId: string): W;
  seekFrame(ws: W, frame: number): W;
  togglePlay(ws: W): W;
  toggleCapture(ws: W): { state: W };
  openVideo(ws: W, clipId: string, opts: { label: string; forceNewTab?: boolean }): { state: W; toast: string };
}

/** The pure half of a Compare tile message: the next workspace and the toast that says so. */
export function applyTileMessage<
  W,
  T extends { readonly tiles: readonly string[]; readonly capture: boolean; readonly playing: boolean },
>(
  S: TileStateApi<W, T>,
  ws: W,
  msg: TileMessage,
  getClip: (id: string) => { readonly name?: string } | null | undefined,
): { state: W; toast: string } {
  const nameOf = (id: string): string => (msg.type !== 'removeVideo' && msg.label) || getClip(id)?.name || id;
  if (msg.type === 'removeVideo') {
    const r = S.removeTile(ws, msg.event.clipId);
    return { state: r.state, toast: r.state === ws ? '' : r.toast || 'Removed from Compare' };
  }
  if (msg.type === 'replaceTile') {
    const { oldId, clip, autoPlay } = msg.event;
    let next = S.replaceTile(ws, oldId, clip.id);
    if (autoPlay && next !== ws) {
      next = S.seekFrame(next, 0);
      if (!S.getTab(next).playing) next = S.togglePlay(next);
    }
    return { state: next, toast: next === ws ? '' : `Replaced with ${nameOf(clip.id)}` };
  }
  const { clip, compare } = msg.event;
  if (msg.replace) {
    const tab = S.getTab(ws);
    if (tab.tiles.length === 1 && !tab.capture) return { state: S.replaceVideo(ws, clip.id), toast: '' };
  }
  let state = ws;
  const wasCapture = S.getTab(state).capture;
  if (compare && !wasCapture) state = S.toggleCapture(state).state;
  const res = S.openVideo(state, clip.id, {
    label: nameOf(clip.id),
    ...(msg.forceNewTab ? { forceNewTab: true } : {}),
  });
  let next = res.state;
  if (compare && !wasCapture && S.getTab(next).capture) next = S.toggleCapture(next).state;
  return { state: next, toast: res.toast };
}

/** The fewest moveTile steps from one tile order to another: one move when one suffices. */
export function movesTo(from: readonly string[], to: readonly string[]): [number, number][] {
  const same = (a: readonly string[]): boolean => a.length === to.length && a.every((id, i) => id === to[i]);
  if (same(from)) return [];
  for (let i = 0; i < from.length; i++) {
    for (let j = 0; j < from.length; j++) {
      if (i === j) continue;
      const next = from.slice();
      next.splice(j, 0, ...next.splice(i, 1));
      if (same(next)) return [[i, j]];
    }
  }
  const moves: [number, number][] = [];
  const cur = from.slice();
  to.forEach((id, i) => {
    const k = cur.indexOf(id);
    if (k >= 0 && k !== i) {
      cur.splice(i, 0, ...cur.splice(k, 1));
      moves.push([k, i]);
    }
  });
  return moves;
}
