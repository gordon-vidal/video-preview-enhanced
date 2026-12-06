'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { binScript, report, runAll } = require('./parallel-run');

const ROOT = path.join(__dirname, '..');

/** @param {string} root @returns {import('./parallel-run').Task[]} */
function verifyTasks(root = ROOT) {
  const tsc = binScript('typescript', 'tsc', root);
  const tool = (name) => path.join('tools', name);
  /** @type {[string, string[]][]} */
  const checks = [
    ['knip', [binScript('knip', 'knip', root)]],
    ['typecheck', [tool('check-js.js')]],
    ['typecheck:ui', [tsc, '-p', 'tsconfig.ui.json']],
    ['typecheck:playback', [tsc, '-p', 'tsconfig.playback.json']],
    ['typecheck:session', [tsc, '-p', 'tsconfig.session.json']],
    ['typecheck:platform', [tsc, '-p', 'tsconfig.platform.json']],
    ['typecheck:page', [tsc, '-p', 'tsconfig.page.json']],
    ['typecheck:host', [tsc, '-p', 'tsconfig.host.json']],
    ['typecheck:test-engine', [tsc, '-p', 'tsconfig.test-engine.json']],
    ['dependency-cruiser', [binScript('dependency-cruiser', 'dependency-cruiser', root),
      '--config', '.dependency-cruiser.cjs', 'src', 'media']],
    ['build-host --check', [tool('build-host.js'), '--check']],
    ['check-host-js', [tool('check-host-js.js')]],
    ['build-ui --check', [tool('build-ui.js'), '--check']],
    ['build-playback --check', [tool('build-playback.js'), '--check']],
    ['build-session --check', [tool('build-session.js'), '--check']],
    ['build-platform --check', [tool('build-platform.js'), '--check']],
    ['build-page --check', [tool('build-page.js'), '--check']],
    ['check-host-wire', [tool('check-host-wire.js')]],
    ['check-syntax', [tool('check-syntax.js')]],
    ['check-personal-data', [tool('check-personal-data.js')]],
    ['check-links', [tool('check-links.js')]],
    ['sync-skills --check', [tool('sync-skills.js'), '--check']],
  ];
  return checks.map(([name, args]) => ({ name, args }));
}

/** @param {string} root @returns {string | null} */
function missingDeps(root) {
  const needed = ['node_modules', path.join('node_modules', '@types', 'node')];
  const missing = needed.filter((dir) => !fs.existsSync(path.join(root, dir)));
  return missing.length ? `Missing dependencies — run npm ci first. (not found: ${missing.join(', ')})` : null;
}

/**
 * @param {{ root?: string, run?: import('./parallel-run').TaskRunner, concurrency?: number,
 *   write?: (text: string) => void }} [options]
 * @returns {Promise<number>} exit code
 */
async function verifyFast({ root = ROOT, run, concurrency, write = (text) => process.stdout.write(text) } = {}) {
  const problem = missingDeps(root);
  if (problem) {
    write(`${problem}\n`);
    return 1;
  }
  const start = Date.now();
  const results = await runAll(verifyTasks(root), { run, concurrency });
  return report('verify:fast', results, Date.now() - start, write);
}

if (require.main === module) {
  verifyFast().then((code) => {
    process.exitCode = code;
  });
}

module.exports = { missingDeps, verifyFast, verifyTasks };
