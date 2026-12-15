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
  const wired = verifyTasks(ROOT, { includeUiTest: false });
  const names = wired.map((task) => task.name);
  assert.deepStrictEqual(names.filter((name, i) => names.indexOf(name) !== i), [], 'task names are unique');
  const scripts = wired.flatMap((task) => task.args.filter((arg) => /^(tools|test)[\\/].*\.js$/.test(arg)).map((arg) => arg.replace(/\\/g, '/')));
  assert.deepStrictEqual(scripts.filter((script, i) => scripts.indexOf(script) !== i && script !== 'tools/build.js'), [], 'no script is wired twice');
  assert.deepStrictEqual(scripts.filter((script) => !fs.existsSync(path.join(ROOT, script))), [], 'every wired script exists');
  const NOT_IN_VERIFY_FAST = ['check-ruleset.js', 'check-stack-limits.js'];
  const checks = fs.readdirSync(path.join(ROOT, 'tools')).filter((file) => /^check-.*\.js$/.test(file));
  assert.deepStrictEqual(NOT_IN_VERIFY_FAST.filter((file) => !checks.includes(file) || scripts.includes(`tools/${file}`)), [], 'the exemptions are real files that are not wired');
  assert.deepStrictEqual(checks.filter((file) => !scripts.includes(`tools/${file}`) && !NOT_IN_VERIFY_FAST.includes(file)), [], 'every tools/check-*.js runs in verify:fast');
  for (const name of ['format:check', 'knip', 'eslint', 'typecheck', 'dependency-cruiser', 'test:vitest', 'twin:ledger', 'ui:check', 'build-host --check', 'build-ui --check', 'build-svelte --check',
    ...['engine', 'page', 'platform', 'playback', 'session'].map((bundle) => `build-${bundle} --check`),
    ...['engine', 'host', 'page', 'platform', 'playback', 'session', 'test-engine', 'ui'].map((project) => `typecheck:${project}`)]) {
    assert.ok(names.includes(name), `${name} runs in verify:fast`);
  }
  const configs = wired.flatMap((task) => task.args.filter((arg) => /^config\/.*\.(json|cjs|mts)$/.test(arg)));
  assert.deepStrictEqual(configs.filter((config) => !fs.existsSync(path.join(ROOT, config))), [], 'every wired config exists');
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
