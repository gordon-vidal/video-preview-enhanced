#!/usr/bin/env node
'use strict';
// Every test file in test/web/ (npm run test:web): smoke.js first builds the site, the rest reuse it with --no-build,
// in sorted order, stopping at the first failure.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/run.js

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const FIRST = 'smoke.js';

/** @param {string} dir @returns {{ file: string, args: string[] }[]} */
function webTests(dir = __dirname) {
  const rest = fs.readdirSync(dir).filter((name) => name.endsWith('.js') && name !== 'run.js' && name !== FIRST).sort();
  return [{ file: FIRST, args: [] }, ...rest.map((file) => ({ file, args: ['--no-build'] }))];
}

function main() {
  const tests = webTests();
  for (const [i, { file, args }] of tests.entries()) {
    const start = Date.now();
    const { status, error } = spawnSync(process.execPath, [path.join(__dirname, file), ...args], { stdio: 'inherit', windowsHide: true });
    const seconds = ((Date.now() - start) / 1000).toFixed(1);
    if (status !== 0) {
      process.stderr.write(`test:web: ${file} failed (${error ? error.message : `exit ${status}`}, ${seconds} s); ${tests.length - i - 1} not run\n`);
      return 1;
    }
    process.stdout.write(`test:web: ${file} passed (${seconds} s)\n`);
  }
  process.stdout.write(`test:web: all ${tests.length} files passed\n`);
  return 0;
}

module.exports = { webTests };

if (require.main === module) process.exitCode = main();
