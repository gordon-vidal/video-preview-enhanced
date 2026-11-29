// Subtitle files to cues: text decoding, SRT, WebVTT, ASS / SSA, and the decoders' embedded text packets.
import type { CuePosition, StyledRun, TextCue } from './cue';

// The session core has no DOM lib; TextDecoder exists in every webview and in Node.
declare const TextDecoder: new (label?: string, options?: { fatal?: boolean }) => { decode(input: Uint8Array): string };

export type SubtitleFormat = 'srt' | 'vtt' | 'ass';

export interface ParsedSubtitles {
  readonly format: SubtitleFormat;
  readonly cues: readonly TextCue[];
}

/** A decoder's embedded text packet: libav gives ASS events in `ass`, plain text tracks in `text`. */
export interface EmbeddedTextPacket {
  readonly start: number;
  readonly end: number;
  readonly text?: string;
  readonly ass?: string;
}

type Style = { i: boolean; b: boolean; u: boolean; s: boolean; c: string };
type MutableRun = StyledRun;

const BOM = /^﻿/;

/** Bytes to text: UTF-8/UTF-16 BOMs, else UTF-8, falling back to windows-1252. */
export function decode(bytes: Uint8Array | ArrayBuffer): string {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  // UTF-16 without a BOM: mostly-ASCII text has a zero in every other byte.
  if (b.length >= 8) {
    let even = 0;
    let odd = 0;
    const n = Math.min(b.length & ~1, 4096);
    for (let i = 0; i < n; i += 2) { if (b[i] === 0) even++; if (b[i + 1] === 0) odd++; }
    if (odd > n / 2 * 0.4 && even < n / 2 * 0.05) return new TextDecoder('utf-16le').decode(b);
    if (even > n / 2 * 0.4 && odd < n / 2 * 0.05) return new TextDecoder('utf-16be').decode(b);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return new TextDecoder('windows-1252').decode(b);
  }
}

const TIME = /^\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,:](\d+))?\s*$/;
/** "01:02:03,456", "02:03.456" or "1:02:03.45" in seconds; NaN when malformed. */
export function parseTime(s: string): number {
  const m = TIME.exec(s);
  if (!m) return NaN;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(`0.${m[4]}`) : 0);
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '‎', rlm: '‏',
};
const unescape = (s: string): string => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
  if (e[0] === '#') {
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
  }
  return ENTITIES[e.toLowerCase()] ?? all;
});

/** Splits runs at newlines into lines; drops empty leading / trailing lines. */
function toLines(runs: readonly MutableRun[]): StyledRun[][] {
  const lines: StyledRun[][] = [[]];
  for (const r of runs) {
    r.text.split('\n').forEach((p, k) => {
      if (k > 0) lines.push([]);
      if (p) lines[lines.length - 1]?.push({ ...r, text: p });
    });
  }
  const blank = (l: readonly StyledRun[] | undefined): boolean => !!l && !l.some((r) => r.text.trim());
  while (lines.length && blank(lines[0])) lines.shift();
  while (lines.length && blank(lines[lines.length - 1])) lines.pop();
  return lines;
}

const textCue = (start: number, end: number, lines: StyledRun[][], an: number, pos: CuePosition | null, scale = 1,
  layer = 0): TextCue => ({ kind: 'text', start, end, lines, an, pos, scale, layer });

/**
 * <i> <b> <u> <s> <font color>, VTT <c> <v> <lang> <ruby> and timestamps, entities, and {\anN} (common in SRT).
 * Unknown tags are dropped, a stray '<' kept.
 */
