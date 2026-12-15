'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SOURCE_EXT = /\.(?:[cm]?js|[cm]?ts|svelte|css)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'libav-vpe', 'media-cache', 'results', 'out', '.vscode-test']);

const SCOPES = ['src/ts', 'media', 'ui/src', 'apps', 'test'];

const BANNED = [
  { re: /\(\s*maintainer\b[^)]*\)/i, why: 'maintainer attribution' },
  { re: /\bmaintainer(?:'s)? decision\b/i, why: 'maintainer decision note' },
  { re: /\([^()\n]*,\s*\d{4}-\d{2}-\d{2}\s*\)/, why: '(who, date) decision note' },
  { re: /\b(?:Phase|Wave)\s+\d+\b/, why: 'Phase/Wave session note' },
  { re: /\(\s*(?:per|see)\s+ADR\b/i, why: '(per/see ADR ...) chatter' },
];

const DIRECTIVE = /^(?:\/\/\/\s*<reference\b|\/[/*]\s*(?:eslint-(?:disable|enable)|eslint\b|@ts-(?:expect-error|ignore|nocheck|check)\b|global\s|globals\s|istanbul\s|c8\s|v8\s|prettier-ignore|svelte-ignore|#(?:end)?region\b|@vite-ignore|webpackChunkName|@__PURE__|#__PURE__|jshint|jscs)|<!--\s*svelte-ignore)/;

/**
 * @typedef {{ text: string, line: number }} Comment one comment, with the 0-based line it starts on
 */

/** @param {string} text @returns {number[]} */
function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** @param {number[]} starts @param {number} pos @returns {number} */
function lineAt(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Comments of a JS/TS file from TypeScript's own scanner: the trivia around every token, so strings, template
 * literals and regular expressions never look like comments. Leading ranges skip a comment on the previous token's
 * line; the trailing ranges at each token's end pick those up.
 * @param {string} text @param {string} [file] @returns {Comment[]}
 */
function scriptComments(text, file = 'x.ts') {
  const ts = require('typescript');
  const kind = /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(`comments${kind === ts.ScriptKind.TS ? '.ts' : '.js'}`, text, ts.ScriptTarget.Latest, false, kind);
  const starts = lineStarts(text);
  const seen = new Set();
  /** @type {Comment[]} */
  const out = [];
  const collect = (pos) => {
    for (const range of [...ts.getLeadingCommentRanges(text, pos) || [], ...ts.getTrailingCommentRanges(text, pos) || []]) {
      if (seen.has(range.pos)) continue;
      seen.add(range.pos);
      out.push({ text: text.slice(range.pos, range.end), line: lineAt(starts, range.pos) });
    }
  };
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(source);
    if (!children.length) {
      collect(node.pos);
      collect(node.end);
      return;
    }
    children.forEach(visit);
  };
  visit(source);
  return out.sort((a, b) => a.line - b.line);
}

/**
 * Block comments of a stylesheet; strings are skipped so `url("a/*b")` is not a comment.
 * @param {string} text @returns {Comment[]}
 */
function cssComments(text) {
  const starts = lineStarts(text);
  /** @type {Comment[]} */
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c && text[i] !== '\n'; i++) if (text[i] === '\\') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out.push({ text: text.slice(i, stop), line: lineAt(starts, i) });
      i = stop - 1;
    }
  }
  return out;
}

/**
 * A Svelte component: <script> through TypeScript, <style> as CSS, markup HTML comments.
 * @param {string} text @returns {Comment[]}
 */
function svelteComments(text) {
  const starts = lineStarts(text);
  /** @type {Comment[]} */
  const out = [];
  const shifted = (list, offset) => list.map((c) => ({ text: c.text, line: c.line + lineAt(starts, offset) }));
  let i = 0;
  while (i < text.length) {
    const open = /<(script|style)\b[^>]*>|<!--/g;
    open.lastIndex = i;
    const m = open.exec(text);
    if (!m) break;
    if (m[0] === '<!--') {
      const end = text.indexOf('-->', m.index + 4);
      const stop = end < 0 ? text.length : end + 3;
      out.push({ text: text.slice(m.index, stop), line: lineAt(starts, m.index) });
      i = stop;
      continue;
    }
    const bodyStart = m.index + m[0].length;
    const close = text.indexOf(`</${m[1]}>`, bodyStart);
    const bodyEnd = close < 0 ? text.length : close;
    const body = text.slice(bodyStart, bodyEnd);
    out.push(...shifted(m[1] === 'script' ? scriptComments(body, 'x.ts') : cssComments(body), bodyStart));
    i = bodyEnd;
  }
  return out.sort((a, b) => a.line - b.line);
}

/** @param {string} text @param {string} file @returns {Comment[]} */
function commentsOf(text, file) {
  if (file.endsWith('.svelte')) return svelteComments(text);
  if (file.endsWith('.css')) return cssComments(text);
  return scriptComments(text, file);
}

/** @param {string} comment @returns {boolean} */
const isDirective = (comment) => DIRECTIVE.test(comment.trim());

/**
 * @param {string} text @param {string} file
 * @returns {{ line: number, why: string, excerpt: string }[]} decision notes, 1-based lines
 */
function decisionNotes(text, file) {
  const found = [];
  for (const c of commentsOf(text, file)) {
    if (isDirective(c.text)) continue;
    c.text.split('\n').forEach((row, k) => {
      for (const rule of BANNED) {
        const m = rule.re.exec(row);
        if (m) {
          found.push({ line: c.line + k + 1, why: rule.why, excerpt: m[0] });
          break;
        }
      }
    });
  }
  return found;
}

/** @param {string} root @param {string[]} dirs @returns {string[]} repo-relative, forward slashes */
function listFiles(root, dirs) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.') && child !== 'test/media') walk(child);
      } else if (SOURCE_EXT.test(entry.name) && !entry.name.endsWith('.d.ts') && !entry.name.endsWith('.min.js')) {
        out.push(child);
      }
    }
  };
  dirs.forEach(walk);
  return out.sort();
}

/** @param {{root?: string, error?: (text: string) => void}} [options] */
function run({ root = ROOT, error = (text) => process.stderr.write(text) } = {}) {
  const problems = [];
  for (const file of listFiles(root, SCOPES)) {
    for (const note of decisionNotes(fs.readFileSync(path.join(root, file), 'utf8'), file)) {
      problems.push(`${file}:${note.line}: ${note.why} in a comment ("${note.excerpt}"). Delete it; decisions go in docs/adr/.`);
    }
  }
  if (problems.length) error(problems.join('\n') + '\n');
  return problems.length ? 1 : 0;
}

if (require.main === module) process.exitCode = run();

module.exports = { commentsOf, decisionNotes, run };
