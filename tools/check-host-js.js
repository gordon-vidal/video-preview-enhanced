'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BANNER, walk } = require('./host-js');

const LIST = 'tools/host-js-allowlist.txt';

/** @param {string} root @returns {string[]} */
function hostJsProblems(root) {
  const rel = (file) => path.relative(root, file).replace(/\\/g, '/');
  const allowed = new Set(fs.readFileSync(path.join(root, LIST), 'utf8').split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('#')));
  const handWritten = walk(path.join(root, 'src'), (name) => /\.[cm]?js$/.test(name))
    .filter((file) => !fs.readFileSync(file, 'utf8').startsWith(BANNER)).map(rel).sort();
  return [
    ...handWritten.filter((file) => !allowed.has(file)).map((file) =>
      `${file} is new hand-written host JavaScript: write it as strict TypeScript in src/ts/ instead `
      + '(docs/adr/0005-typescript-oop-and-headless-session.md, npm run build:host)'),
    ...[...allowed].filter((file) => !handWritten.includes(file)).map((file) =>
      `${file} is no longer hand-written JavaScript: remove its line from ${LIST}`),
  ];
}

if (require.main === module) {
  const problems = hostJsProblems(path.join(__dirname, '..'));
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
  else console.log('Host JavaScript OK');
}

module.exports = { hostJsProblems };
