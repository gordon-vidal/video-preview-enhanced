'use strict';
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const status = require('../vscode/status');
const lastRun = require('../last-run');
const land = require('../../tools/land');
const checkPolicy = require('../../tools/check-policy');
const review = require('../../tools/review');
const premerge = require('../../tools/premerge');
const wtReady = require('../../tools/wt-ready');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-factory-test-'));
const write = (rel, text) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  return file;
};

try {
  // where.js --json: always exits 0 and carries the orientation fields
  const w = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'where.js'), '--json'], { encoding: 'utf8' });
  assert.strictEqual(w.status, 0, w.stderr);
  const where = JSON.parse(w.stdout);
  for (const k of ['root', 'worktree', 'branch', 'dirty', 'nodeModules', 'uiNodeModules', 'mediaDist', 'vscodeLock', 'benchLock', 'lastCommits']) {
    assert.ok(k in where, `where --json has ${k}`);
  }
  assert.ok(Array.isArray(where.lastCommits) && where.lastCommits.length <= 3);

  // status.js --json on the real machine: exit 0, never throws
  const s = spawnSync(process.execPath, [path.join(ROOT, 'test', 'vscode', 'status.js'), '--json'], { encoding: 'utf8' });
  assert.strictEqual(s.status, 0, s.stderr);
  assert.ok('vscodeLock' in JSON.parse(s.stdout) && 'benchLock' in JSON.parse(s.stdout));

  // status.js on fixtures: lock owners, dead PIDs, newest log, newest scenario verdict
  const now = Date.now();
  write(`vpe-vscode-lock/scenarios-${process.pid}-${now - 120000}`, '1');
  write('vpe-vscode-lock/vscode-2147480000-1000', '1');
  const vl = status.vscodeLock(tmp, now);
  assert.ok(vl.held);
  const live = vl.owners.find((o) => o.pid === process.pid);
  assert.ok(live.alive && live.layer === 'scenarios' && Math.abs(live.ageMs - 120000) < 1000);
  assert.strictEqual(vl.owners.find((o) => o.pid === 2147480000).alive, false);
  assert.strictEqual(status.vscodeLock(path.join(tmp, 'nope'), now).held, false);
  write('bench.lock/owner.json', { pid: process.pid, cmd: 'node bench', at: new Date(now - 5000).toISOString() });
  const bl = status.benchLock(tmp, now, path.join(tmp, 'bench.lock'));
  assert.ok(bl.held && bl.alive && bl.cmd === 'node bench');
  write('vpe-vscode-a/vpe.log', 'one\ntwo\nthree\n');
  assert.deepStrictEqual(status.newestVpeLog(tmp, 2).tail, ['two', 'three']);
  write('out/scenarios-2026-01-01T00-00-00-000Z.json', { tests: [{ ok: true }], seconds: 3 });
  write('out/scenarios-2026-01-02T00-00-00-000Z.json', { tests: [{ ok: true }, { ok: false, name: 'x' }], seconds: 9 });
  const verdict = status.newestScenarioReport(path.join(tmp, 'out'));
  assert.deepStrictEqual([verdict.verdict, verdict.failed, verdict.total], ['FAIL', 1, 2]);
  assert.match(status.render(status.collect({ tmp, outDir: path.join(tmp, 'out'), now })), /last verdict : FAIL/);

  // last-run.js on synthetic reports
  const dir = path.join(tmp, 'runs');
  write('runs/unit-2026-01-01T00-00-00-000Z.json', { layer: 'unit', wallMs: 5000, started: '2026-01-01T00:00:00Z', results: [{ file: 'a_test.js', ok: true, ms: 100 }] });
  write('runs/unit-2026-01-02T00-00-00-000Z.json', {
    layer: 'unit', wallMs: 9000, started: '2026-01-02T00:00:00Z',
    results: [{ file: 'a_test.js', ok: true, ms: 4000 }, { file: 'b_test.js', ok: false, ms: 50, why: 'exit 1', tail: 'boom\nAssertionError: nope' }, { file: 'c_test.js', ok: true, ms: 9 }],
  });
  write('runs/scenarios-2026-01-03T00-00-00-000Z.json', { wallMs: 1000, tests: [{ ok: false, name: 'seek', problems: ['frame 3 != 4'] }], cases: [{ case: 'seek', ms: 700 }] });
  const reports = lastRun.listReports([dir], 'unit');
  assert.strictEqual(reports.length, 2);
  const run = lastRun.load(reports[reports.length - 1].file);
  const failedText = lastRun.summarizeRun(run, { failed: true });
  assert.match(failedText, /2 passed, 1 failed/);
  assert.match(failedText, /FAIL b_test\.js/);
  assert.match(failedText, /AssertionError: nope/);
  assert.doesNotMatch(failedText, /c_test/);
  const slow = lastRun.summarizeRun(run, { slow: 1 });
  assert.match(slow, /4\.0 s .*a_test\.js/);
  assert.doesNotMatch(slow, /b_test/);
  assert.match(lastRun.summarizeRun(run, { caseRe: /^c_/ }), /c_test/);
  const hist = lastRun.history(reports, 5).split('\n');
  assert.strictEqual(hist.length, 3);
  assert.match(hist[1], /unit\s+2\s+1/);
  const sc = lastRun.load(lastRun.listReports([dir], 'vscode')[0].file);
  assert.match(lastRun.summarizeRun(sc, { failed: true }), /seek.*\n.*frame 3 != 4/);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'test', 'last-run.js'), 'unit', '--failed', '--dir', dir], { encoding: 'utf8' });
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /b_test\.js/);
  assert.deepStrictEqual(lastRun.parseArgs(['engine', '--slow', '3', '--case', 'x']).slow, 3);

  // land.js classifier
  const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8'));
  const cls = (files, stat = {}) => land.classifyDiff(files, stat, policy);
  const f = (p, status = 'M', extra = {}) => ({ path: p, status, ...extra });
  assert.strictEqual(cls([f('src/host.js'), f('docs/a.md')]).tier, 'auto');
  assert.strictEqual(cls([f('src/host.js'), f('ui/src/Bar.svelte')]).tier, 'autoVisual');
  assert.strictEqual(cls([f('media/player.css')]).tier, 'autoVisual');
  assert.strictEqual(cls([f('media/deep/player.css')]).tier, 'auto', 'media/*.css is not recursive');
  for (const p of ['policy/autonomy.json', 'tools/land.js', 'test/vscode/journeys/a.js', 'test/twin/specs/deep/b.js', 'test/twin/parity-ledger.json']) {
    assert.strictEqual(cls([f(p)]).tier, 'humanGate', p);
  }
  const pkg = (a, b) => f('package.json', 'M', { before: JSON.stringify(a), after: JSON.stringify(b) });
  assert.strictEqual(cls([pkg({ version: '1.0.0', scripts: { a: 'x' } }, { version: '1.0.0', scripts: { a: 'y' } })]).tier, 'auto');
  assert.strictEqual(cls([pkg({ version: '1.0.0' }, { version: '1.0.1' })]).tier, 'humanGate');
  assert.strictEqual(cls([pkg({ dependencies: {} }, { dependencies: { x: '1' } })]).tier, 'humanGate');
  assert.strictEqual(cls([f('package.json')]).tier, 'humanGate', 'no before/after: conservative');
  // The content-rule machinery, on a synthetic policy: the shipped one has none.
  const ruled = { humanGate: { contentRules: [
    { id: 'flag', path: 'src/x.js', changedLinePattern: 'FLAG' },
    { id: 'big', paths: ['media/old/*.js'], minDeletedLines: 500 },
  ] } };
  const rcls = (files, stat = {}) => land.classifyDiff(files, stat, ruled);
  assert.strictEqual(rcls([f('src/x.js', 'M', { patch: '+  const a = process.env.FLAG;\n-  const a = 1;' })]).tier, 'humanGate');
  assert.strictEqual(rcls([f('src/x.js', 'M', { patch: '+  something else' })]).tier, 'auto');
  assert.strictEqual(rcls([f('media/old/a.js', 'M')], { 'media/old/a.js': { added: 0, deleted: 501 } }).tier, 'humanGate');
  assert.strictEqual(rcls([f('media/old/a.js', 'M')], { 'media/old/a.js': { added: 0, deleted: 500 } }).tier, 'auto');
  assert.strictEqual(cls([f('src/host.js')]).gates.length, 0);

  // tamper guard
  const del = cls([f('test/vscode/journeys/a.js', 'D')]);
  assert.strictEqual(del.tamper.length, 1);
  assert.strictEqual(cls([f('test/vscode/journeys/journeys.js', 'D')]).tamper.length, 1, 'deleting a real journey file trips the guard');
  assert.strictEqual(cls([f('test/twin/specs/svelte-surfaces.spec.js', 'D')]).tamper.length, 1, 'deleting a twin spec trips the guard');
  assert.strictEqual(cls([f('test/twin/specs/svelte-surfaces.spec.js', 'M', { patch: '-assert.ok(a);\n-assert.ok(b);\n+assert.ok(a);' })]).tamper.length, 1, 'weakening a twin spec trips the guard');
  assert.strictEqual(cls([f('test/vscode/journeys/c.js', 'R')]).tamper.length, 1, 'a rename with no known source is conservative');
  const away = cls([f('test/old/a.js', 'R', { from: 'test/vscode/journeys/a.js' })]);
  assert.strictEqual(away.tamper.length, 1, 'R100 test/vscode/journeys/a.js -> test/old/a.js is renamed away');
  assert.match(away.tamper[0].detail, /renamed away/);
  assert.strictEqual(away.tier, 'humanGate', 'the old protected path is gated too');
  const gatedRename = cls([f('tools/x.js', 'R', { from: 'tools/land.js' })]);
  assert.strictEqual(gatedRename.tier, 'humanGate', 'R090 tools/land.js -> tools/x.js still hits the human-gated source path');
  assert.ok(gatedRename.gates.some((g) => g.path === 'tools/land.js'));
  const inside = cls([f('test/vscode/journeys/b.js', 'R', { from: 'test/vscode/journeys/a.js', patch: '-assert.ok(a);\n-assert.ok(b);\n+assert.ok(a);' })]);
  assert.strictEqual(inside.tamper.length, 1, 'a rename within protected tests runs the assertion check');
  assert.match(inside.tamper[0].detail, /1 net assertion/);
  assert.strictEqual(cls([f('test/vscode/journeys/b.js', 'R', { from: 'test/vscode/journeys/a.js' })]).tamper.length, 0, 'a pure rename inside protected tests is not renamed away');
  const weaken = cls([f('test/vscode/journeys/c.js', 'M', { patch: '-assert.strictEqual(a, 1);\n-assert.ok(b);\n+assert.ok(b);' })]);
  assert.match(weaken.tamper[0].detail, /1 net assertion/);
  const grow = cls([f('test/vscode/journeys/c.js', 'M', { patch: '-assert.ok(a);\n+assert.ok(a);\n+assert.ok(b);' })]);
  assert.strictEqual(grow.tamper.length, 0);
  assert.strictEqual(cls([f('test/host/x_test.js', 'D')]).tamper.length, 0, 'only protected paths are guarded');
  // Fail closed: a glob that matches no tracked file guards nothing (it names a path that moved or never existed).
  assert.deepStrictEqual(checkPolicy.checkPolicy(ROOT), []);
  assert.ok(checkPolicy.policyGlobs(policy).length > 0);
  assert.deepStrictEqual(checkPolicy.deadGlobs({ humanGate: { paths: ['tools/*.js', 'gone/**'], contentRules: [{ path: 'nope.js' }] }, autoVisual: ['ui/**'] },
    ['tools/land.js', 'ui/a.svelte']), ['gone/**', 'nope.js']);
  assert.deepStrictEqual(checkPolicy.deadGlobs({ diffShape: { testPaths: ['test/**', 'gone/**'], testPort: { from: ['old/*.js'], to: ['test/*.ts'] }, productionPaths: ['src/**', 'lost/**'] } },
    ['test/a.ts', 'src/b.js']), ['gone/**', 'old/*.js', 'lost/**'], 'diffShape globs fail closed too');
  assert.deepStrictEqual(checkPolicy.deadGlobs({ humanGate: { ceilingFiles: ['config/gone.json'], packageJsonGlobs: ['**/package.json', 'nested/package.json'] } },
    ['package.json']), ['nested/package.json', 'config/gone.json'], 'ceiling and package.json globs fail closed too');
  assert.ok(land.globToRegExp('a/**/b.js').test('a/x/y/b.js') && !land.globToRegExp('a/*.js').test('a/x/b.js'));
  assert.deepStrictEqual(land.parseNameStatus('M\0a.js\0D\0b.js\0R100\0old.js\0new.js\0').map((x) => x.status + x.path), ['Ma.js', 'Db.js', 'Rnew.js']);
  const parsedLand = land.parseArgs(['b', '--dry-run', '--allow-human-gate']);
  assert.deepStrictEqual(
    [parsedLand.branch, parsedLand.dryRun, parsedLand.checkOnly, parsedLand.allowHumanGate, parsedLand.holdoutReason, parsedLand.full, parsedLand.openPr],
    ['b', true, false, true, '', false, false],
  );
  assert.throws(() => land.parseArgs([]), /usage/);
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-lock-'));
    try {
      const lockDir = land.acquireLock(dir, { pid: process.pid, branch: 'x', at: 'now' });
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8')).pid, process.pid, 'owner.json exists from the start');
      assert.throws(() => land.acquireLock(dir), /another land is running/);
      fs.rmSync(path.join(lockDir, 'owner.json'));
      assert.throws(() => land.acquireLock(dir), /another land is running/, 'a fresh lock without an owner is alive');
      const old = new Date(Date.now() - 120000);
      fs.utimesSync(lockDir, old, old);
      assert.ok(land.acquireLock(dir), 'an ownerless lock older than a minute is stale');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const landRun = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'land.js')], { encoding: 'utf8' });
  assert.strictEqual(landRun.status, 2);

  // review.js --check
  assert.strictEqual(review.parseArgs(['--check']).check, true);
  const rc = review.parseArgs(['feat/x', '--check', '--svelte-ui', '--dry-run']);
  assert.deepStrictEqual([rc.target, rc.check, rc.svelteUi, rc.dryRun], ['feat/x', true, true, true]);
  assert.strictEqual(review.parseArgs([]).check, false);
  assert.throws(() => review.checkBuild(review.parseArgs(['x.vsix', '--check']), { main: ROOT }), /not a \.vsix/);
  assert.throws(() => review.checkBuild(review.parseArgs(['no/such-branch-zzz', '--check']), { main: ROOT }), /no worktree has/);

  // premerge plan and wt-ready LFS detection
  assert.deepStrictEqual(premerge.buildPlan({ root: tmp }).map((x) => x.id), ['build', 'verify', 'tests']);
  assert.ok(premerge.buildPlan({ root: tmp, withVscodeSmoke: true }).some((x) => x.cmd === 'node test/run.js vscode --smoke'));
  write('twin/test/twin/run.js', '');
  assert.ok(premerge.buildPlan({ root: path.join(tmp, 'twin') }).some((x) => x.id === 'twin'));
  assert.strictEqual(premerge.buildPlan({ root: tmp })[2].env.CI, 'true');
  const summary = premerge.renderSummary([{ label: 'a', cmd: 'a', code: 0, ms: 1000, tail: '' }, { label: 'b', cmd: 'b', env: { CI: 'true' }, code: 1, ms: 2000, tail: 'bad' }], []);
  assert.ok(summary.indexOf('FAILED: b') < summary.indexOf('step '), 'failures first');
  assert.match(summary, /rerun: CI=true b/);
  assert.match(summary, /PREMERGE FAILED/);

  // A failing step names its failing tests even when they scrolled out of the tail, and its full output is kept.
  const noisy = path.join(tmp, 'noisy.js');
  fs.writeFileSync(noisy, [
    "console.log(' FAIL  test/vitest/flaky.test.ts > Flaky > loses the race');",
    "console.log('FAIL     2.0 s  test/host/old_test.js: exit 1');",
    "console.log(' FAIL  test/vitest/flaky.test.ts > Flaky > loses the race');",
    "for (let i = 0; i < 60; i++) console.log('noise ' + i);",
    'process.exit(1);',
  ].join('\n'));
  const logFile = path.join(tmp, 'logs', 'premerge.log');
  const printed = [];
  const code = premerge.runPremerge({
    plan: [{ id: 'tests', label: 'tests', cmd: `node ${JSON.stringify(noisy)}` }], root: tmp, logFile, write: (t) => printed.push(t),
  });
  const shown = printed.join('\n');
  assert.strictEqual(code, 1);
  assert.match(shown, /failing tests:\n {4}FAIL {2}test\/vitest\/flaky\.test\.ts > Flaky > loses the race\n {4}FAIL {5}2\.0 s {2}test\/host\/old_test\.js: exit 1\n/);
  assert.strictEqual(shown.match(/loses the race/g).length, 1, 'each failing test is named once');
  assert.ok(!/noise 10\b/.test(shown), 'the tail stays short');
  assert.ok(shown.includes(`full log: ${logFile}`));
  assert.match(fs.readFileSync(logFile, 'utf8'), /==== tests \(exit 1, [\d.]+ s\) ====\n FAIL {2}test\/vitest\/flaky[\s\S]*noise 0\n[\s\S]*noise 59\n/);

  // past 40 failing tests the summary says how many it left out instead of dropping them silently
  const many = Array.from({ length: 43 }, (_, i) => ` FAIL  test/vitest/t${i}.test.ts > case`).join('\n');
  const capped = premerge.renderSummary([{ label: 'tests', cmd: 't', code: 1, ms: 1, out: many, tail: '' }], []);
  assert.match(capped, /t39\.test\.ts > case\n {4}\.\.\. and 3 more \(full log has all\)\n/);
  assert.ok(!capped.includes('t40.test.ts'), 'the list stops at 40');
  assert.ok(!premerge.renderSummary([{ label: 'tests', cmd: 't', code: 1, ms: 1, out: many.split('\n').slice(0, 40).join('\n'), tail: '' }], []).includes('more'), 'exactly 40 needs no note');

  write('lfs/a.mp4', 'version https://git-lfs.github.com/spec/v1\noid sha256:00\nsize 5\n');
  write('lfs/b.mp4', 'real bytes');
  assert.deepStrictEqual(wtReady.unhydratedLfs(path.join(tmp, 'lfs')).map((x) => path.basename(x)), ['a.mp4']);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('factory tools: where/status/last-run, land classifier and tamper guard, review --check, premerge plan');
