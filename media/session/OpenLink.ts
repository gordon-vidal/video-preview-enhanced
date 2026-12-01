import type { OpenLink } from './contracts';

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;

function parseClock(text: string): number {
  const s = String(text).trim();
  if (!/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(s)) return NaN;
  const parts = s.split(':').map(Number);
  // "1:99" is a typo, not 2:39.
  if (parts.slice(1).some((x) => x >= 60)) return NaN;
  return parts.reduce((acc, part) => acc * 60 + part, 0);
}

/** `goto.frame` counts from 1. */
export function gotoLinkOf(goto: unknown): OpenLink | null {
  if (!isRec(goto)) return null;
  const frame = Number(goto['frame']);
  const t = Number(goto['t']);
  const mode = typeof goto['mode'] === 'string' && goto['mode'] ? goto['mode'] : undefined;
  const withMode = mode !== undefined ? { mode } : {};
  if (goto['frame'] !== undefined && goto['frame'] !== null && Number.isInteger(frame) && frame >= 1) {
    return { kind: 'frame', frame: frame - 1, ...withMode };
  }
  if (goto['t'] !== undefined && goto['t'] !== null && Number.isFinite(t) && t >= 0) return { kind: 'time', seconds: t, ...withMode };
  return mode !== undefined ? { kind: 'layout', mode } : null;
}

/** `#frame=` counts from 1. */
function fragmentLinkOf(hash: string | null | undefined): OpenLink | null {
  if (!hash) return null;
  for (const part of String(hash).replace(/^#/, '').split('&')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    let val = part.slice(eq + 1);
    try { val = decodeURIComponent(val); } catch { /* keep the raw text */ }
    if (key === 't') {
      const t = parseClock(val.replace(/s$/, ''));
      if (Number.isFinite(t) && t >= 0) return { kind: 'time', seconds: t };
    } else if (key === 'frame' && /^\d+$/.test(val.trim()) && Number(val) >= 1) {
      return { kind: 'frame', frame: Number(val) - 1 };
    }
  }
  return null;
}

/** What the page opens on: the host's goto beats the URL fragment, also when it names only a layout (then nothing). */
export function openLinkOf(goto: unknown, hash: string | null | undefined): OpenLink | null {
  const link = gotoLinkOf(goto);
  if (link) return link.kind === 'layout' ? null : link;
  return fragmentLinkOf(hash);
}
