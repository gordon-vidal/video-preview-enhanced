import type { ClipSpec, PageConfig, WorkspaceState } from './types';
import { WorkspaceModel as S } from './WorkspaceModel';
import { isRec } from '../wire/schema';

export function clipsOf(cfg: PageConfig | null | undefined): ClipSpec[] {
  const c: PageConfig = cfg || {};
  if (Array.isArray(c.clips) && c.clips.length) {
    return (c.clips as unknown[])
      .filter((x): x is ClipSpec => isRec(x) && typeof x['id'] === 'string')
      .map((x) => ({ ...x }));
  }
  return [{ id: typeof c.clipId === 'string' ? c.clipId : 'A', name: typeof c.name === 'string' ? c.name : 'Video' }];
}

const CLIP_FIELDS = [
  'name',
  'size',
  'duration',
  'fps',
  'frames',
  'width',
  'height',
  'hasAudio',
  'native',
  'codec',
  'kind',
  'rotation',
  'transcoded',
];

export function descriptorOf(m: unknown): Record<string, unknown> {
  if (!isRec(m)) return {};
  const out: Record<string, unknown> = {};
  const clip = m['clip'];
  const src = isRec(clip) ? clip : m;
  for (const k of src === m ? CLIP_FIELDS : Object.keys(src)) if (src[k] !== undefined && k !== 'id') out[k] = src[k];
  return out;
}

export function readCfg(doc: Pick<Document, 'getElementById'> | null | undefined): PageConfig {
  const el = doc && typeof doc.getElementById === 'function' ? doc.getElementById('cfg') : null;
  if (!el) return {};
  try {
    const v: unknown = JSON.parse(el.textContent || '{}');
    return isRec(v) ? v : {};
  } catch {
    return {};
  }
}

export const isSequence = (clip: ClipSpec | null | undefined, cfg: PageConfig | null | undefined): boolean =>
  !!(clip && (clip['frameMeta'] || clip['kind'] === 'sequence')) || !!(cfg && cfg.sequence);

/** Returns `ws` itself when nothing changes, so a page that booted with the host's clips changes nothing. */
export function applySessionState(
  ws: WorkspaceState,
  ids: readonly string[],
  o: { capture?: boolean | undefined; maxVideos?: number | undefined } = {},
): WorkspaceState {
  if (!ids.length) return ws;
  let next = ws;
  const t0 = S.getTab(next);
  const max = o.maxVideos;
  if (typeof max === 'number' && Number.isInteger(max) && max >= Math.max(2, ids.length) && t0.maxVideos !== max) {
    next = { ...next, tabs: next.tabs.map((t) => (t.id === t0.id ? { ...t, maxVideos: max } : t)) };
  }
  const capture0 = S.getTab(next).capture;
  // One file for another is this tab opening another file: frame 0 and paused, never a Compare join.
  if (ids.length === 1) next = S.replaceVideo(next, ids[0] as string);
  // Add before removing (a tab never shows no video), with capture on so openVideo joins this tab.
  for (const id of ids) {
    if (S.getTab(next).tiles.includes(id)) continue;
    if (!S.getTab(next).capture) next = S.toggleCapture(next).state;
    next = S.openVideo(next, id).state;
  }
  for (const id of S.getTab(next).tiles.slice()) if (!ids.includes(id)) next = S.removeTile(next, id).state;
  ids.forEach((id, i) => {
    const from = S.getTab(next).tiles.indexOf(id);
    if (from >= 0 && from !== i) next = S.moveTile(next, from, i);
  });
  const capture = typeof o.capture === 'boolean' ? o.capture : capture0;
  if (S.getTab(next).capture !== capture) next = S.toggleCapture(next).state;
  const a = S.getTab(ws),
    b = S.getTab(next);
  const same = a.tiles.join('\n') === b.tiles.join('\n') && a.capture === b.capture && a.maxVideos === b.maxVideos;
  return same ? ws : next;
}
