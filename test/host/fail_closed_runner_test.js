'use strict';
// The runner never reports green for zero checks: --grep matching nothing exits 1 (layers 1-2 and layer 4's
// scenario list), --changed on ui/ files is relevant, the twin layer is numbered 3, vpe-ui.js is a required bundle,
// and the debug probe refuses to click what a user could not.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');
const { spawnSync } = require('node:child_process');
after(() => finish('fail-closed runner: all tests ran'));

const ROOT = path.resolve(__dirname, '..', '..');
const run = (script, args) => spawnSync(process.execPath, [path.join(ROOT, script), ...args], { cwd: ROOT, encoding: 'utf8', windowsHide: true, env: { ...process.env, VPE_TEST_PARALLEL: '' } });
const NOTHING = 'zz-no-such-test-zz';

test('--grep matching no layer 1-2 file exits 1', () => {
  const r = run('test/run.js', ['unit', '--grep', NOTHING, '--list']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /matches no test file/);
});

test('an empty or missing --grep value exits 1 instead of running unfiltered', () => {
  for (const args of [['unit', '--grep', '', '--list'], ['unit', '--list', '--grep']]) {
    const r = run('test/run.js', args);
    assert.equal(r.status, 1, `${JSON.stringify(args)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /--grep needs a non-empty pattern/);
  }
});

test('the aggregate --json report carries git meta', () => {
  const out = path.join(require('node:os').tmpdir(), `vpe-json-${process.pid}.json`);
  try {
    const r = run('test/run.js', ['unit', '--grep', NOTHING, '--list', '--json', out]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    const j = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.deepEqual(Object.keys(j.git).sort(), ['branch', 'commit', 'dirty']);
  } finally { fs.rmSync(out, { force: true }); }
});

test('--grep naming a path no layer 4 scenario has exits 1 (a looser one that runs zero results fails after the run)', () => {
  const r = run('test/vscode/scenarios.js', ['--grep', '^zz-no-such/zz-case$', '--list']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /matches no scenario/);
});

test('the layers are numbered unit 1, engine 2, twin 3, vscode 4, perf 5', () => {
  const text = fs.readFileSync(path.join(ROOT, 'test', 'run.js'), 'utf8');
  const alias = /const ALIAS = (\{[^}]*\})/.exec(text)[1];
  const a = new Function(`return ${alias}`)();
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => a[n]), ['unit', 'engine', 'twin', 'vscode', 'perf']);
  assert.match(text, /'vpe-ui\.js'/);
});

test('pickChanged treats ui/ as relevant: an unmapped ui file selects the whole layer', () => {
  const { pickChanged } = require('../run.js');
  const entries = [{ file: 'test/host/a_test.js', sources: ['media/a.js'] }, { file: 'test/host/b_test.js', sources: ['media/b.js'] }];
  const r = pickChanged(entries, ['ui/src/Foo.svelte']);
  assert.deepEqual(r.unsure, ['ui/src/Foo.svelte']);
  assert.equal(r.picked.length, 2);
  assert.equal(pickChanged(entries, ['docs/x.md']).picked.length, 0, 'docs stay irrelevant');
});

test('the twin layer fails (exit 1) while test/twin/run.js is missing', { skip: fs.existsSync(path.join(ROOT, 'test', 'twin', 'run.js')) && 'twin runner exists' }, () => {
  const r = run('test/run.js', ['twin']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /test\/twin\/run\.js does not exist/);
});