function parseMarkup(text: string, anIn = 2): { runs: StyledRun[]; an: number } {
  let an = anIn;
  const runs: StyledRun[] = [];
  const st: Style = { i: false, b: false, u: false, s: false, c: '' };
  const colors: string[] = [];
  let skipRt = 0;
  const re = /<(\/?)([a-zA-Z][\w.-]*|\d+:[\d:.]+)([^<>]*)>|\{(\\[^{}]*)\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const push = (s: string): void => { if (s && !skipRt) runs.push({ text: unescape(s), ...st }); };
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index));
    last = re.lastIndex;
    if (m[4] !== undefined) {
      const a = /\\an([1-9])/.exec(m[4]);
      if (a) an = Number(a[1]);
      continue;
    }
    const close = m[1] === '/';
    const tag = (m[2] ?? '').split('.')[0]?.toLowerCase() ?? '';
    if (tag === 'i' || tag === 'b' || tag === 'u' || tag === 's') st[tag] = !close;
    else if (tag === 'font') {
      if (close) { colors.pop(); st.c = colors[colors.length - 1] ?? ''; } else {
        const c = /color\s*=\s*["']?\s*(#?[0-9a-z]+)/i.exec(m[3] ?? '');
        let col = c?.[1] ?? st.c;
        if (/^[0-9a-f]{6}$/i.test(col)) col = `#${col}`;
        colors.push(col);
        st.c = col;
      }
    } else if (tag === 'rt') skipRt = close ? 0 : 1;
  }
  push(text.slice(last));
  return { runs, an };
}

const ARROW = /-->/;
const normalise = (text: string): string => text.replace(BOM, '').replace(/\r\n?/g, '\n');

export function parseSrt(text: string): TextCue[] {
  const lines = normalise(text).split('\n');
  const timings: number[] = [];
  lines.forEach((l, i) => { if (ARROW.test(l)) timings.push(i); });
  const cues: TextCue[] = [];
  timings.forEach((ti, k) => {
    const [a = '', b = ''] = (lines[ti] ?? '').split('-->');
    const start = parseTime(a);
    const end = parseTime(b.trim().split(/\s+/)[0] ?? '');
    if (!(end > start)) return;
    const next = timings[k + 1];
    const body = lines.slice(ti + 1, next ?? lines.length);
    // The next cue's index line, then the blank separator.
    if (next !== undefined && body.length && /^\s*\d+\s*$/.test(body[body.length - 1] ?? '')) body.pop();
    while (body.length && !(body[body.length - 1] ?? '').trim()) body.pop();
    const { runs, an } = parseMarkup(body.join('\n'));
    const out = toLines(runs);
    if (out.length) cues.push(textCue(start, end, out, an, null));
  });
  return cues;
}

function vttSettings(s: string): { an: number; pos: CuePosition | null } {
  const set: Record<string, string> = {};
  for (const kv of s.trim().split(/\s+/)) {
    const k = kv.indexOf(':');
    if (k > 0) set[kv.slice(0, k)] = kv.slice(k + 1);
  }
  let h = 1; // 0 left, 1 centre, 2 right
  const al = set['align'];
  if (al === 'start' || al === 'left') h = 0;
  else if (al === 'end' || al === 'right') h = 2;
  let v = 0; // 0 bottom, 1 middle, 2 top
  const line = set['line'] ? set['line'].split(',') : null;
  let y: number | null = null;
  if (line) {
    const l0 = line[0] ?? '';
    if (/%$/.test(l0)) {
      y = parseFloat(l0) / 100;
      const la = line[1] ?? 'start';
      v = la === 'end' ? 0 : la === 'center' ? 1 : 2;
    } else {
      const n = parseFloat(l0);
      if (Number.isFinite(n)) v = n >= 0 ? 2 : 0;
    }
  }
  let x: number | null = null;
  if (set['position']) {
    const p = set['position'].split(',');
    x = parseFloat(p[0] ?? '') / 100;
    const pa = p[1];
    if (pa === 'line-left') h = 0; else if (pa === 'line-right') h = 2; else if (pa === 'center') h = 1;
  }
  let pos: CuePosition | null = null;
  if (y !== null || x !== null) {
    const px = x !== null && x >= 0 ? x : h === 0 ? 0.05 : h === 2 ? 0.95 : 0.5;
    const py = y !== null && y >= 0 ? y : v === 2 ? 0.05 : v === 1 ? 0.5 : 0.95;
    pos = { x: px, y: py };
  }
  return { an: (v === 2 ? 7 : v === 1 ? 4 : 1) + h, pos };
}

