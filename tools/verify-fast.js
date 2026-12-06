'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { binScript, report, runAll } = require('./parallel-run');

const ROOT = path.join(__dirname, '..');

/** @param {string} root @returns {boolean} */
function uiHasChanges(root) {
  const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
  const wt = git(['status', '--porcelain', '--', 'ui']);
  if (wt.status === 0 && wt.stdout.trim()) return true;
  const diff = git(['diff', '--name-only', 'main...HEAD', '--', 'ui']);
  return diff.status === 0 && Boolean(diff.stdout.trim());
}

/**
 * @param {string} [root]
 * @param {{ includeUiTest?: boolean }} [options]
 * @returns {import('./parallel-run').Task[]}
 */
function verifyTasks(root = ROOT, { includeUiTest } = {}) {
  const tsc = binScript('typescript', 'tsc', root);
  const tool = (name) => path.join('tools', name);
  /** @type {import('./parallel-run').Task[]} */
  const tasks = [
    ['knip', [binScript('knip', 'knip', root)]],
    ['eslint', [binScript('eslint', 'eslint', root), '--quiet',
      'src/ts', 'media/engine', 'media/page', 'media/platform', 'media/playback', 'media/session', 'media/ui', 'media/wire']],
    ['typecheck', [tool('check-js.js')]],
    ['typecheck:ui', [tsc, '-p', 'tsconfig.ui.json']],
    ['typecheck:playback', [tsc, '-p', 'tsconfig.playback.json']],
    ['typecheck:session', [tsc, '-p', 'tsconfig.session.json']],
    ['typecheck:platform', [tsc, '-p', 'tsconfig.platform.json']],
    ['typecheck:engine', [tsc, '-p', 'tsconfig.engine.json']],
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
    ['build-engine --check', [tool('build-engine.js'), '--check']],
    ['build-page --check', [tool('build-page.js'), '--check']],
    ['check-host-wire', [tool('check-host-wire.js')]],
    ['check-syntax', [tool('check-syntax.js')]],
    ['check-personal-data', [tool('check-personal-data.js')]],
    ['check-links', [tool('check-links.js')]],
    ['sync-skills --check', [tool('sync-skills.js'), '--check']],
  ].map(([name, args]) => ({ name, args }));

  const uiRoot = path.join(root, 'ui');
  if (fs.existsSync(path.join(uiRoot, 'package.json'))) {
    tasks.push({
      name: 'ui:check',
      args: [binScript('svelte-check', 'svelte-check', uiRoot), '--tsconfig', './tsconfig.json', '--fail-on-warnings'],
      cwd: uiRoot,
    });
    tasks.push({ name: 'build-svelte --check', args: [tool('build-svelte.js'), '--check'] });
    const runUiTest = includeUiTest !== undefined ? includeUiTest : (process.env.CI === 'true' || uiHasChanges(root));
    if (runUiTest) {
      tasks.push({
        name: 'ui:test',
        args: [binScript('vitest', 'vitest', uiRoot), 'run'],
        cwd: uiRoot,
      });
    }
  }
  return tasks;
}

/** @param {string} root @returns {string | null} */
function missingDeps(root) {
  const needed = ['node_modules', path.join('node_modules', '@types', 'node')];
  if (fs.existsSync(path.join(root, 'ui', 'package.json'))) needed.push(path.join('ui', 'node_modules'));
  const missing = needed.filter((dir) => !fs.existsSync(path.join(root, dir)));
  if (!missing.length) return null;
  const cmd = missing.some((d) => d.startsWith(`ui${path.sep}`)) ? 'npm ci && npm --prefix ui ci' : 'npm ci';
  return `Missing dependencies — run ${cmd} first. (not found: ${missing.join(', ')})`;
}

/**
 * @param {{ root?: string, run?: import('./parallel-run').TaskRunner, concurrency?: number,
 *   write?: (text: string) => void, includeUiTest?: boolean }} [options]
 * @returns {Promise<number>} exit code
 */
async function verifyFast({
  root = ROOT, run, concurrency, write = (text) => process.stdout.write(text), includeUiTest,
} = {}) {
  const problem = missingDeps(root);
  if (problem) {
    write(`${problem}\n`);
    return 1;
  }
  const start = Date.now();
  const results = await runAll(verifyTasks(root, { includeUiTest }), { run, concurrency });
  return report('verify:fast', results, Date.now() - start, write);
}

if (require.main === module) {
  verifyFast().then((code) => {
    process.exitCode = code;
  });
}

module.exports = { missingDeps, uiHasChanges, verifyFast, verifyTasks };
