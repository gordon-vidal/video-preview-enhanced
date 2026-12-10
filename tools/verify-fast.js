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
  const tsc = binScript('@typescript/native', 'tsc', root);
  const tool = (name) => path.join('tools', name);
  /** @type {import('./parallel-run').Task[]} */
  const tasks = [
    ['format:check', [binScript('@biomejs/biome', 'biome', root), 'format']],
    ['knip', [binScript('knip', 'knip', root), '--config', 'config/knip.json']],
    ['eslint', [binScript('eslint', 'eslint', root), '--config', 'config/eslint.config.cjs', '--quiet', '--suppressions-location', 'config/eslint-suppressions.json',
      'src/ts', 'media/engine', 'media/page', 'media/platform', 'media/playback', 'media/session', 'media/ui', 'media/wire', 'ui/src', 'apps/web/src', 'test/vitest', 'ui/test']],
    ['typecheck', [tool('check-js.js')]],
    ['typecheck:ui', [tsc, '-p', 'config/tsconfig.ui.json']],
    ['typecheck:playback', [tsc, '-p', 'config/tsconfig.playback.json']],
    ['typecheck:session', [tsc, '-p', 'config/tsconfig.session.json']],
    ['typecheck:platform', [tsc, '-p', 'config/tsconfig.platform.json']],
    ['typecheck:engine', [tsc, '-p', 'config/tsconfig.engine.json']],
    ['typecheck:page', [tsc, '-p', 'config/tsconfig.page.json']],
    ['typecheck:host', [tsc, '-p', 'config/tsconfig.host.json']],
    ['typecheck:test-engine', [tsc, '-p', 'config/tsconfig.test-engine.json']],
    ['dependency-cruiser', ['--require', path.join(root, tool('svelte-from-ui.cjs')), binScript('dependency-cruiser', 'dependency-cruiser', root),
      '--config', 'config/dependency-cruiser.cjs', 'src', 'media', 'ui/src', 'ui/test', 'test/engine', 'test/vitest']],
    ['build-host --check', [tool('build-host.js'), '--check']],
    ['check-host-js', [tool('check-host-js.js')]],
    ['check-no-new-js', [tool('check-no-new-js.js')]],
    ['build-ui --check', [tool('build-ui.js'), '--check']],
    ['build-playback --check', [tool('build.js'), 'playback', '--check']],
    ['build-session --check', [tool('build.js'), 'session', '--check']],
    ['build-platform --check', [tool('build.js'), 'platform', '--check']],
    ['build-engine --check', [tool('build.js'), 'engine', '--check']],
    ['build-page --check', [tool('build.js'), 'page', '--check']],
    ['check-host-wire', [tool('check-host-wire.js')]],
    ['check-syntax', [tool('check-syntax.js')]],
    ['twin:ledger', [path.join('test', 'twin', 'check-ledger.js')]],
    ['check-loc-ratchet', [tool('check-loc-ratchet.js')]],
    ['check-comments', [tool('check-comments.js')]],
    ['check-personal-data', [tool('check-personal-data.js')]],
    ['check-links', [tool('check-links.js')]],
    ['check-doc-refs', [tool('check-doc-refs.js')]],
    ['check-policy', [tool('check-policy.js')]],
    ['check-vsix-assets', [tool('check-vsix-assets.js')]],
    ['test:vitest', [binScript('vitest', 'vitest', root), 'run', '--config', 'config/vitest.config.mts']],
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

/**
 * Keep the tasks whose name equals or contains a filter. A filter that matches no task is an error, so a typo or a
 * renamed task never turns into a silent pass.
 * @param {import('./parallel-run').Task[]} tasks @param {string[]} filters
 * @returns {{ tasks: import('./parallel-run').Task[], unmatched: string[] }}
 */
function selectTasks(tasks, filters) {
  const matches = (task, filter) => task.name === filter || task.name.includes(filter);
  return {
    tasks: tasks.filter((task) => filters.some((filter) => matches(task, filter))),
    unmatched: filters.filter((filter) => !tasks.some((task) => matches(task, filter))),
  };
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
 *   write?: (text: string) => void, includeUiTest?: boolean, only?: string[] }} [options]
 * @returns {Promise<number>} exit code
 */
async function verifyFast({
  root = ROOT, run, concurrency, write = (text) => process.stdout.write(text), includeUiTest, only,
} = {}) {
  const problem = missingDeps(root);
  if (problem) {
    write(`${problem}\n`);
    return 1;
  }
  let tasks = verifyTasks(root, { includeUiTest: only ? true : includeUiTest });
  if (only) {
    const picked = selectTasks(tasks, only);
    if (picked.unmatched.length) {
      write(`verify:fast --only: no task matches ${picked.unmatched.join(', ')}. Known tasks: ${tasks.map((t) => t.name).join(', ')}\n`);
      return 1;
    }
    tasks = picked.tasks;
  }
  const start = Date.now();
  const results = await runAll(tasks, { run, concurrency });
  return report('verify:fast', results, Date.now() - start, write);
}

/** @param {string[]} argv @returns {{ list: boolean, only?: string[] }} */
function parseArgs(argv) {
  const only = [];
  let seen = false;
  let bare = false;
  argv.forEach((arg, i) => {
    if (arg !== '--only') return;
    seen = true;
    const value = argv[i + 1];
    const names = value && !value.startsWith('--') ? value.split(',').map((name) => name.trim()).filter(Boolean) : [];
    if (!names.length) bare = true;
    only.push(...names);
  });
  if (bare) throw new Error('--only needs a comma-separated list of task names (see --list)');
  return { list: argv.includes('--list'), only: seen ? only : undefined };
}

if (require.main === module) {
  try {
    const { list, only } = parseArgs(process.argv.slice(2));
    if (list) {
      process.stdout.write(`${verifyTasks(ROOT, { includeUiTest: true }).map((task) => task.name).join('\n')}\n`);
    } else {
      verifyFast({ only }).then((code) => {
        process.exitCode = code;
      });
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { missingDeps, parseArgs, selectTasks, uiHasChanges, verifyFast, verifyTasks };
