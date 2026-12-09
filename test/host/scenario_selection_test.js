'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const lib = require('../vscode/lib');

const runner = path.join(__dirname, '../run.js');
const list = (pattern) => execFileSync(process.execPath, [runner, 'vscode', '--list', '--grep', pattern], {
  encoding: 'utf8',
});
const selected = list('^compare/compare_link/open/split-frame$');
assert.match(selected, /compare\s+compare_link\b/);
assert.doesNotMatch(selected, /compare_ui|compare_metrics/);
assert.match(list('^remote-stream/remote_stream_size/size-to-picture$'), /remote-stream\s+remote_stream_size\s*$/);
assert.match(list('^remote-stream/remote_stream_size/size.to.picture$'), /remote-stream\s+remote_stream_size\s*$/);

const rows = (pattern) => list(pattern).trim().split('\n').map((line) => line.trim().replace(/\s+/, ' '));
{ // Patterns that name cases or scenarios start only those (each launch costs a VS Code window).
  assert.deepEqual(rows('^ui/(ui|ui_info|ctxmenu)$'), ['ui ui, ui_info, ctxmenu']);
  assert.deepEqual(rows('^ui/(?:ui|ctxmenu)/'), ['ui ui, ctxmenu']);
  assert.deepEqual(rows('^(inspect|wheel-step)/(keyconflicts|wheel_step)$'), ['inspect keyconflicts', 'wheel-step wheel_step']);
  assert.deepEqual(rows('^ui/(ui_jumps|ui_info)'), ['ui ui_jumps, ui_jumps_settings, ui_info']);
  assert.deepEqual(rows('^ui/ui$|^wheel-step/wheel_step$'), ['ui ui', 'wheel-step wheel_step']);
  const unanchored = rows('wheel_step|keyconflicts|ctxmenu').map((row) => row.split(' ')[0]);
  for (const name of ['inspect', 'ui', 'wheel-step']) assert.ok(unanchored.includes(name), name);
  for (const name of ['compare', 'multiview', 'remote-stream', 'seeking', 'playback']) assert.ok(!unanchored.includes(name), name);
  const dynamic = rows('wasm/hevc10_4k').map((row) => row.split(' ')[0]);
  assert.ok(dynamic.includes('wheel-step'), 'a result name assembled at run time keeps its scenario');
  assert.ok(rows('^never{|size-to-picture').length > 1, 'a literal { does not hide the other alternative');
}

const sub = execFileSync(process.execPath, [runner, 'vscode', '--list', '--sub', '^compare/compare_link/'], {
  encoding: 'utf8',
});
assert.match(sub, /compare\s+compare_link\b/);
assert.doesNotMatch(sub, /compare_ui|compare_metrics/);

lib.withSelection((name) => name === 'keep', () => {
  const R = lib.recorder();
  let ran = false;
  R.run('drop', () => { ran = true; });
  R.t('drop')(false, 'filtered');
  R.skip('drop', 'filtered');
  R.t('keep')(true);
  assert.equal(ran, false);
  assert.deepEqual(R.out.map((r) => r.name), ['keep']);
});
const { selectScenarios, collectResults, rerunTargets, unstartedScenarios } = require('../vscode/selection');
const scenarios = [{ name: 'demo', steps: [{ case: 'raw' }] }, { name: 'later', steps: [{ case: 'other' }] }];

