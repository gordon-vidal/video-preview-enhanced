'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const RATCHET_FILE = path.join(__dirname, 'comment-ratchet.json');
const UNLISTED_LIMIT = 10;
const SCRIPT_EXT = /\.(?:[cm]?js|[cm]?ts)$/;
const SOURCE_EXT = /\.(?:[cm]?js|[cm]?ts|svelte|css)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'libav-vpe', 'media-cache', 'results', 'out', '.vscode-test']);

const SCOPES = {
  ratchet: ['src/ts', 'media', 'ui/src', 'apps'],
  notes: ['src/ts', 'media', 'ui/src', 'apps', 'test'],
};

const BANNED = [
  { re: /\(\s*maintainer\b[^)]*\)/i, why: 'maintainer attribution' },
  { re: /\bmaintainer(?:'s)? decision\b/i, why: 'maintainer decision note' },
  { re: /\([^()\n]*,\s*\d{4}-\d{2}-\d{2}\s*\)/, why: '(who, date) decision note' },
  { re: /\b(?:Phase|Wave)\s+\d+\b/, why: 'Phase/Wave session note' },
  { re: /\(\s*(?:per|see)\s+ADR\b/i, why: '(per/see ADR ...) chatter' },
];

const DIRECTIVE = /^(?:\/\/\/\s*<reference\b|\/[/*]\s*(?:eslint-(?:disable|enable)|eslint\b|@ts-(?:expect-error|ignore|nocheck|check)\b|global\s|globals\s|istanbul\s|c8\s|v8\s|prettier-ignore|svelte-ignore|#(?:end)?region\b|@vite-ignore|webpackChunkName|@__PURE__|#__PURE__|jshint|jscs)|<!--\s*svelte-ignore)/;
const LICENSE = /SPDX-License-Identifier|@license\b|\bCopyright\b|\(c\)\s*\d{4}/i;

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
/** @param {string} comment @returns {boolean} */
const isLicense = (comment) => LICENSE.test(comment);

/**
 * Lines spanned by comments that are neither tool directives nor licence headers.
 * @param {string} text @param {string} file @returns {number}
 */
function countCommentLines(text, file) {
  const lines = new Set();
  for (const c of commentsOf(text, file)) {
    if (isDirective(c.text) || isLicense(c.text)) continue;
    const span = c.text.split('\n').length;
    for (let k = 0; k < span; k++) lines.add(c.line + k);
  }
  return lines.size;
}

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

/** @param {string} file @returns {boolean} */
const isScript = (file) => SCRIPT_EXT.test(file) || file.endsWith('.svelte') || file.endsWith('.css');

/** @param {string} root @param {string[]} files @returns {Record<string, number>} */
function measure(root, files) {
  return Object.fromEntries(files.filter(isScript).map((file) =>
    [file, countCommentLines(fs.readFileSync(path.join(root, file), 'utf8'), file)]));
}

/**
 * @param {Record<string, number>} counts every measured file
 * @param {Record<string, number>} ceilings
 * @param {(file: string) => boolean} exists
 * @returns {string[]} one actionable message per problem
 */
function ratchetViolations(counts, ceilings, exists) {
  const out = [];
  for (const [file, ceiling] of Object.entries(ceilings)) {
    if (!exists(file)) out.push(`${file}: listed in tools/comment-ratchet.json but gone (run with --prune).`);
    else if ((counts[file] ?? 0) > ceiling) {
      out.push(`${file}: ${counts[file]} comment lines > ceiling ${ceiling}. Keep only trap comments; decisions go in docs/adr/.`);
    }
  }
  for (const [file, count] of Object.entries(counts)) {
    if (!(file in ceilings) && count > UNLISTED_LIMIT) {
      out.push(`${file}: ${count} comment lines > ${UNLISTED_LIMIT} for a file outside tools/comment-ratchet.json. Keep only trap comments; decisions go in docs/adr/.`);
    }
  }
  return out;
}

/**
 * Lower every ceiling the file now beats and, with prune, drop entries for deleted files. Never adds or raises.
 * @param {Record<string, number>} counts @param {Record<string, number>} ceilings
 * @param {(file: string) => boolean} exists @param {{ update: boolean, prune: boolean }} mode
 * @returns {Record<string, number>}
 */
function shrunkCeilings(counts, ceilings, exists, { update, prune }) {
  const next = {};
  for (const [file, ceiling] of Object.entries(ceilings)) {
    if (!exists(file)) {
      if (!prune) next[file] = ceiling;
      continue;
    }
    const count = counts[file] ?? 0;
    next[file] = update && count < ceiling ? count : ceiling;
  }
  return next;
}

/**
 * The initial ratchet: every commented file in src/ts and ui/src, and any other file over the unlisted limit.
 * @param {Record<string, number>} counts @returns {Record<string, number>}
 */
function seedCeilings(counts) {
  return Object.fromEntries(Object.entries(counts)
    .filter(([file, count]) => count > UNLISTED_LIMIT || (count > 0 && /^(?:src\/ts|ui\/src)\//.test(file))));
}

/**
 * @param {{ root?: string, ratchetFile?: string, update?: boolean, prune?: boolean,
 *   write?: (text: string) => void, error?: (text: string) => void }} [options]
 * @returns {number} exit code
 */
function run({
  root = ROOT, ratchetFile = RATCHET_FILE, update = false, prune = false,
  write = (text) => process.stdout.write(text), error = (text) => process.stderr.write(text),
} = {}) {
  const problems = [];
  for (const file of listFiles(root, SCOPES.notes).filter(isScript)) {
    for (const note of decisionNotes(fs.readFileSync(path.join(root, file), 'utf8'), file)) {
      problems.push(`${file}:${note.line}: ${note.why} in a comment ("${note.excerpt}"). Delete it; decisions go in docs/adr/.`);
    }
  }
  const ceilings = JSON.parse(fs.readFileSync(ratchetFile, 'utf8'));
  const counts = measure(root, listFiles(root, SCOPES.ratchet));
  const exists = (file) => fs.existsSync(path.join(root, file));
  const ratchet = ratchetViolations(counts, ceilings, exists).filter((p) => !(prune && /--prune/.test(p)));
  problems.push(...ratchet);
  if (problems.length) {
    error(`${problems.join('\n')}\n${update || prune ? 'Nothing written: the ratchet never adds or raises an entry.\n' : ''}`);
    return 1;
  }
  if (update || prune) {
    const next = shrunkCeilings(counts, ceilings, exists, { update, prune });
    const changed = [...new Set([...Object.keys(ceilings), ...Object.keys(next)])].filter((f) => next[f] !== ceilings[f]);
    if (changed.length) fs.writeFileSync(ratchetFile, `${JSON.stringify(next, null, 2)}\n`);
    write(changed.length
      ? `check-comments: ${changed.map((f) => (f in next ? `${f} ${ceilings[f]} -> ${next[f]}` : `${f} pruned`)).join(', ')}\n`
      : 'check-comments: ratchet unchanged\n');
    return 0;
  }
  const slack = Object.keys(ceilings).filter((file) => (counts[file] ?? 0) < ceilings[file]);
  write(`check-comments: no decision notes; ${Object.keys(ceilings).length} files within their comment ceiling${slack.length
    ? ` (run with --update to lower ${slack.length})` : ''}\n`);
  return 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  process.exitCode = run({ update: args.includes('--update'), prune: args.includes('--prune') });
}

module.exports = {
  commentsOf, countCommentLines, decisionNotes, listFiles, measure, ratchetViolations, shrunkCeilings, seedCeilings,
  run, SCOPES, UNLISTED_LIMIT,
};
