import type { ClipSpec, PageConfig, StateApi, WorkspaceState } from './legacy';

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;

export function clipsOf(cfg: PageConfig | null | undefined): ClipSpec[] {
  const c: PageConfig = cfg || {};
  if (Array.isArray(c.clips) && c.clips.length) {
    return (c.clips as unknown[]).filter((x): x is ClipSpec => isRec(x) && typeof x['id'] === 'string')
      .map((x) => ({ ...x }));
  }
  return [{ id: typeof c.clipId === 'string' ? c.clipId : 'A', name: typeof c.name === 'string' ? c.name : 'Video' }];
}

const CLIP_FIELDS = ['name', 'size', 'duration', 'fps', 'frames', 'width', 'height', 'hasAudio', 'native', 'codec',
  'kind', 'rotation', 'transcoded'];

export function descriptorOf(m: unknown): Record<string, unknown> {
  if (!isRec(m)) return {};
  const out: Record<string, unknown> = {};
  const clip = m['clip'];
  const src = isRec(clip) ? clip : m;
  for (const k of src === m ? CLIP_FIELDS : Object.keys(src)) if (src[k] !== undefined && k !== 'id') out[k] = src[k];
  return out;
}

export function numbersOf(meta: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRec(meta)) return out;
  for (const k of ['fps', 'frames', 'width', 'height', 'duration']) if (Number(meta[k]) > 0) out[k] = Number(meta[k]);
  return out;
}

export function readCfg(doc: Pick<Document, 'getElementById'> | null | undefined): PageConfig {
  const el = doc && typeof doc.getElementById === 'function' ? doc.getElementById('cfg') : null;
  if (!el) return {};
  try {
    const v: unknown = JSON.parse(el.textContent || '{}');
    return isRec(v) ? v : {};
  } catch { return {}; }
}

export const isSequence = (clip: ClipSpec | null | undefined, cfg: PageConfig | null | undefined): boolean =>
  !!(clip && (clip['frameMeta'] || clip['kind'] === 'sequence')) || !!(cfg && cfg.sequence);

export function sessionIds(m: unknown): string[] {
  const ids: string[] = [];
  const list = isRec(m) && Array.isArray(m['clips']) ? m['clips'] as unknown[] : [];
  const known = new Set(list.map((c) => (isRec(c) ? c['clipId'] || c['id'] : c))
    .filter((id): id is string => typeof id === 'string'));
  const order = isRec(m) && Array.isArray(m['order']) ? m['order'] as unknown[] : [];
  for (const id of order) if (typeof id === 'string' && known.has(id) && !ids.includes(id)) ids.push(id);
  for (const id of known) if (!ids.includes(id)) ids.push(id);
  return ids;
}

/** Returns `ws` itself when nothing changes, so a page that booted with the host's clips changes nothing. */
export function applySessionState(S: StateApi, ws: WorkspaceState, ids: readonly string[],
  o: { capture?: boolean | undefined; maxVideos?: number | undefined } = {}): WorkspaceState {
  if (!ids.length) return ws;
  let next = ws;
  const t0 = S.getTab(next);
  const max = o.maxVideos;
  if (typeof max === 'number' && Number.isInteger(max) && max >= Math.max(2, ids.length) && t0.maxVideos !== max) {
    next = { ...next, tabs: next.tabs.map((t) => (t.id === t0.id ? { ...t, maxVideos: max } : t)) };
  }
  const capture0 = S.getTab(next).capture;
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
  const a = S.getTab(ws), b = S.getTab(next);
  const same = a.tiles.join('\n') === b.tiles.join('\n') && a.capture === b.capture && a.maxVideos === b.maxVideos;
  return same ? ws : next;
}
