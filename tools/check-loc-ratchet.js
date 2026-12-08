'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CEILING_FILE = path.join(__dirname, 'loc-ratchet.json');

/**
 * @param {string} text @param {string} [file] picks the grammar: .ts, .svelte, else JS
 * @returns {number} non-blank, non-comment lines (lines holding at least one token)
 */
function countCodeLines(text, file = 'legacy.js') {
  if (file.endsWith('.svelte')) return countSvelteLines(text);
  return countScriptLines(text, file.endsWith('.ts') ? 'ts' : 'js');
}

/** @param {string} text @param {'js' | 'ts'} lang @returns {number} */
function countScriptLines(text, lang) {
  const ts = require('typescript');
  const source = lang === 'ts'
    ? ts.createSourceFile('ratchet.ts', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
    : ts.createSourceFile('ratchet.js', text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const lines = new Set();
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(source);
    if (!children.length) {
      if (node.kind === ts.SyntaxKind.EndOfFileToken || node.getEnd() === node.getStart(source)) return;
      const from = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      const to = source.getLineAndCharacterOfPosition(node.getEnd()).line;
      for (let line = from; line <= to; line++) lines.add(line);
      return;
    }
    children.forEach(visit);
  };
  visit(source);
  return lines.size;
}

/**
 * A Svelte component: its <script> blocks as TypeScript, the markup and styles as every non-blank line outside comments.
 * @param {string} text @returns {number}
 */
function countSvelteLines(text) {
  let count = 0;
  const rest = text.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/g, (_all, body) => {
    count += countScriptLines(body, 'ts');
    return '';
  });
  const blank = (c) => c.replace(/[^\n]/g, '');
  const bare = rest.replace(/<!--[\s\S]*?-->/g, blank).replace(/\/\*[\s\S]*?\*\//g, blank);
  return count + bare.split('\n').filter((line) => line.trim()).length;
}

/** @param {string} root @param {string[]} files @returns {Record<string, number>} */
function measure(root, files) {
  return Object.fromEntries(files.map((file) => [file, countCodeLines(fs.readFileSync(path.join(root, file), 'utf8'), file)]));
}

/** @param {string} file @returns {string} */
const advice = (file) => (file.endsWith('.js')
  ? 'Move new logic into strict TS modules instead of growing legacy JS.'
  : 'Split new logic into a focused module or component instead of growing this one.');

/**
 * @param {Record<string, number>} counts
 * @param {Record<string, number>} ceilings
 * @returns {string[]} one actionable message per file over its ceiling
 */
function violations(counts, ceilings) {
  return Object.entries(ceilings).flatMap(([file, ceiling]) => {
    const count = counts[file];
    return count > ceiling
      ? [`${file}: ${count} > ceiling ${ceiling} (+${count - ceiling} code LOC). ${advice(file)}`]
      : [];
  });
}

/**
 * Lower every ceiling the file now beats; raise only with allowRaise.
 * @param {Record<string, number>} counts @param {Record<string, number>} ceilings @param {boolean} allowRaise
 * @returns {Record<string, number>}
 */
function updatedCeilings(counts, ceilings, allowRaise) {
  return Object.fromEntries(Object.entries(ceilings).map(([file, ceiling]) =>
    [file, counts[file] < ceiling || (allowRaise && counts[file] > ceiling) ? counts[file] : ceiling]));
}

/**
 * @param {{ root?: string, ceilingFile?: string, update?: boolean, allowRaise?: boolean,
 *   write?: (text: string) => void, error?: (text: string) => void }} [options]
 * @returns {number} exit code
 */
function run({
  root = ROOT, ceilingFile = CEILING_FILE, update = false, allowRaise = false,
  write = (text) => process.stdout.write(text), error = (text) => process.stderr.write(text),
} = {}) {
  const ceilings = JSON.parse(fs.readFileSync(ceilingFile, 'utf8'));
  const counts = measure(root, Object.keys(ceilings));
  const problems = violations(counts, ceilings);
  if (update) {
    const next = updatedCeilings(counts, ceilings, allowRaise);
    if (problems.length && !allowRaise) {
      error(`${problems.join('\n')}\nCeilings are never raised without --allow-raise.\n`);
      return 1;
    }
    const changed = Object.keys(next).filter((file) => next[file] !== ceilings[file]);
    if (changed.length) fs.writeFileSync(ceilingFile, `${JSON.stringify(next, null, 2)}\n`);
    write(changed.length
      ? `check-loc-ratchet: ${changed.map((file) => `${file} ${ceilings[file]} -> ${next[file]}`).join(', ')}\n`
      : 'check-loc-ratchet: ceilings unchanged\n');
    return 0;
  }
  if (problems.length) {
    error(`${problems.join('\n')}\n`);
    return 1;
  }
  const slack = Object.keys(ceilings).filter((file) => counts[file] < ceilings[file]);
  write(`check-loc-ratchet: ${Object.keys(ceilings).length} files within ceiling${slack.length
    ? ` (run with --update to lower: ${slack.join(', ')})` : ''}\n`);
  return 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  process.exitCode = run({ update: args.includes('--update'), allowRaise: args.includes('--allow-raise') });
}

module.exports = { countCodeLines, measure, violations, updatedCeilings, run };
