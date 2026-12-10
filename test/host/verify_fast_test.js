'use strict';
// node test/run.js unit --grep verify_fast: npm run verify:fast runs every check in parallel, reports all failures with
// their output and a non-zero exit code, and stops before any check when dependencies are not installed.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runAll, runNode, report, defaultConcurrency } = require('../../tools/parallel-run');
const { missingDeps, parseArgs, verifyFast, verifyTasks } = require('../../tools/verify-fast');

const ROOT = path.resolve(__dirname, '..', '..');

const fakeRun = (failing, log = []) => async (task) => {
  log.push(task.name);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const ok = !failing.includes(task.name);
  return { name: task.name, ok, ms: 1, output: ok ? `${task.name} fine\n` : `${task.name} broke\n` };
};

async function main() {
  assert.deepStrictEqual(verifyTasks(ROOT, { includeUiTest: false }).map((task) => task.name).sort(), [
    'build-engine --check', 'build-host --check', 'build-page --check', 'build-platform --check', 'build-playback --check',
    'build-session --check', 'build-svelte --check', 'build-ui --check', 'check-comments', 'check-doc-refs','check-host-js', 'check-host-wire', 'check-links', 'check-loc-ratchet', 'check-no-new-js', 'check-personal-data',
    'check-policy', 'check-syntax', 'check-vsix-assets', 'dependency-cruiser', 'eslint', 'format:check', 'knip', 'test:vitest', 'twin:ledger', 'typecheck', 'typecheck:engine', 'typecheck:host', 'typecheck:page',
    'typecheck:platform', 'typecheck:playback', 'typecheck:session', 'typecheck:test-engine', 'typecheck:ui',
    'ui:check',
  ]);
  assert.ok(verifyTasks(ROOT, { includeUiTest: true }).some((task) => task.name === 'ui:test'));
  const format = verifyTasks(ROOT, { includeUiTest: false }).find((task) => task.name === 'format:check');
  assert.deepStrictEqual(format && format.args.slice(1), ['format'], 'format:check runs biome format without --write');
  for (const task of verifyTasks(ROOT, { includeUiTest: false }).filter((t) => /^build-(playback|session|platform|engine|page) /.test(t.name))) {
    assert.deepStrictEqual(task.args.slice(0, 1), [path.join('tools', 'build.js')], `${task.name} goes through tools/build.js`);
  }

  assert.strictEqual(defaultConcurrency(1), 2);
  assert.strictEqual(defaultConcurrency(4), 4);
  assert.strictEqual(defaultConcurrency(32), 6);

  const tasks = ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, args: [] }));
  let inFlight = 0;
  let peak = 0;
  const results = await runAll(tasks, {
    concurrency: 2,
    run: async (task) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, task.name === 'a' ? 20 : 2));
      inFlight--;
      if (task.name === 'd') throw new Error('d could not start');
      return { name: task.name, ok: task.name !== 'b', ms: 1, output: '' };
    },
  });
  assert.strictEqual(peak, 2);
  assert.deepStrictEqual(results.map((result) => [result.name, result.ok]),
    [['a', true], ['b', false], ['c', true], ['d', false], ['e', true]]);
  assert.match(results[3].output, /d could not start/);

  let text = '';
  const code = report('verify:fast', [
    { name: 'knip', ok: true, ms: 10, output: 'quiet\n' },
    { name: 'typecheck:ui', ok: false, ms: 20, output: 'error TS2322\n' },
    { name: 'check-links', ok: false, ms: 5, output: 'dead link\n' },
  ], 30, (chunk) => { text += chunk; });
  assert.strictEqual(code, 1);
  assert.match(text, /---- typecheck:ui failed ----\nerror TS2322/);
  assert.match(text, /---- check-links failed ----\ndead link/);
  assert.doesNotMatch(text, /quiet/);
  assert.match(text, /ok {4}knip/);
  assert.match(text, /FAIL {2}typecheck:ui/);
  assert.match(text, /2 of 3 failed in 30 ms wall time/);
  assert.strictEqual(report('x', [{ name: 'a', ok: true, ms: 1, output: '' }], 1, () => {}), 0);

  const log = [];
  let out = '';
  const exit = await verifyFast({
    root: ROOT, includeUiTest: false, run: fakeRun(['knip', 'check-syntax'], log), write: (t) => { out += t; },
  });
  assert.strictEqual(exit, 1);
  assert.strictEqual(log.length, verifyTasks(ROOT, { includeUiTest: false }).length, 'a failure does not stop the other checks');
  assert.match(out, /knip broke/);
  assert.match(out, /check-syntax broke/);
  assert.strictEqual(await verifyFast({ root: ROOT, includeUiTest: false, run: fakeRun([]), write: () => {} }), 0);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-verify-fast-'));
  try {
    assert.match(missingDeps(empty), /^Missing dependencies — run npm ci first\./);
    fs.mkdirSync(path.join(empty, 'node_modules'));
    assert.match(missingDeps(empty), /@types/);
    const ran = [];
    let said = '';
    assert.strictEqual(await verifyFast({ root: empty, run: fakeRun([], ran), write: (t) => { said += t; } }), 1);
    assert.deepStrictEqual(ran, [], 'no check starts without dependencies');
    assert.match(said, /run npm ci first/);
    fs.mkdirSync(path.join(empty, 'node_modules', '@types', 'node'), { recursive: true });
    assert.strictEqual(missingDeps(empty), null);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }

  const failed = await runNode({ name: 'child', args: ['-e', 'console.log("seen"); console.error("boom"); process.exit(3)'] });
  assert.strictEqual(failed.ok, false);
  assert.match(failed.output, /seen/);
  assert.match(failed.output, /boom/);
  assert.strictEqual((await runNode({ name: 'child', args: ['-e', ''] })).ok, true);

  assert.deepStrictEqual(parseArgs(['--only', 'eslint', '--only', 'typo']).only, ['eslint', 'typo'], 'every --only occurrence counts');
  assert.deepStrictEqual(parseArgs(['--only', 'a,b', '--only', 'c']).only, ['a', 'b', 'c']);
  assert.strictEqual(parseArgs([]).only, undefined);
  assert.throws(() => parseArgs(['--only', 'a', '--only']), /--only needs/, 'a bare later --only is an error');
  assert.throws(() => parseArgs(['--only', '--list']), /--only needs/);
  {
    const names = verifyTasks(path.resolve(__dirname, '..', '..'), { includeUiTest: true }).map((t) => t.name);
    const ran = [];
    let said = '';
    const root = path.resolve(__dirname, '..', '..');
    const code = await verifyFast({ root, only: [names[0], 'zz-no-such-task-zz'], run: fakeRun([], ran), write: (t) => { said += t; } });
    assert.strictEqual(code, 1, 'one unmatched --only filter fails the run');
    assert.deepStrictEqual(ran, [], 'nothing runs when any filter matches no task');
    assert.match(said, /zz-no-such-task-zz/);
  }

  finish('verify fast: ok');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
