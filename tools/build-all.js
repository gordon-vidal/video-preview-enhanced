'use strict';

const path = require('node:path');
const { report, runAll } = require('./parallel-run');

const BUILDS = ['host', 'ui', 'playback', 'session', 'platform', 'engine', 'page', 'svelte'];

/** @param {boolean} check @returns {import('./parallel-run').Task[]} */
function buildTasks(check) {
  return BUILDS.map((name) => ({
    name: `build:${name}${check ? ' --check' : ''}`,
    args: [path.join('tools', `build-${name}.js`), ...(check ? ['--check'] : [])],
  }));
}

async function main() {
  const start = Date.now();
  const results = await runAll(buildTasks(process.argv.includes('--check')), { concurrency: BUILDS.length });
  process.exitCode = report('build', results, Date.now() - start, (text) => process.stdout.write(text));
}

main();
