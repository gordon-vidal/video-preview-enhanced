'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { load } = require('../vscode/thin-list');
const { selectScenarios, rerunTargets } = require('../vscode/selection');

const dir = path.join(__dirname, '../vscode/thin');
const expected = [
  'compare-wiring', 'export-commands', 'gpu-pixels', 'hdr-output', 'native-ffmpeg',
  'remote-transcode', 'url', 'vscode-platform', 'wasm-audio-previews', 'webcodecs',
];
const cases = {};
const list = load(cases);
assert.deepEqual(list.map((scenario) => scenario.name), expected);

const forbidden = new Set(['sleep', 'waitLog', 'lines', 'pageError', 'report', 'match', 'matchAll', 'RegExp']);

for (const { name, steps } of list) {
  const file = path.join(dir, name + '.js');
  const checks = require(file);
  assert.ok(Array.isArray(checks) && checks.length > 0, name);
  for (const check of checks) {
    assert.equal(typeof check.run, 'function', `${name}/${check.name} run`);
    assert.ok(check.fixture && Object.hasOwn(check.fixture, 'clip'), `${name}/${check.name} fixture`);
    assert.ok([null, 'string', 'function'].includes(check.fixture.clip === null ? null : typeof check.fixture.clip));
    if (check.ffmpeg !== undefined) assert.equal(typeof check.ffmpeg, 'boolean');
    for (const key of ['settings', 'env']) {
      if (check[key] !== undefined) assert.equal(Object.getPrototypeOf(check[key]), Object.prototype);
    }
  }
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  function visit(node) {
    const where = `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    assert.ok(!ts.isRegularExpressionLiteral(node), `${where}: use structured probes for assertions`);
    if (ts.isIdentifier(node) || ts.isStringLiteral(node)) {
      assert.ok(!forbidden.has(node.text), `${where}: ${node.text} is unavailable in a thin check`);
      if (ts.isStringLiteral(node)) assert.ok(!node.text.includes('/cases/'), `${where}: legacy case reference`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(steps.length > 0, name);
  assert.equal(new Set(steps.map((step) => step.case)).size, steps.length, name);
  for (const step of steps) {
    assert.match(step.case, /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
    assert.equal(typeof cases[step.caseId]?.run, 'function');
    const selected = selectScenarios(list, new RegExp(`^${step.caseId}$`));
    const failed = rerunTargets({ tests: [{ name: step.caseId, ok: false }] });
    assert.deepEqual(selectScenarios(list, null, null, failed).flatMap((s) => s.steps.map((c) => c.caseId)),
      [step.caseId]);
    assert.deepEqual(selected.flatMap((scenario) => scenario.steps.map((check) => check.caseId)), [step.caseId]);
  }
}
const grouped = selectScenarios(list, /^(webcodecs\/step-exact|vscode-platform\/restore-tabs)$/);
assert.deepEqual(grouped.flatMap((s) => s.steps.map((c) => c.caseId)),
  ['vscode-platform/restore-tabs', 'webcodecs/step-exact']);

console.log('thin layer-3 rules: ok');