{ // An alternation of literal names starts only those scenarios and cases, not the whole layer.
  const many = ['open-formats', 'native', 'remote-stream', 'seeking'].map((name) =>
    ({ name, steps: [{ case: name.replace('-', '_') }, { case: 'other' }] }));
  const pick = (re) => selectScenarios(many, re).map((s) => `${s.name}:${s.steps.map((t) => t.case).join(',')}`);
  assert.deepEqual(pick(/^(open-formats|native)$/), ['open-formats:open_formats,other', 'native:native,other']);
  assert.deepEqual(pick(/^(?:open-formats|native)$/), ['open-formats:open_formats,other', 'native:native,other']);
  assert.deepEqual(pick(/^open-formats$|^native$/), ['open-formats:open_formats,other', 'native:native,other']);
  assert.deepEqual(pick(/^(open-formats\/open_formats|native\/other)$/), ['open-formats:open_formats', 'native:other']);
  const [[exact]] = selectScenarios(many, /^(seeking\/seeking\/a|seeking\/seeking\/b)$/).map((s) => s.steps);
  assert.deepEqual(exact.expected, ['seeking/seeking/a', 'seeking/seeking/b']);
  const [[mixed]] = selectScenarios([{ name: 'compare', steps: [{ case: 'compare_ui' }] }],
    /^compare\/compare_ui\/.*$|^compare\/compare_ui\/does-not-exist$/).map((s) => s.steps);
  assert.deepEqual(mixed.expected, [], 'a wildcard branch means no single result is promised');
  assert.equal(pick(/^(open|nat)ive/).length, 1, 'only the scenario that can match is launched');
  assert.equal(pick(/\w+e/).length, 4, 'a pattern with no literal text still selects broadly');
  const sources = (scenario, step) => (step.case === 'other' ? 'extra-result' : null);
  assert.deepEqual(selectScenarios(many, /extra-result/, null, null, sources).map((s) => s.name), many.map((s) => s.name));
  assert.deepEqual(selectScenarios(many, /seeking/, null, null, () => 'x').map((s) => s.name), ['seeking']);
}

const [[broad]] = selectScenarios(scenarios, /requested/).map((s) => s.steps);
const aborted = { name: 'earlier', ok: false, abort: true, problems: ['setup broke'] };
assert.deepEqual(collectResults('demo/raw', [aborted], broad.selected, broad.expected),
  [{ ...aborted, name: 'demo/raw/earlier' }]);

const targets = ['demo/raw/one', 'demo/raw/two', 'demo/raw/three'];
const [rerun] = selectScenarios(scenarios, null, null, targets);
const step = rerun.steps[0];
const results = collectResults('demo/raw', [
  { name: 'one', ok: true }, { name: 'two', ok: true, skipped: 'unavailable' },
  { name: 'unrelated', ok: true, skipped: 'unavailable' },
], step.selected, step.expected);
assert.deepEqual(results.filter((r) => !r.ok).map((r) => r.name), targets.slice(1));
assert.ok(results.filter((r) => !r.ok).every((r) => /did not run/.test(r.problems[0])));

// An aborting error survives a filter that excludes its section (recorder level, like picture_size).
lib.withSelection((name) => name === 'compare/panel-page', () => {
  const R = lib.recorder();
  R.t('compare/button-and-mode')(false, 'never recorded');
  R.abort('compare/error', 'setup threw');
  assert.deepEqual(R.out.map((r) => [r.name, r.ok, r.abort]), [['compare/error', false, true]]);
});

// An ordinary failure outside the selection is dropped (compare_ui continues after failed checks).
const [[bar]] = selectScenarios([{ name: 'compare', steps: [{ case: 'compare_ui' }] }], /^compare\/compare_ui\/bar$/)
  .map((s) => s.steps);
const ui = collectResults('compare/compare_ui', [
  { name: 'start/drop', ok: false, problems: ['x'] }, { name: 'bar', ok: true, problems: [] },
], bar.selected, bar.expected);
assert.deepEqual(ui.map((r) => [r.name, r.ok]), [['compare/compare_ui/bar', true]]);

// A recovered setup error does not demand the error bucket on rerun: its case is the target.
const failedReport = { tests: [{ name: 'compare/picture_size/compare/error', ok: false, abort: true }] };
assert.deepEqual(rerunTargets(failedReport), ['compare/picture_size']);
const [[again]] = selectScenarios([{ name: 'compare', steps: [{ case: 'picture_size' }] }], null, null,
  rerunTargets(failedReport)).map((s) => s.steps);
const recovered = collectResults('compare/picture_size', [{ name: 'compare/panel-page', ok: true, problems: [] }],
  again.selected, again.expected);
