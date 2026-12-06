export type FolderEntryKind = 'up' | 'dir' | 'video' | 'file';
export type FolderColumn = 'duration' | 'size' | 'modified' | 'none';

export interface FolderEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: FolderEntryKind;
}

export interface FolderMeta {
  readonly duration?: number | null;
  readonly size?: number | null;
  readonly mtime?: number | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly codec?: string | null;
}

export const FOLDER_COLUMNS: readonly FolderColumn[] = ['duration', 'size', 'modified', 'none'];
export const COLUMN_LABEL: { readonly [K in FolderColumn]: string } = {
  duration: 'Duration', size: 'Size', modified: 'Modified', none: 'None',
};
const RAIL_WIDTH = { min: 176, max: 360, dflt: 218 } as const;

const pad = (x: number): string => String(x).padStart(2, '0');

export function fmtDuration(s: unknown): string {
  const n = Number(s);
  if (!(n > 0) || !Number.isFinite(n)) return '—';
  const t = Math.round(n);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = t % 60;
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

export function fmtSize(b: unknown): string {
  const n = Number(b);
  if (!(n >= 0) || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtModified(ms: unknown, now: number = Date.now()): string {
  const n = Number(ms);
  if (!(n > 0)) return '—';
  const d = new Date(n);
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === today.getFullYear()) return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function colText(e: { readonly kind: string }, meta: FolderMeta | undefined, column: FolderColumn): string {
  if (column === 'none' || e.kind === 'up') return '';
  const m = meta ?? {};
  if (column === 'modified') return fmtModified(m.mtime);
  if (e.kind === 'dir') return '';
  if (column === 'size') return fmtSize(m.size);
  return e.kind === 'video' ? fmtDuration(m.duration) : '';
}

export function filterEntries<E extends { readonly name: string; readonly kind: string }>(
  entries: readonly E[], { q = '', playable = true }: { readonly q?: string; readonly playable?: boolean } = {},
): E[] {
  const needle = q.trim().toLowerCase();
  return entries.filter((e) => {
    if (e.kind === 'up') return !needle;
    if (playable && e.kind === 'file') return false;
    return !needle || e.name.toLowerCase().includes(needle);
  });
}

/** `index` is 0-based. */
export const posText = (index: number, count: number): string => (index >= 0 && count > 0 ? `${index + 1}/${count}` : '');
export const capsuleShown = (index: number, count: number): boolean => index >= 0 && count > 1;

export function clampWidth(w: unknown): number {
  const n = Math.round(Number(w));
  return Number.isFinite(n) && n > 0 ? Math.max(RAIL_WIDTH.min, Math.min(RAIL_WIDTH.max, n)) : RAIL_WIDTH.dflt;
}

export function hoverLines(kind: FolderEntryKind, m: FolderMeta): readonly [string, string] {
  const l1 = [kind === 'video' ? fmtDuration(m.duration) : null, fmtSize(m.size), fmtModified(m.mtime)].filter((x) => x !== null).join(' · ');
  const l2 = [m.width && m.height ? `${m.width}×${m.height}` : '', m.codec ? String(m.codec).toUpperCase() : ''].filter(Boolean).join(' · ');
  return [l1, l2];
}
