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

/** @param {string} script @param {string[]} args */
const defaultRun = (script, args) => spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', windowsHide: true });

/**
 * @param {{ dir?: string, run?: typeof defaultRun, out?: (s: string) => void, err?: (s: string) => void }} [opts]
 * @returns {number}
 */
function main(opts = {}) {
  const dir = opts.dir || __dirname;
  const run = opts.run || defaultRun;
  const out = opts.out || ((s) => process.stdout.write(s));
  const err = opts.err || ((s) => process.stderr.write(s));
  const tests = webTests(dir);
  for (const [i, { file, args }] of tests.entries()) {
    const start = Date.now();
    const { status, signal, error } = run(path.join(dir, file), args);
    const seconds = ((Date.now() - start) / 1000).toFixed(1);
    if (status !== 0) {
      const why = error ? error.message : signal ? `signal ${signal}` : `exit ${status}`;
      err(`test:web: ${file} failed (${why}, ${seconds} s); ${tests.length - i - 1} not run\n`);
      return 1;
    }
    out(`test:web: ${file} passed (${seconds} s)\n`);
  }
  out(`test:web: all ${tests.length} files passed\n`);
  return 0;
}

module.exports = { webTests, main };

if (require.main === module) process.exitCode = main();
