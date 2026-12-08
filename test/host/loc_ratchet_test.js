'use strict';
// Do not bump ceilings without explicit maintainer approval — split the file instead. This test, tools/check-loc-ratchet.js,
// tools/loc-ratchet.json and the verify:fast wiring (tools/verify-fast.js, tools/premerge.js, package.json scripts) are human-gated in policy/autonomy.json, so tools/land.js refuses to land a raise on its own.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { countCodeLines, violations, updatedCeilings, run } = require('../../tools/check-loc-ratchet');
const { selectTasks, parseArgs } = require('../../tools/verify-fast');
const { classifyDiff, refusals } = require('../../tools/land');

const policy = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'policy', 'autonomy.json'), 'utf8'));
for (const file of ['test/host/loc_ratchet_test.js', 'tools/check-loc-ratchet.js', 'tools/verify-fast.js', 'test/host/verify_fast_test.js', 'tools/premerge.js']) {
  const cls = classifyDiff([{ path: file, status: 'M' }], {}, policy);
  assert.equal(cls.tier, 'humanGate', `${file} must stay human-gated: do not bump ceilings without explicit maintainer approval — split the file instead`);
  assert.match(refusals(cls, {}, policy).join(), /--allow-human-gate/);
}

const sample = [
  '// header comment',
  '',
  '/* block',
  '   comment */',
  'const a = 1; // trailing',
  '/** jsdoc',
  ' * @type {number}',
  ' */',
  'const url = "http://x/*not a comment*/";',
  'const re = /\\/\\/ not a comment/;',
  'const t = `line one // kept',
  '',
  'line three`;',
  'function f() {',
  '  /* inline */ return a;',
  '}',
  '',
].join('\n');
assert.equal(countCodeLines(sample), 9, 'strings, regexes and template lines count; comments and blanks do not');
assert.equal(countCodeLines(''), 0);
assert.equal(countCodeLines('// only\n\n/* x */\n'), 0);
assert.equal(countCodeLines('interface A {\n  // note\n  x: number;\n}\nconst a = <A>{ x: 1 };\n', 'a.ts'), 4, 'TypeScript, type assertions included');
const component = [
  '<script lang="ts">',
  '  // comment',
  '  let n = $state(0);',
  '</script>',
  '',
  '<!-- markup comment -->',
  '<button onclick={() => n++}>',
  '  {n}',
  '</button>',
  '<style>',
  '  /* style comment */',
  '  button { color: red; }',
  '</style>',
].join('\n');
assert.equal(countCodeLines(component, 'C.svelte'), 7, 'Svelte: script code as TS, markup and styles by non-blank line');

assert.deepEqual(violations({ 'a.js': 10, 'b.js': 5 }, { 'a.js': 10, 'b.js': 5 }), [], 'at the ceiling passes');
const [message] = violations({ 'media/engine.js': 2715 }, { 'media/engine.js': 2711 });
assert.equal(message, 'media/engine.js: 2715 > ceiling 2711 (+4 code LOC). Move new logic into strict TS modules instead of growing legacy JS.');
assert.match(violations({ 'media/page/UnifiedPage.ts': 9 }, { 'media/page/UnifiedPage.ts': 8 })[0], /Split new logic into a focused module or component/);

assert.deepEqual(updatedCeilings({ a: 8, b: 12 }, { a: 10, b: 10 }, false), { a: 8, b: 10 }, 'lowers, never raises');
assert.deepEqual(updatedCeilings({ a: 8, b: 12 }, { a: 10, b: 10 }, true), { a: 8, b: 12 });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loc-ratchet-'));
try {
  const ceilingFile = path.join(dir, 'ceilings.json');
  const logs = [];
  const opts = { root: dir, ceilingFile, write: (t) => logs.push(['out', t]), error: (t) => logs.push(['err', t]) };
  const setSource = (lines) => fs.writeFileSync(path.join(dir, 'm.js'), Array.from({ length: lines }, (_, i) => `const v${i} = ${i};`).join('\n'));
  const ceilings = () => JSON.parse(fs.readFileSync(ceilingFile, 'utf8'))['m.js'];
  fs.writeFileSync(ceilingFile, JSON.stringify({ 'm.js': 10 }));

  setSource(10);
  assert.equal(run(opts), 0);
  setSource(11);
  assert.equal(run(opts), 1);
  assert.match(logs.at(-1)[1], /m\.js: 11 > ceiling 10 \(\+1 code LOC\)/);
  assert.equal(run({ ...opts, update: true }), 1, '--update alone refuses to raise');
  assert.equal(ceilings(), 10);
  setSource(7);
  assert.equal(run({ ...opts, update: true }), 0);
  assert.equal(ceilings(), 7, '--update lowers the ceiling');
  setSource(9);
  assert.equal(run({ ...opts, update: true }), 1);
  assert.equal(ceilings(), 7);
  assert.equal(run({ ...opts, update: true, allowRaise: true }), 0);
  assert.equal(ceilings(), 9, '--allow-raise may raise');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const tasks = [{ name: 'eslint' }, { name: 'typecheck' }, { name: 'typecheck:ui' }, { name: 'check-loc-ratchet' }];
assert.deepEqual(selectTasks(tasks, ['typecheck:ui']).tasks.map((t) => t.name), ['typecheck:ui']);
assert.deepEqual(selectTasks(tasks, ['typecheck']).tasks.map((t) => t.name), ['typecheck', 'typecheck:ui'], 'substring match');
assert.deepEqual(selectTasks(tasks, ['eslint', 'nope']).unmatched, ['nope'], 'a filter that matches nothing is reported');
assert.deepEqual(parseArgs(['--only', 'a, b']), { list: false, only: ['a', 'b'] });
assert.deepEqual(parseArgs(['--list']), { list: true, only: undefined });
assert.throws(() => parseArgs(['--only']));
assert.throws(() => parseArgs(['--only', '--list']));
finish();