export function parseVtt(text: string): TextCue[] {
  const blocks = normalise(text).split(/\n[ \t]*\n/);
  const cues: TextCue[] = [];
  blocks.forEach((block, k) => {
    const lines = block.split('\n');
    while (lines.length && !(lines[0] ?? '').trim()) lines.shift();
    const first = lines[0];
    if (first === undefined) return;
    // The header: the WEBVTT line and metadata; a cue can't follow without a blank line.
    if (k === 0 && /^WEBVTT/.test(first)) return;
    if (/^(NOTE|STYLE|REGION)(\s|$)/.test(first)) return;
    const ti = ARROW.test(first) ? 0 : lines.length > 1 && ARROW.test(lines[1] ?? '') ? 1 : -1;
    if (ti < 0) return;
    const [a = '', rest = ''] = (lines[ti] ?? '').split('-->');
    const restParts = rest.trim().split(/\s+/);
    const start = parseTime(a);
    const end = parseTime(restParts[0] ?? '');
    if (!(end > start)) return;
    const { an, pos } = vttSettings(restParts.slice(1).join(' '));
    const parsed = parseMarkup(lines.slice(ti + 1).join('\n'), an);
    const out = toLines(parsed.runs);
    if (out.length) cues.push(textCue(start, end, out, parsed.an, pos));
  });
  return cues;
}

