#!/usr/bin/env node
'use strict';
// Freezes hand-written JavaScript: host files under src/ (anything tools/build-host.js did not generate), legacy files
// under media/, and every hand-written .d.ts under media/ and src/. New files fail. Removing a media/ or .d.ts file
// never fails, so ports and deletions land in any order; a listed src/ file that is gone or ported must leave the list
// in the same change.
//   node tools/check-no-new-js.js            check
//   node tools/check-no-new-js.js --prune    drop allowlist entries whose file is gone (never adds one)

const fs = require('node:fs');
const path = require('node:path');
const { BANNER, walk } = require('./host-js');

const LIST = 'tools/legacy-js-allowlist.json';
const SKIP = new Set(['node_modules', 'dist', 'libav-vpe']);
const KINDS = ['src', 'js', 'dts'];
const JS = /\.[cm]?jsx?$/;
const DTS = /\.d\.[cm]?ts$/;

/** @param {string} root @returns {{src: string[], js: string[], dts: string[]}} repo-relative paths on disk, sorted */
function scan(root) {
  const rel = (file) => path.relative(root, file).replace(/\\/g, '/');
  const under = (dir, keep, skip = (sub) => SKIP.has(path.basename(sub))) => {
    const base = path.join(root, dir);
    return fs.existsSync(base) ? walk(base, keep, skip) : [];
  };
  return {
    src: under('src', (name) => JS.test(name), () => false)
      .filter((file) => !fs.readFileSync(file, 'utf8').startsWith(BANNER)).map(rel).sort(),
    js: under('media', (name) => JS.test(name)).map(rel).sort(),
    dts: [...under('media', (name) => DTS.test(name)), ...under('src', (name) => DTS.test(name))].map(rel).sort(),
  };
}

/** @param {string} root @returns {{src: string[], js: string[], dts: string[]}} */
function readList(root) {
  const parsed = JSON.parse(fs.readFileSync(path.join(root, LIST), 'utf8'));
  return Object.fromEntries(KINDS.map((kind) => [kind, Array.isArray(parsed[kind]) ? parsed[kind] : []]));
}

/** @param {string} root @returns {string[]} */
function noNewJsProblems(root) {
  const allowed = readList(root);
  const found = scan(root);
  return [
    ...found.src.filter((file) => !allowed.src.includes(file)).map((file) =>
      `${file} is new hand-written host JavaScript: write it as strict TypeScript in src/ts/ instead `
      + '(docs/adr/0005-typescript-oop-and-headless-session.md, npm run build:host)'),
    ...allowed.src.filter((file) => !found.src.includes(file)).map((file) =>
      `${file} is no longer hand-written JavaScript: remove its line from ${LIST}`),
    ...found.js.filter((file) => !allowed.js.includes(file)).map((file) =>
      `${file} is new JavaScript: write it as strict TypeScript instead (docs/adr/0005-typescript-oop-and-headless-session.md)`),
    ...found.dts.filter((file) => !allowed.dts.includes(file)).map((file) =>
      `${file} is a new hand-written declaration file: type the module in strict TypeScript instead`),
  ];
}

/** @param {string} root @returns {string[]} entries removed from the allowlist because their file is gone */
function prune(root) {
  const allowed = readList(root);
  const found = scan(root);
  const removed = [];
  const next = {};
  for (const kind of KINDS) {
    next[kind] = allowed[kind].filter((file) => found[kind].includes(file) || (removed.push(file), false));
  }
  if (removed.length) fs.writeFileSync(path.join(root, LIST), `${JSON.stringify(next, null, 2)}\n`);
  return removed;
}

/** @param {string[]} argv @param {string} root @returns {number} exit code */
function main(argv, root) {
  if (argv.includes('--prune')) {
    const removed = prune(root);
    console.log(removed.length ? `check-no-new-js: pruned ${removed.length}: ${removed.join(', ')}` : 'check-no-new-js: nothing to prune');
    return 0;
  }
  const problems = noNewJsProblems(root);
  for (const problem of problems) console.error(problem);
  if (problems.length) {
    console.error(`New JavaScript and .d.ts files are frozen (${LIST}); only removals are automatic.`);
    return 1;
  }
  const allowed = readList(root);
  const found = scan(root);
  const stale = KINDS.reduce((n, kind) => n + allowed[kind].filter((file) => !found[kind].includes(file)).length, 0);
  console.log(`Legacy JavaScript frozen: ${found.src.length} host js, ${found.js.length} js, ${found.dts.length} d.ts${stale ? ` (${stale} stale allowlist entries: run with --prune)` : ''}`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2), path.join(__dirname, '..'));

module.exports = { scan, noNewJsProblems, prune, main };