assert.ok(recovered.every((r) => r.ok));

// remote_stream_long: an exception reaches the runner as an abort, which a (decision|seeks) filter keeps;
// after recovery the rerun asks for the case, not for a bucket that never reappears.
const longScenarios = [{ name: 'remote-stream', steps: [{ case: 'remote_stream_long' }] }];
const [[longStep]] = selectScenarios(longScenarios, /^remote-stream\/remote_stream_long\/(decision|seeks)$/)
  .map((s) => s.steps);
// Run the real case with a throwing openClip: the exception must escape, as the runner then records it.
const os = require('node:os');
const fs = require('node:fs');

// The case reuses a clip made in the temp dir; a placeholder there keeps this test off ffmpeg.
async function longCaseRejection() {
  const longCase = require('../vscode/cases/remote_stream').find((c) => c.name === 'remote_stream_long');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-sel-'));
  fs.mkdirSync(path.join(tmp, 'vpe-rs-case'));
  fs.writeFileSync(path.join(tmp, 'vpe-rs-case', 'rs_sync_200s.mkv'), '');
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  Object.assign(process.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  const h = { scenario: 'remote-stream', closeClip: async () => {}, esc: lib.esc,
    openClip: async () => { throw new Error('no first frame'); } };
  try {
    return await longCase.run({ lines: [], waitLog: async () => '' }, h).then(() => null, (e) => e);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(async () => {
const escaped = await longCaseRejection();
assert.equal(escaped && escaped.message, 'no first frame');
// What the runner (scenarios.js) records for that rejection.
const thrown = collectResults('remote-stream/remote_stream_long',
  [{ ok: false, abort: true, problems: [escaped.message] }], longStep.selected, longStep.expected);
assert.deepEqual(thrown.map((r) => [r.name, r.ok]), [['remote-stream/remote_stream_long', false]]);
const longReport = { tests: thrown };
assert.deepEqual(rerunTargets(longReport), ['remote-stream/remote_stream_long']);
const [[longAgain]] = selectScenarios(longScenarios, null, null, rerunTargets(longReport)).map((s) => s.steps);
const longOk = collectResults('remote-stream/remote_stream_long',
  [{ name: 'decision', ok: true, problems: [] }, { name: 'seeks', ok: true, problems: [] }],
  longAgain.selected, longAgain.expected);
assert.ok(longOk.length === 2 && longOk.every((r) => r.ok));

// Reports saved before `abort` existed: their setup error buckets are recognised by name.
for (const name of ['picture-size/picture_size/compare/error', 'compare/compare_ui/error',
  'remote-stream/remote_stream_long/rs_sync_200s.mkv']) {
  const owner = name.split('/').slice(0, 2).join('/');
  assert.deepEqual(rerunTargets({ tests: [{ name, ok: false }] }), [owner]);
}

// An interrupted section is failed next to the abort entry, never left passing.
{
  let start;
  lib.withSelection(() => true, () => {
    const R = lib.recorder();
    const ok = R.t('compare/panel-page');
    ok(false, 'interrupted: boom');
    R.abort('compare/error', 'boom');
    start = R.out;
  });
  assert.deepEqual(start.map((r) => [r.name, r.ok]), [['compare/panel-page', false], ['compare/error', false]]);
}
const casesDir = path.join(__dirname, '../vscode/cases');
for (const f of fs.readdirSync(casesDir)) {
  const src = fs.readFileSync(path.join(casesDir, f), 'utf8');
  assert.ok(!/name: '(?:compare\/)?error', ok: false(?!, abort)/.test(src), `${f}: error bucket without abort`);
}

for (const completed of [[], [{ name: 'demo' }]]) {
  const unstarted = unstartedScenarios(scenarios, completed);
  assert.deepEqual(unstarted, completed.length ? ['later'] : ['demo', 'later']);
  const report = { tests: [], unstarted };
  assert.deepEqual(selectScenarios(scenarios, null, null, rerunTargets(report)).map((s) => s.name), unstarted);
}
finish('scenario selection: ok');
})();