/** &HAABBGGRR& or decimal (SSA) to a CSS colour; '' when unparseable. */
function assColor(raw: string): string {
  if (!raw) return '';
  const s = raw.trim().replace(/&$/, '');
  let n: number;
  if (/^&H/i.test(s)) n = parseInt(s.slice(2), 16);
  else if (/^-?\d+$/.test(s)) n = Number(s) >>> 0;
  else return '';
  if (!Number.isFinite(n)) return '';
  const r = n & 255;
  const g = (n >>> 8) & 255;
  const b = (n >>> 16) & 255;
  return `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

/** SSA v4 "Alignment" (1-3 bottom, +4 top, +8 middle) to numpad. */
const legacyAn = (a: number): number => {
  const h = (a - 1) & 3;
  if (h > 2) return 2;
  return a >= 9 ? 4 + h : a >= 5 ? 7 + h : 1 + h;
};

interface AssStyle extends Style { readonly an: number; readonly size: number }
interface AssContext { readonly resX: number; readonly resY: number; readonly wrapStyle: number; readonly styles: Record<string, AssStyle> }

const NO_STYLE: AssStyle = { i: false, b: false, u: false, s: false, c: '', an: 2, size: 0 };

/** One ASS event's text with override tags: \i \b \u \s \c \1c \r \an \a \pos \move \p (drawings dropped), \N \n \h. */
function parseAssText(text: string, style: AssStyle, ctx: AssContext): { lines: StyledRun[][]; an: number; pos: CuePosition | null } {
  const base: Style = { i: style.i, b: style.b, u: style.u, s: style.s, c: style.c };
  let st: Style = { ...base };
  let an = style.an || 2;
  let pos: CuePosition | null = null;
  let drawing = false;
  const runs: StyledRun[] = [];
  const re = /\{([^}]*)\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const push = (raw: string): void => {
    if (!raw || drawing) return;
    const s = raw.replace(/\\N/g, '\n').replace(/\\n/g, ctx.wrapStyle === 2 ? '\n' : ' ').replace(/\\h/g, ' ');
    runs.push({ text: s, ...st });
  };
  while ((m = re.exec(text))) {
    push(text.slice(last, m.index));
    last = re.lastIndex;
    const block = m[1] ?? '';
    if (block.indexOf('\\') < 0) continue; // a comment
    const tre = /\\(\d?[a-z]+)(\([^)]*\)|[^\\(]*)/gi;
    let t: RegExpExecArray | null;
    while ((t = tre.exec(block))) {
      const name = (t[1] ?? '').toLowerCase();
      const arg = (t[2] ?? '').trim();
      const on = (v: string): boolean | null => (v === '' ? null : Number(v) !== 0);
      switch (name) {
        case 'i': case 'u': case 's': { const v = on(arg); st[name] = v === null ? base[name] : v; break; }
        case 'b': { if (arg === '') st.b = base.b; else { const n = Number(arg); st.b = n === 1 || n >= 600; } break; }
        case 'c': case '1c': st.c = arg ? assColor(arg) || st.c : base.c; break;
        case 'r': {
          const s2 = (arg && ctx.styles[arg.toLowerCase()]) || style;
          st = { i: s2.i, b: s2.b, u: s2.u, s: s2.s, c: s2.c };
          break;
        }
        case 'an': { const n = Number(arg); if (n >= 1 && n <= 9) an = n; break; }
        case 'a': { const n = Number(arg); if (n >= 1 && n <= 11) an = legacyAn(n); break; }
        case 'pos': case 'move': {
          const p = arg.replace(/[()]/g, '').split(',').map(Number);
          const px = p[0];
          const py = p[1];
          if (px !== undefined && py !== undefined && Number.isFinite(px) && Number.isFinite(py)) pos = { x: px / ctx.resX, y: py / ctx.resY };
          break;
        }
        case 'p': drawing = Number(arg) > 0; break;
        default: break;
      }
    }
  }
  push(text.slice(last));
  return { lines: toLines(runs), an, pos };
}

function splitFields(line: string, n: number): string[] {
  const out: string[] = [];
  let rest = line;
  for (let k = 0; k < n - 1; k++) {
    const i = rest.indexOf(',');
    if (i < 0) break;
    out.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  out.push(rest);
  return out;
}

const STYLE_FORMAT = ['name', 'fontname', 'fontsize', 'primarycolour', 'secondarycolour', 'outlinecolour', 'backcolour', 'bold',
  'italic', 'underline', 'strikeout', 'scalex', 'scaley', 'spacing', 'angle', 'borderstyle', 'outline', 'shadow', 'alignment',
  'marginl', 'marginr', 'marginv', 'encoding'];
const EVENT_FORMAT = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];

export function parseAss(text: string): TextCue[] {
  const lines = normalise(text).split('\n');
  let section = '';
  let legacy = false;
  const info: Record<string, string> = {};
  let styleFormat: string[] | null = null;
  let eventFormat: string[] | null = null;
  const rawStyles: string[] = [];
  const events: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line[0] === ';') continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { section = (sec[1] ?? '').toLowerCase(); if (section === 'v4 styles') legacy = true; continue; }
    const k = line.indexOf(':');
    if (k < 0) continue;
    const key = line.slice(0, k).trim().toLowerCase();
    const val = line.slice(k + 1).replace(/^\s/, '');
    if (section === 'script info') info[key] = val.trim();
    else if (section.indexOf('styles') >= 0) {
      if (key === 'format') styleFormat = val.split(',').map((s) => s.trim().toLowerCase());
      else if (key === 'style') rawStyles.push(val);
    } else if (section === 'events') {
      if (key === 'format') eventFormat = val.split(',').map((s) => s.trim().toLowerCase());
      else if (key === 'dialogue') events.push(val);
    }
  }
  const scriptType = info['scripttype'] ?? '';
  if (/v4\.00$/i.test(scriptType) && !/\+/.test(scriptType)) legacy = true;
  let resX = Number(info['playresx']) || 0;
  let resY = Number(info['playresy']) || 0;
  if (!resX && !resY) { resX = 384; resY = 288; } else if (!resY) resY = resX === 1280 ? 1024 : resX * 3 / 4;
  else if (!resX) resX = resY === 1024 ? 1280 : resY * 4 / 3;
  const styles: Record<string, AssStyle> = {};
  const ctx: AssContext = { resX, resY, wrapStyle: Number(info['wrapstyle']) || 0, styles };

  const sf = styleFormat ?? STYLE_FORMAT;
  for (const r of rawStyles) {
    const f = splitFields(r, sf.length);
    const get = (n: string): string => { const i = sf.indexOf(n); return i >= 0 ? (f[i] ?? '').trim() : ''; };
    const flag = (n: string): boolean => { const v = Number(get(n)); return v !== 0 && Number.isFinite(v); };
    const al = Number(get('alignment')) || 2;
    const c = assColor(get('primarycolour'));
    styles[get('name').toLowerCase()] = {
      i: flag('italic'), b: flag('bold'), u: flag('underline'), s: flag('strikeout'),
      c: c === '#ffffff' ? '' : c, an: legacy ? legacyAn(al) : (al >= 1 && al <= 9 ? al : 2),
      size: Number(get('fontsize')) || 0,
    };
  }
  // Sizes relative to the dialogue style, so dialogue matches SRT size and signs keep their proportion.
  const def = styles['default'] ?? Object.values(styles)[0];
  const ref = def ? def.size : 0;

  const ef = eventFormat ?? EVENT_FORMAT;
  const ti = ef.indexOf('text');
  const cues: TextCue[] = [];
  for (const e of events) {
    const f = splitFields(e, ef.length);
    const get = (n: string): string => { const i = ef.indexOf(n); return i >= 0 ? f[i] ?? '' : ''; };
    const start = parseTime(get('start'));
    const end = parseTime(get('end'));
    if (!(end > start)) continue;
    const style = styles[get('style').trim().replace(/^\*/, '').toLowerCase()] ?? def ?? NO_STYLE;
    const p = parseAssText(ti >= 0 ? f[ti] ?? '' : '', style, ctx);
    if (!p.lines.length) continue;
    const scale = ref && style.size ? Math.max(0.5, Math.min(2.5, style.size / ref)) : 1;
    cues.push(textCue(start, end, p.lines, p.an, p.pos, scale, Number(get('layer')) || 0));
  }
  return cues;
}

const EMBEDDED_CTX: AssContext = { resX: 384, resY: 288, wrapStyle: 0, styles: {} };

/**
 * An embedded subtitle packet's text: ASS events as "ReadOrder,Layer,Style,Name,MarginL,MarginR,MarginV,Effect,Text"
 * (or a full "Dialogue:" line); plain text tracks may carry SRT-style tags.
 */
export function embeddedCue(c: EmbeddedTextPacket): TextCue | null {
  const start = Number(c.start);
  const end = Number(c.end);
  if (!(end > start)) return null;
  let lines: StyledRun[][];
  let an = 2;
  if (typeof c.ass === 'string' && c.ass) {
    let s = c.ass.replace(/\r?\n$/, '');
    let n = 9;
    if (/^Dialogue:\s*/i.test(s)) { s = s.replace(/^Dialogue:\s*/i, ''); n = 10; }
    const f = splitFields(s, n);
    const body = f.length === n ? f[n - 1] ?? '' : s;
    const p = parseAssText(body, NO_STYLE, EMBEDDED_CTX);
    lines = p.lines;
    // Without the track's PlayRes, \pos can't be placed; the alignment stays.
    an = p.an;
  } else {
    const parsed = parseMarkup(String(c.text ?? '').replace(/\r\n?/g, '\n').replace(/\\N/g, '\n'));
    lines = toLines(parsed.runs);
    an = parsed.an;
  }
  return lines.length ? textCue(start, end, lines, an, null) : null;
}

/** Format from the content, else from the file name. */
export function detectFormat(text: string, name = ''): SubtitleFormat {
  const ext = (/\.([a-z0-9]+)$/i.exec(name) ?? [])[1];
  const t = text.replace(BOM, '').trimStart();
  if (/^WEBVTT/.test(t)) return 'vtt';
  if (/^\[Script Info\]/i.test(t) || /^\[(V4\+? Styles|Events)\]/im.test(t)) return 'ass';
  const e = ext?.toLowerCase();
  if (e === 'vtt') return 'vtt';
  if (e === 'ass' || e === 'ssa') return 'ass';
  return 'srt';
}

/** Bytes or text to cues, sorted by start (then ASS layer). */
export function parse(input: string | Uint8Array | ArrayBuffer, name = ''): ParsedSubtitles {
  const text = typeof input === 'string' ? input : decode(input);
  const format = detectFormat(text, name);
  const cues = format === 'vtt' ? parseVtt(text) : format === 'ass' ? parseAss(text) : parseSrt(text);
  cues.sort((a, b) => a.start - b.start || a.layer - b.layer);
  return { format, cues };
}
