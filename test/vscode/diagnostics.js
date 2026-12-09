'use strict';
// What a failed or timed-out layer-3 check prints and saves (test/vscode/scenarios.js): the problems, the expected and
// actual values a check recorded (lib.recorder's ok.expect), the last page state with its pane size, and the case's
// recent VPE log. Everything is read from the log lines of the case, so a failure explains itself without a rerun.

const LOG_LINES = 40;
const LOG_WIDTH = 220;
const VALUE_WIDTH = 300;

/** The page's `state` reply (media/debug-probe.js) and Compare's replies; each line carries one snapshot. */
const SNAPSHOTS = [
  { kind: 'state', marker: 'webview: state ', json: true },
  { kind: 'compare playback', marker: 'compare playback ', json: true },
  { kind: 'compare ui', marker: 'compare ui ', json: true },
  { kind: 'compare report', marker: 'webview: compare report ', json: false },
];
const REPLY_LINE = /webview: (?:state|thumb|telemetry|report|compare (?:report|ui|playback)) |^.*compare (?:ui|playback) \{/;

const STATE_KEYS = ['message', 'hint', 'frame', 't', 'playing', 'firstShown', 'vmode', 'amode', 'toast', 'status', 'notice', 'eof', 'stageClass', 'video', 'canvas'];

/** The fields of a page state that say what the player was doing. */
function brief(state) {
  const out = {};
  for (const key of STATE_KEYS) if (state && state[key] !== undefined && state[key] !== '') out[key] = state[key];
  return out;
}

const round = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : n);
const size = (w, h) => `${round(w)}x${round(h)}`;
const rectText = (r) => (Array.isArray(r) && r.length >= 4 ? `${size(r[2], r[3])}@${round(r[0])},${round(r[1])}` : null);

/** The pane's size from whatever a snapshot has: viewport, stage and canvas of a page state; the stage of Compare's replies. */
function paneSize(kind, data) {
  if (!data || typeof data !== 'object') return '';
  const parts = [];
  const add = (label, text) => { if (text) parts.push(`${label} ${text}`); };
  if (data.viewport && 'w' in data.viewport) add('viewport', size(data.viewport.w, data.viewport.h));
  if (Array.isArray(data.stageRect)) add('stage', rectText(data.stageRect));
  else if (Array.isArray(data.stage)) add('stage', rectText(data.stage) || (data.stage.length === 2 ? size(...data.stage) : null));
  else if (data.stage && typeof data.stage === 'object' && 'w' in data.stage) add('stage', size(data.stage.w, data.stage.h));
  else if (typeof data.stage === 'string') add('stage', data.stage);
  if (Array.isArray(data.canvasRect)) add('canvas', rectText(data.canvasRect));
  else if (Array.isArray(data.canvas)) add('canvas', size(data.canvas[0], data.canvas[1]));
  else if (typeof data.canvas === 'string') add('canvas', data.canvas);
  if (data.dpr !== undefined) add('dpr', String(round(data.dpr)));
  if (kind === 'compare report' && data.grid) add('grid', data.grid);
  return parts.join(', ');
}

const tileText = (t, i) => (t && typeof t === 'object'
  ? `${String.fromCharCode(65 + i)}:${[t.frame == null ? '-' : `#${t.frame}`, Array.isArray(t.size) ? size(t.size[0], t.size[1]) : null, t.decision, t.transport].filter(Boolean).join('/')}`
  : `${String.fromCharCode(65 + i)}:?`);

const kv = (text) => Object.fromEntries([...text.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));

/**
 * The newest snapshot of each kind in `lines` from index `from` on: `{ kind, data, line }` by kind, with the clip the
 * line is about (the leading `[name]`) for page states.
 */
function lastSnapshots(lines, from = 0) {
  const found = {};
  for (let i = lines.length - 1; i >= from && Object.keys(found).length < SNAPSHOTS.length; i--) {
    const line = lines[i];
    for (const { kind, marker, json } of SNAPSHOTS) {
      if (found[kind]) continue;
      const at = line.indexOf(marker);
      if (at < 0) continue;
      const rest = line.slice(at + marker.length);
      let data;
      if (json) { try { data = JSON.parse(rest); } catch { continue; } } else data = kv(rest);
      found[kind] = { kind, data, clip: /^\[([^\]]+)\]/.exec(line)?.[1] ?? null, index: i };
    }
  }
  return found;
}

const clip = (text, width) => (text.length > width ? `${text.slice(0, width - 1)}…` : text);

/** Values for a mismatch line: JSON, shortened. */
const show = (v) => clip(v === undefined ? 'undefined' : JSON.stringify(v), VALUE_WIDTH);

/** The last `max` log lines since `from` that are not snapshot replies (those are summarised separately). */
function logSlice(lines, from = 0, max = LOG_LINES) {
  const since = lines.slice(from);
  const kept = since.filter((l) => !REPLY_LINE.test(l));
  return { lines: kept.slice(-max).map((l) => clip(l, LOG_WIDTH)), total: since.length, omitted: since.length - kept.length, shown: Math.min(max, kept.length) };
}

/**
 * The dump for one failed check.
 * @param {{ name: string, problems?: string[], mismatches?: { what: string, expected: unknown, actual: unknown }[],
 *   lines?: string[], from?: number, waiting?: string | null, maxLines?: number, context?: boolean }} o
 * `context: false` leaves out the page state and the log (a later failure of a case that already printed them).
 */
function formatFailureDump({ name, problems = [], mismatches = [], lines = [], from = 0, waiting = null, maxLines = LOG_LINES, context = true }) {
  const out = [`--- diagnostics: ${name}`];
  for (const p of problems) out.push(`  problem: ${clip(p, 600)}`);
  if (waiting) out.push(`  waiting for: ${waiting}`);
  if (mismatches.length) {
    out.push('  expected vs actual:');
    for (const m of mismatches) out.push(`    ${m.what}: expected ${show(m.expected)}, actual ${show(m.actual)}`);
  }
  if (!context) { out.push('---'); return out.join('\n'); }
  const snaps = lastSnapshots(lines, from);
  const shot = snaps.state;
  if (shot) {
    out.push(`  last page state${shot.clip ? ` [${shot.clip}]` : ''}: ${clip(JSON.stringify(brief(shot.data)), 500)}`);
    const pane = paneSize('state', shot.data);
    if (pane) out.push(`    pane: ${pane}`);
  }
  for (const kind of ['compare playback', 'compare ui', 'compare report']) {
    const s = snaps[kind];
    if (!s) continue;
    const pane = paneSize(kind, s.data);
    const extra = kind === 'compare report' ? clip(JSON.stringify(s.data), 400) : Array.isArray(s.data.tiles) ? `tiles ${clip(s.data.tiles.map(tileText).join(' '), 400)}` : '';
    out.push(`  last ${kind}: ${[pane && `pane: ${pane}`, extra].filter(Boolean).join('; ')}`);
  }
  if (!Object.keys(snaps).length) out.push('  no page state in the log of this case (the page never answered)');
  const log = logSlice(lines, from, maxLines);
  out.push(`  log (last ${log.shown} of ${log.total} lines since the case started${log.omitted ? `; ${log.omitted} state/report replies left out` : ''}):`);
  for (const l of log.lines) out.push(`    ${l}`);
  out.push('---');
  return out.join('\n');
}

module.exports = { formatFailureDump, lastSnapshots, logSlice, paneSize, brief, LOG_LINES };
