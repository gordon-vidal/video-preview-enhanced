'use strict';
// The server-side Policy gate (tools/policy-gate.js over tools/policy-classify.js): changed lines reported without a limit, humanGate passing
// only with the human-approved label, auto/autoVisual passing alone, NUL-delimited diff parsing, a real base...head diff
// with a mechanical commit and a pure rename, failing closed on any unreadable Git evidence, and the self-approval deny
// hook (tools/hooks/block-self-approval.js).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const pc = require('../../tools/policy-classify');
const gate = require('../../tools/policy-gate');
const land = require('../../tools/land');

const ROOT = path.resolve(__dirname, '..', '..');
const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8'));
const f = (p, status = 'M') => ({ path: p, status });
const stat = (entries) => Object.fromEntries(entries.map(([p, added, deleted = 0]) => [p, { added, deleted }]));

// land.js and CI share one classifier
assert.equal(land.classifyDiff, pc.classifyDiff, 'tools/land.js classifies with tools/policy-classify.js');
assert.ok(pc.matchesAny('tools/policy-classify.js', policy.humanGate.paths), 'the shared classifier is itself human-gated');
assert.ok(pc.matchesAny('.github/workflows/policy-gate.yml', policy.humanGate.paths), 'workflows (and the gate itself) are human-gated');

// The workflow: plain pull_request (GitHub blocks pull_request_target on public repositories by default), base checkout
const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'policy-gate.yml'), 'utf8').replace(/\r\n/g, '\n');
const on = /^on:\n((?:[ \t].*\n)+)/m.exec(wf)?.[1] ?? '';
assert.equal(on, '  pull_request:\n    types: [opened, synchronize, reopened, labeled, unlabeled, edited]\n', 'the gate triggers on pull_request only');
const checkout = /uses: actions\/checkout@[^\n]*\n {8}with:\n((?: {10}.*\n)+)/.exec(wf)?.[1] ?? '';
assert.match(checkout, /^ {10}ref: \$\{\{ github\.event\.pull_request\.base\.ref \}\}$/m, 'tools and policy come from the base, never the PR merge ref');
assert.match(checkout, /^ {10}persist-credentials: false$/m);
assert.doesNotMatch(wf, /\bnpm (?:ci|install)\b|refs\/pull\/[^/\s]+\/merge|pull_request\.head\.ref/, 'nothing from the PR is installed or checked out');

// changed lines are reported for the reviewer, never a gate
assert.equal(policy.sizeLimit, undefined, 'the policy sets no size limit');
const big = pc.classifyDiff([f('src/a.js'), f('src/b.js')], stat([['src/a.js', 6000], ['src/b.js', 3000, 101]]), policy);
assert.equal(big.tier, 'auto', 'a large diff alone needs no human');
assert.deepEqual(big.gates, []);
assert.equal(big.size.changed, 9101);
const lock = pc.classifyDiff([f('src/a.js'), f('package-lock.json'), f('ui/package-lock.json')],
  stat([['src/a.js', 10], ['package-lock.json', 5000], ['ui/package-lock.json', 3000]]), policy);
assert.equal(lock.size.changed, 10, 'lockfiles are not counted');
assert.equal(lock.size.excludedPathLines, 8000);
const mech = (reason, lines) => ({ sha: 'a'.repeat(40), subject: 'rename', reason, diffStat: stat([['src/a.js', lines]]) });
const withMech = pc.classifyDiff([f('src/a.js')], stat([['src/a.js', 1500]]), policy, { mechanical: [mech('rename engine files, no logic', 1500)] });
assert.equal(withMech.size.changed, 1500, 'a self-declared Mechanical: trailer never lowers the count');
assert.deepEqual(withMech.size.mechanical.map((m) => [m.reason, m.lines]), [['rename engine files, no logic', 1500]], 'but is listed for the reviewer');
assert.equal(pc.classifyDiff([f('src/a.js')], stat([['src/a.js', 1500]]), { ...policy, sizeLimit: { maxChangedLines: 10 } }).tier, 'auto', 'a leftover sizeLimit key gates nothing');

// NUL-delimited git output: raw non-ASCII paths, renames and copies; anything still quoted fails closed
assert.deepEqual(pc.parseNameStatus('A\0.github/workflows/\u00fc.yml\0R100\0src/old name.js\0src/new\tname.js\0C75\0a.js\0b.js\0M\0c.js\0'), [
  { status: 'A', path: '.github/workflows/\u00fc.yml' },
  { status: 'R', path: 'src/new\tname.js', from: 'src/old name.js' },
  { status: 'C', path: 'b.js' },
  { status: 'M', path: 'c.js' },
]);
assert.deepEqual(pc.parseNumstat('3\t1\tsrc/\u00fc.js\x000\t0\t\0src/old.js\0src/new.js\0-\t-\tlogo.png\0'),
  { 'src/\u00fc.js': { added: 3, deleted: 1 }, 'src/new.js': { added: 0, deleted: 0 }, 'logo.png': { added: 0, deleted: 0 } });
for (const p of ['".github/workflows/\\303\\274.yml"', 'src/a\tb.js', 'src/a\nb.js']) {
  const quoted = pc.classifyDiff([f(p, 'A')], stat([[p, 1]]), policy);
  assert.equal(quoted.tier, 'humanGate', `fail closed on ${JSON.stringify(p)}`);
  assert.ok(quoted.gates.some((g) => g.rule === 'unreadable-path'));
}
const unreadable = (c) => c.gates.filter((g) => g.rule === 'unreadable-path').map((g) => g.detail);
assert.deepEqual(unreadable(pc.classifyDiff([f('"src/\\303\\274.js"')], {}, policy)), ['quoted or control-character path: cannot be matched against the policy (fail closed)'], 'a quoted file path fails closed without a diff stat');
assert.deepEqual(unreadable(pc.classifyDiff([{ ...f('src/b.js', 'R'), from: 'src/a\tb.js' }], {}, policy)), ['quoted or control-character path: cannot be matched against the policy (fail closed)'], 'a control character in the rename source fails closed');
assert.deepEqual(unreadable(pc.classifyDiff([], stat([['"src/\\303\\274.js"', 1]]), policy)), ['quoted or control-character path in the diff stat (fail closed)'], 'a quoted path only in the diff stat fails closed');

// the gate verdict
const human = pc.classifyDiff([f('tools/land.js')], {}, policy);
assert.equal(pc.gateVerdict(human, []).pass, false, 'humanGate without the label fails');
assert.equal(pc.gateVerdict(human, ['bug']).pass, false);
assert.equal(pc.gateVerdict(human, ['human-approved']).pass, true, 'humanGate with the label passes');
assert.equal(pc.gateVerdict(human, ['Human-Approved']).pass, true, 'label names compare case-insensitively');
assert.match(pc.gateVerdict(human, []).reasons.join(), /tools\/land\.js/);
for (const page of ['README.md', 'docs/comparison.md']) {
  assert.equal(pc.classifyDiff([f(page)], {}, policy).tier, 'humanGate', `${page} is Marketplace text: the maintainer approves it`);
}
const pkgText = (before, after) =>
  pc.classifyDiff([{ path: 'package.json', status: 'M', before: JSON.stringify(before), after: JSON.stringify(after) }], {}, policy).tier;
for (const field of ['displayName', 'description', 'keywords']) {
  assert.equal(pkgText({ [field]: 'a' }, { [field]: 'b' }), 'humanGate', `package.json ${field} is Marketplace text`);
}
for (const field of ['name', 'publisher', 'license', 'engines', 'capabilities', 'extensionKind']) {
  assert.equal(pkgText({ [field]: 'a' }, { [field]: 'b' }), 'humanGate', `package.json ${field} is identity or security`);
}
assert.equal(pkgText({ scripts: { a: 'x' } }, { scripts: { a: 'y' } }), 'auto', 'other package.json fields stay auto');

// dependencies: a package name added, removed or moved in any package.json needs a human; a version bump does not
const pkgIn = (p, before, after, pol = policy) => pc.classifyDiff([{ path: p, status: 'M', before: JSON.stringify(before), after: JSON.stringify(after) }], {}, pol);
const deps = { dependencies: { a: '1.0.0' }, devDependencies: { b: '2.0.0' } };
for (const p of ['package.json', 'ui/package.json', 'apps/web/package.json']) {
  assert.equal(pkgIn(p, deps, { dependencies: { a: '1.2.0' }, devDependencies: { b: '3.0.0' } }).tier, 'auto', `${p}: version bumps land alone`);
  const added = pkgIn(p, deps, { ...deps, devDependencies: { b: '2.0.0', c: '1.0.0' } });
  assert.equal(added.tier, 'humanGate', `${p}: a new dependency needs a human`);
  assert.deepEqual(added.gates.map((g) => [g.rule, g.path, g.detail]), [['package-json', p, 'changes devDependencies: c added']]);
}
assert.deepEqual(pkgIn('ui/package.json', deps, { devDependencies: { b: '2.0.0' } }).gates.map((g) => g.detail), ['changes dependencies: a removed']);
assert.deepEqual(pkgIn('package.json', deps, { dependencies: {}, devDependencies: { a: '1.0.0', b: '2.0.0' } }).gates.map((g) => g.detail),
  ['changes dependencies: a removed, devDependencies: a added'], 'moving a package between dependency kinds is a change');
for (const kind of ['peerDependencies', 'optionalDependencies']) {
  assert.equal(pkgIn('ui/package.json', {}, { [kind]: { x: '1' } }).tier, 'humanGate', `${kind} names are dependencies too`);
}
assert.deepEqual(pkgIn('ui/package.json', deps, { ...deps, dependencies: ['a'] }).gates.map((g) => g.detail), ['changes (unparseable dependencies)'], 'a non-object dependency list fails closed');
for (const spec of ['npm:evil@1.0.0', 'github:attacker/a', 'attacker/a', 'file:../x', 'https://evil.example/a.tgz', 'evil.tgz', 'a-1.0.0.tar.gz', '1.2.3-evil.tgz', '.', '..', '.vendor', '..\\x', 'latest', 'next', '', ' ', 123]) {
  const swapped = pkgIn('package.json', deps, { ...deps, dependencies: { a: spec } });
  assert.equal(swapped.tier, 'humanGate', `non-version specifier ${JSON.stringify(spec)} needs a human`);
  assert.deepEqual(swapped.gates.map((g) => g.detail), ['changes dependencies: a specifier changed']);
}
assert.equal(pkgIn('ui/package.json', { devDependencies: { b: 'file:../x' } }, { devDependencies: { b: '2.0.0' } }).tier, 'humanGate', 'switching from a non-version specifier needs a human');
for (const range of ['~2.1.0-beta.1', '>=1.0.0 <2.0.0', '1.0.0 - 2.0.0', '^1.0.0 || ^2.0.0', '1.x', '*', 'v1.2.3', '1.2.3+build.5']) {
  assert.equal(pkgIn('ui/package.json', { devDependencies: { b: '^2.0.0' } }, { devDependencies: { b: range } }).tier, 'auto', `semver range ${range} stays auto`);
}
assert.equal(pc.classifyDiff([{ ...f('ui/pkg.json', 'R'), from: 'ui/package.json' }], {}, policy).tier, 'humanGate', 'renaming a package.json away fails closed');
assert.equal(pc.classifyDiff([{ path: 'ui/package.json', status: 'M', before: '{}', after: 'null' }], {}, policy).tier, 'humanGate', 'a non-object package.json fails closed instead of crashing');
assert.equal(pc.classifyDiff([f('ui/package.json')], {}, policy).tier, 'humanGate', 'no before/after in a nested package.json: conservative');
const rootOnly = { humanGate: { packageJsonFields: ['version'], dependencyNames: true } };
assert.equal(pkgIn('package.json', {}, { dependencies: { x: '1' } }, rootOnly).tier, 'humanGate', 'without packageJsonGlobs the root package.json is still checked');
assert.equal(pkgIn('ui/package.json', {}, { dependencies: { x: '1' } }, rootOnly).tier, 'auto', 'and only the root one');

// the package.json scripts CI runs need a human in every package.json; other script edits do not
const scriptEdit = (p, ...lines) => pc.classifyDiff([{ path: p, status: 'M', before: '{}', after: '{}', patch: lines.join('\n') }], {}, policy);
for (const [p, line] of [['package.json', '+    "build": "echo",'], ['package.json', '-    "package": "vsce package",'], ['package.json', '+    "vscode:prepublish": "echo",'], ['package.json', '+    "test:web": "echo",'],
  ['package.json', '+    "verify:fast": "echo skipped",'], ['ui/package.json', '+    "test": "echo",'], ['apps/web/package.json', '+    "build": "echo",']]) {
  assert.ok(scriptEdit(p, line).gates.some((g) => g.rule === 'ci-scripts'), `${p}: ${line}`);
}
assert.equal(scriptEdit('ui/package.json', '+    "lint:extra": "node x.js",').tier, 'auto', 'a script CI does not run stays auto');

// the four rationale groups of humanGate.paths; product design and per-test files are not among them
for (const p of ['tools/check-links.js', 'tools/link-skills.js', 'test/run.js', 'test/web/run.js', 'test/twin/check-ledger.js', '.githooks/pre-push', 'AGENTS.md', 'CLAUDE.md',
  '.agents/skills/evaluate/SKILL.md', 'docs/FACTORY.md', 'docs/REVIEW.md', 'config/knip.json', 'config/tsconfig.host.json', 'config/dependency-cruiser.cjs', 'biome.json',
  'docs/adr/0005-typescript-oop-and-headless-session.md', 'docs/PRODUCT.md', 'docs/ARCHITECTURE.md',
  'build/libav/Makefile', 'media/libav-vpe/libav.js', '.vscodeignore', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'SECURITY.md', 'docs/licences.md']) {
  assert.ok(pc.classifyDiff([f(p)], {}, policy).gates.some((g) => g.rule === 'path'), `${p} is human-gated`);
}
for (const p of ['docs/DESIGN.md', 'test/host/verify_fast_test.js', 'test/host/check_comments_test.js', 'CHANGELOG.md']) {
  assert.equal(pc.classifyDiff([f(p)], {}, policy).tier, 'auto', `${p} lands alone`);
}

// a growing text allowlist (one entry per line, # comments) needs a human; shrinking it is the ratchet working
const txtPolicy = { ...policy, humanGate: { ...policy.humanGate, allowlistFiles: [...policy.humanGate.allowlistFiles, 'tools/x.txt'] } };
const txt = (before, after) => pc.classifyDiff([{ path: 'tools/x.txt', status: 'M', before, after }], {}, txtPolicy);
const hostList = '# header\nsrc/a.js\nsrc/b.js\n';
assert.equal(txt(hostList, '# header\nsrc/a.js\n').tier, 'auto', 'removing a line is the ratchet working');
assert.equal(txt(hostList, '# new header\n\nsrc/b.js\r\nsrc/a.js\n').tier, 'auto', 'comments, blank lines, order and line endings do not count');
const grownTxt = txt(hostList, `${hostList}  src/c.js  \n`);
assert.deepEqual(grownTxt.gates.map((g) => [g.rule, g.detail]), [['frozen-allowlist', 'frozen-file allowlist loosened (port the file to TypeScript instead): src/c.js added']]);
assert.equal(pc.classifyDiff([f('tools/x.txt')], {}, txtPolicy).tier, 'humanGate', 'no before/after: fail closed');
assert.equal(pc.classifyDiff([f('tools/x.txt', 'D')], {}, txtPolicy).tier, 'humanGate', 'deleting the allowlist is gated');
assert.deepEqual(pc.allowlistGrowth('a\n', 'a\nb\n', 'tools/x.txt'), ['b added']);
assert.deepEqual(pc.allowlistGrowth('{"js":[]}', '{"js":["x"]}', 'tools/x.json'), ['js: x added']);
const auto = pc.classifyDiff([f('src/a.js')], stat([['src/a.js', 20]]), policy);
assert.equal(auto.tier, 'auto');
assert.deepEqual(pc.gateVerdict(auto, []), { pass: true, needsHuman: false, approved: false, reasons: [] });
const visual = pc.classifyDiff([f('ui/src/Bar.svelte')], {}, policy);
assert.equal(visual.tier, 'autoVisual');
assert.equal(pc.gateVerdict(visual, []).pass, true, 'autoVisual passes without the label');
const holdout = pc.classifyDiff([f('test/twin/specs/a.spec.js', 'D')], {}, policy);
assert.equal(pc.gateVerdict(holdout, []).pass, false, 'a holdout/tamper finding needs the label');
assert.ok(pc.gateVerdict(holdout, []).reasons.some((r) => /^tamper/.test(r)));
assert.equal(pc.gateVerdict({ ...auto, tier: 'mystery' }, []).pass, false, 'an unknown tier fails closed');

// diff shape: tests may not gain skip/only and a test port never rides along with production edits; lost assertions are
// review flags for evaluate, not a human gate
const patched = (p, status, ...lines) => ({ path: p, status, patch: lines.join('\n') });
const shape = (...files) => pc.classifyDiff(files, {}, policy);
const weakened = (c) => c.gates.filter((g) => g.rule === 'test-weakening');
const lost = (c) => c.flags.filter((g) => g.rule === 'assertion-loss');
const flaggedOnly = (c, why) => { assert.equal(c.tier, 'auto', why); assert.ok(lost(c).length > 0, `${why}: flagged for evaluate`); };
for (const line of ["+  it.skip('seeks', () => {", "+  test.only('seeks', () => {", "+describe.skip('bar', () => {", "+  xit('seeks', () => {", "+  xdescribe('bar', () => {", "+  R.skip('hdr', 'no media');"]) {
  const c = shape(patched('test/engine/seek_test.js', 'M', line));
  assert.equal(c.tier, 'humanGate', `adding ${line}`);
  assert.match(weakened(c)[0].detail, /^test assertion removed or skipped: 1 skip\/only added/);
}
assert.equal(shape(patched('ui/test/controls.test.ts', 'M', "+  it.only('x', () => {")).tier, 'humanGate', 'ui/test is a test path');
assert.equal(shape(patched('test/engine/seek_test.js', 'M', "-  it.skip('seeks', () => {", "+  it('seeks', () => {")).tier, 'auto', 'removing a skip is fine');
const moved2 = shape(
  patched('test/engine/a_test.js', 'M', '-assert.equal(frame, 12);', '-assert.ok(done);'),
  patched('test/engine/b_test.js', 'M', '+assert.ok(true);', '+assert.ok(true);', '+assert.ok(true);'),
);
flaggedOnly(moved2, 'assertions lost in file A are not paid for by dummies in file B');
assert.deepEqual(lost(moved2).map((g) => [g.path, g.detail]), [['test/engine/a_test.js', '2 net assertion(s) removed in this file']]);
assert.deepEqual(moved2.gates, [], 'a lost assertion alone gates nothing');
assert.equal(pc.gateVerdict(moved2, []).pass, true, 'and the Policy gate passes it');
flaggedOnly(shape(patched('test/vitest/seek.test.ts', 'M', '-  expect.soft(frame).toBe(12);')), 'expect.soft counts as an assertion');
assert.deepEqual(shape(patched('test/engine/a_test.js', 'M', '-assert.equal(frame, 12);', '+assert.equal(frame, 13);', '+assert.ok(done);')).flags, [], 'replacing and adding assertions in the same file');
assert.deepEqual(shape(patched('src/ts/foo.ts', 'M', '-assert(x);')).flags, [], 'production asserts are not test assertions');

const legacyGone = patched('test/host/foo_test.js', 'D', '-assert.equal(foo(1), 2);', '-assert.deepEqual(foo([]), []);');
const vitestAdded = patched('test/vitest/foo.test.ts', 'A', "+it('foo', () => {", '+  expect(foo(1)).toBe(2);', '+  expect(foo([])).toEqual([]);', '+});');
const pure = shape(legacyGone, vitestAdded);
assert.equal(pure.tier, 'auto', 'a pure test port lands alone');
assert.deepEqual(pure.flags, [], 'with nothing to flag');
const thin = shape(legacyGone, patched('test/vitest/foo.test.ts', 'A', '+  expect(foo(1)).toBe(2);'));
flaggedOnly(thin, 'a port that drops assertions');
assert.deepEqual(lost(thin).map((g) => [g.path, g.detail]), [['(deleted legacy tests)', '1 assertion(s) of deleted legacy tests not re-added in the port target']]);
flaggedOnly(shape(legacyGone, patched('test/engine/b_test.js', 'M', '+assert.ok(1);', '+assert.ok(1);')), 'only the port target re-adds a deleted legacy test');
flaggedOnly(shape(patched('test/engine/old_test.js', 'D', '-assert.ok(x);')), 'deleting another test file loses its assertions');
const bundled = shape(legacyGone, vitestAdded, patched('src/ts/foo.ts', 'M', '-  return 1;', '+  return 2;'));
assert.equal(bundled.tier, 'humanGate', 'a test port bundled with a production edit needs a human');
assert.deepEqual(bundled.gates.map((g) => [g.rule, g.detail]), [['one-kind-of-change', 'test port bundled with production edits; split into separate PRs (src/ts/foo.ts)']]);
assert.match(land.refusals(bundled, {}, policy).join(), /--allow-human-gate/);
for (const prod of ['media/engine.js', 'ui/src/Bar.svelte', 'apps/web/main.ts']) {
  assert.ok(shape(legacyGone, vitestAdded, f(prod)).gates.some((g) => g.rule === 'one-kind-of-change'), `${prod} is production`);
}
const renamedPort = shape({ ...patched('test/vitest/foo.test.ts', 'R', '-assert.equal(a, 1);', '+expect(a).toBe(1);'), from: 'test/host/foo_test.js' }, f('src/ts/foo.ts'));
assert.ok(renamedPort.gates.some((g) => g.rule === 'one-kind-of-change'), 'a port git reports as a rename is still a port');
assert.equal(shape(f('test/host/foo_test.js', 'D'), f('src/ts/foo.ts')).tier, 'auto', 'deleting a test without a port is not a port');
assert.equal(shape(vitestAdded, f('src/ts/foo.ts')).tier, 'auto', 'a new test with its feature is one kind of change');
for (const to of ['src/ts/foo_test.js', 'test/host/foo_test.md', 'docs/foo_test.js']) {
  const out = shape({ ...f(to, 'R'), from: 'test/host/foo_test.js' });
  flaggedOnly(out, `renaming a test to ${to} loses its assertions`);
  assert.deepEqual(lost(out).map((g) => [g.path, g.detail]), [['test/host/foo_test.js', `test file renamed out of the test paths (to ${to})`]]);
}
assert.deepEqual(shape({ ...f('test/engine/seek2_test.js', 'R'), from: 'test/engine/seek_test.js' }).flags, [], 'a rename within the test paths is fine');
assert.equal(shape({ ...f('docs/a.md', 'R'), from: 'test/media/a.md' }).tier, 'auto', 'non-test files may move out of test/');
const intoExisting = shape(legacyGone, patched('test/vitest/bar.test.ts', 'M', '+  expect(foo(1)).toBe(2);', '+  expect(foo([])).toEqual([]);'), f('src/ts/foo.ts'));
assert.deepEqual(intoExisting.gates.map((g) => g.rule), ['one-kind-of-change'], 'a port pasted into an existing vitest file is still a port');
assert.equal(shape(patched('test/vitest/bar.test.ts', 'M', '+  expect(x).toBe(1);'), f('src/ts/foo.ts')).tier, 'auto', 'growing a vitest file with its feature is one kind of change');
for (const comment of ['+  // assert.equal(frame, 12);', '+  /* assert.equal(frame, 12); */', '+   * assert.equal(frame, 12);']) {
  flaggedOnly(shape(patched('test/engine/a_test.js', 'M', '-  assert.equal(frame, 12);', comment)), `${comment} keeps no assertion`);
}
assert.deepEqual(shape(patched('test/engine/a_test.js', 'M', '-  // assert.equal(frame, 12);')).flags, [], 'deleting a commented-out assertion loses nothing');
for (const line of ['-  P.expectFrame(12);', '-  clip.expectFrame(3, { tolerance: 0 });', '-  J.assertClose(a, b);']) {
  flaggedOnly(shape(patched('test/engine/seek_test.js', 'M', line)), `${line} is an assertion`);
}

// CLI arguments and summary
assert.deepEqual(gate.parseArgs(['--base', 'b', '--head', 'h'], { PR_LABELS: '["human-approved"]' }).labels, ['human-approved']);
assert.throws(() => gate.parseArgs(['--base', 'b'], {}), /usage/);
assert.throws(() => gate.parseArgs(['--base', 'b', '--head', 'h', '--labels-json', '{}'], {}), /JSON array/);
const sum = gate.renderSummary(human, pc.gateVerdict(human, []), { base: 'b'.repeat(40), head: 'c'.repeat(40), files: 1 });
assert.match(sum, /\| Tier \| `humanGate` \|/);
assert.match(sum, /needs the `human-approved` label/);
assert.match(sum, /`labeled` event re-runs this check/, 'the summary tells the maintainer how to approve');
assert.doesNotMatch(sum, /Review flags/, 'no flags, no section');
assert.match(gate.renderSummary(big, pc.gateVerdict(big, []), { base: 'b', head: 'c', files: 2 }), /\| Changed lines \| 9101 counted; 0 in lockfiles \|/);
const flagSum = gate.renderSummary(moved2, pc.gateVerdict(moved2, []), { base: 'b', head: 'c', files: 2 });
assert.match(flagSum, /### Review flags \(for evaluate\)\n\n- `test\/engine\/a_test\.js`: 2 net assertion\(s\) removed in this file\n/);
assert.match(flagSum, /pass: no human approval needed/);

// end to end on a real repository: base...head, merge-base before/after, mechanical trailer
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-policy-gate-'));
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (p, text) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); };
const lines = (n, tag) => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join('\n') + '\n';
const run = (head, labels, summary) => spawnSync(process.execPath,
  [path.join(ROOT, 'tools', 'policy-gate.js'), '--root', dir, '--base', 'main', '--head', head, '--labels-json', JSON.stringify(labels), ...(summary ? ['--summary', summary] : [])],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
try {
  git('init', '-q', '-b', 'main');
  write('policy/autonomy.json', JSON.stringify(policy));
  write('config/eslint-suppressions.json', JSON.stringify({ 'src/a.js': { complexity: { count: 3 } } }));
  write('src/a.js', 'a\n');
  write('src/table.js', lines(1200, 't'));
  git('add', '-A');
  git('commit', '-q', '-m', 'base');

  git('checkout', '-q', '-b', 'feat/small');
  write('src/a.js', lines(20, 'x'));
  git('commit', '-q', '-am', 'small change');
  const small = run('feat/small', []);
  assert.equal(small.status, 0, `an auto PR passes without the label: ${small.stdout}${small.stderr}`);
  assert.match(small.stdout, /Tier \| `auto`/);

  git('checkout', '-q', '-b', 'feat/big', 'main');
  write('src/big.js', lines(1200, 'y'));
  git('add', '-A');
  git('commit', '-q', '-m', 'big change');
  const summary = path.join(dir, 'summary.md');
  const bigRun = run('feat/big', [], summary);
  assert.equal(bigRun.status, 0, `a large PR passes without the label: ${bigRun.stdout}`);
  assert.match(fs.readFileSync(summary, 'utf8'), /\| Changed lines \| 1200 counted/, 'the step summary still reports its size');

  git('checkout', '-q', '-b', 'feat/mech', 'main');
  write('src/gen.js', lines(1200, 'z'));
  git('add', '-A');
  git('commit', '-q', '-m', 'vendor generated table', '-m', 'Mechanical: generated lookup table, no hand-written logic');
  write('src/a.js', lines(5, 'w'));
  git('commit', '-q', '-am', 'use the table');
  const mechRun = run('feat/mech', []);
  assert.equal(mechRun.status, 0, mechRun.stdout);
  assert.match(mechRun.stdout, /\| Changed lines \| 12\d\d counted/, 'a Mechanical: trailer does not shrink the count');
  assert.match(mechRun.stdout, /Commits declared mechanical \(still counted; check the claim\)[\s\S]*generated lookup table/);

  git('checkout', '-q', '-b', 'feat/rename', 'main');
  git('mv', 'src/table.js', 'src/lookup-table.js');
  git('commit', '-q', '-m', 'move the table');
  const renameRun = run('feat/rename', []);
  assert.equal(renameRun.status, 0, `a pure rename (R100, 0/0) is not counted: ${renameRun.stdout}`);
  assert.match(renameRun.stdout, /\| Changed lines \| 0 counted/);

  git('checkout', '-q', 'main');
  write('test/engine/seek_test.js', "test('seeks', () => {\n  assert.equal(seek(12), 12);\n  assert.ok(done);\n});\n");
  git('add', '-A');
  git('commit', '-q', '-m', 'seek test');
  git('checkout', '-q', '-b', 'feat/weaken');
  write('test/engine/seek_test.js', "test('seeks', () => {\n  assert.ok(true);\n});\n");
  git('commit', '-q', '-am', 'replace the seek check with a tautology');
  const weakenRun = run('feat/weaken', []);
  assert.equal(weakenRun.status, 0, `a lost assertion is flagged, not gated: ${weakenRun.stdout}`);
  assert.match(weakenRun.stdout, /Review flags \(for evaluate\)[\s\S]*test\/engine\/seek_test\.js`: 1 net assertion\(s\) removed/, 'gatherDiff hands test patches to the classifier');

  git('checkout', '-q', 'main');
  write('ui/package.json', '{\n  "devDependencies": {\n    "vite": "7.0.0"\n  }\n}\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'ui package');
  git('checkout', '-q', '-b', 'feat/uibump');
  write('ui/package.json', '{\n  "devDependencies": {\n    "vite": "7.1.0"\n  }\n}\n');
  git('commit', '-q', '-am', 'bump vite');
  assert.equal(run('feat/uibump', []).status, 0, 'a nested dependency bump lands alone');
  git('checkout', '-q', '-b', 'feat/uidep', 'main');
  write('ui/package.json', '{\n  "devDependencies": {\n    "vite": "7.0.0",\n    "left-pad": "1.0.0"\n  }\n}\n');
  git('commit', '-q', '-am', 'add a dependency');
  const depRun = run('feat/uidep', []);
  assert.equal(depRun.status, 1, 'gatherDiff reads a nested package.json, so a new dependency needs the label');
  assert.match(depRun.stdout, /ui\/package\.json`: changes devDependencies: left-pad added/);

  git('checkout', '-q', '-b', 'feat/unicode', 'main');
  write('.github/workflows/\u00fc.yml', 'on: push\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'add a workflow with a non-ASCII name');
  const uni = pc.gatherDiff(dir, 'main', 'feat/unicode', policy);
  assert.deepEqual(uni.files.map((x) => x.path), ['.github/workflows/\u00fc.yml'], 'git -z hands over the raw path, not a quoted one');
  const uniCls = pc.classifyDiff(uni.files, uni.diffStat, policy, { mechanical: uni.mechanical });
  assert.equal(uniCls.tier, 'humanGate', 'a non-ASCII workflow file is still a human-gated path');
  assert.ok(uniCls.gates.some((g) => g.rule === 'path' && g.path === '.github/workflows/\u00fc.yml'));

  // main lowers a suppression after the branch forked; the branch did not touch it, so it is not "raised"
  git('checkout', '-q', '-b', 'feat/ceiling', 'main');
  write('config/eslint-suppressions.json', JSON.stringify({ 'src/a.js': { complexity: { count: 3 } }, 'src/b.js': { complexity: { count: 1 } } }));
  git('commit', '-q', '-am', 'add a suppression');
  git('checkout', '-q', 'main');
  write('config/eslint-suppressions.json', JSON.stringify({ 'src/a.js': { complexity: { count: 2 } } }));
  git('commit', '-q', '-am', 'lower a suppression on main');
  const ceilingRun = run('feat/ceiling', []);
  assert.equal(ceilingRun.status, 1, 'a new suppression still needs a human');
  assert.match(ceilingRun.stdout, /src\/b\.js \[complexity\]: new suppression 1/);
  assert.doesNotMatch(ceilingRun.stdout, /src\/a\.js \[complexity\]: count raised/, 'before comes from the merge base, not the moved base');

  const gone = run('no-such-ref', []);
  assert.equal(gone.status, 1, 'an unreadable head fails closed');
  assert.match(gone.stdout, /fail closed/);

  // a Git read that fails is missing evidence, never an empty diff: every required read fails closed
  const failing = (pattern) => (cwd, ...args) => (pattern.test(args.join(' ')) ? { ok: false, out: '', err: 'injected failure' } : pc.git(cwd, ...args));
  const mbCeiling = git('merge-base', 'main', 'feat/ceiling');
  for (const [branch, pattern] of [
    ['feat/weaken', /^diff --name-status/],
    ['feat/weaken', /^diff --numstat/],
    ['feat/weaken', /^diff -M -U0/],
    ['feat/ceiling', new RegExp(`^show ${mbCeiling}:config/eslint-suppressions\\.json$`)],
    ['feat/ceiling', /^show feat\/ceiling:config\/eslint-suppressions\.json$/],
    ['feat/mech', /^log /],
    ['feat/mech', /^show --numstat/],
  ]) {
    assert.throws(() => pc.gatherDiff(dir, 'main', branch, policy, failing(pattern)), /injected failure/, `${branch}: a failed \`git ${pattern.source}\` fails closed`);
  }

  assert.deepEqual(pc.gatherDiff(dir, 'main', 'main', policy).files, [], 'an empty diff is still read as empty');
  git('checkout', '-q', '-b', 'feat/allowlist', 'main');
  write('tools/legacy-js-allowlist.json', JSON.stringify({ host: ['src/a.js'] }));
  git('rm', '-q', 'config/eslint-suppressions.json');
  git('add', '-A');
  git('commit', '-q', '-m', 'add an allowlist, drop the suppressions');
  const addDel = pc.gatherDiff(dir, 'main', 'feat/allowlist', policy);
  const byPath = Object.fromEntries(addDel.files.map((x) => [x.path, x]));
  assert.equal(byPath['tools/legacy-js-allowlist.json'].before, undefined, 'an added file has no before');
  assert.match(byPath['tools/legacy-js-allowlist.json'].after, /src\/a\.js/);
  assert.equal(byPath['config/eslint-suppressions.json'].after, undefined, 'a deleted file has no after');
  assert.match(byPath['config/eslint-suppressions.json'].before, /src\/a\.js/);
  const addDelCls = pc.classifyDiff(addDel.files, addDel.diffStat, policy, { mechanical: addDel.mechanical });
  assert.deepEqual(addDelCls.gates.map((g) => g.rule).sort(), ['frozen-allowlist', 'suppression-ceiling']);

  // a missing blob in a real repository: the gate must not read the unreadable test patch as "no assertions removed"
  git('checkout', '-q', '-b', 'feat/corrupt', 'main');
  write('test/engine/seek_test.js', "test('seeks', () => {\n  // checks removed\n});\n");
  git('commit', '-q', '-am', 'drop the seek checks');
  const blob = git('rev-parse', 'feat/corrupt:test/engine/seek_test.js');
  const objectFile = path.join(dir, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
  fs.chmodSync(objectFile, 0o644);
  fs.rmSync(objectFile);
  const corrupt = run('feat/corrupt', []);
  assert.equal(corrupt.status, 1, `an unreadable blob fails closed: ${corrupt.stdout}`);
  assert.match(corrupt.stdout, /fail closed/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// the self-approval deny hook
const HOOK = path.join(ROOT, 'tools', 'hooks', 'block-self-approval.js');
const hook = (command, toolName) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ ...(toolName ? { tool_name: toolName } : {}), tool_input: { command } }), encoding: 'utf8' });
for (const command of [
  'gh pr edit 12 --add-label human-approved',
  'gh pr edit 12 --add-label "bug,human-approved"',
  'gh issue edit 12 --add-label=human-approved',
  'gh pr review 12 --approve',
  'gh.exe pr review 12 -a -b lgtm',
  'gh pr merge 12 --admin --rebase',
  'bash -c "echo ok; gh pr merge 12 --admin"',
  'gh api -X PUT repos/o/r/rulesets/1 --input config/github-main-ruleset.json',
  'gh api repos/o/r/statuses/0123abc -f state=success -f context="Policy gate"',
  'gh api --method=POST repos/o/r/pulls/12/reviews -f event=APPROVE',
  'gh api repos/o/r/check-runs -f name="Policy gate" -f head_sha=abc -f conclusion=success',
  'gh api repos/o/r/issues/12/labels -f "labels[]=human-approved"',
  'gh api graphql -f query="mutation { addPullRequestReview(input: {pullRequestId: \\"x\\", event: APPROVE}) { clientMutationId } }"',
  'curl -X POST -H "Authorization: token x" https://api.github.com/repos/o/r/statuses/abc -d "{}"',
  'gh pr create --title t --body b --label human-approved',
  'gh pr create -t t -b b -l "bug,human-approved"',
  'gh pr create --title t --body b --label=Human-Approved',
  'gh issue create --title t --body b -lhuman-approved',
  'gh api -X PATCH repos/o/r/issues/12 -f "labels[]=human-approved"',
  'gh api repos/o/r/issues/12 --input labels.json',
  'gh api --method PUT repos/o/r/issues/12/labels --input l.json',
  'gh api -X PATCH repos/o/r/pulls/12 -F body=@b.md',
  'gh api -X POST repos/o/r/issues/12/labels',
  'curl -X PATCH https://api.github.com/repos/o/r/issues/12 -d "{\\"labels\\":[\\"x\\"]}"',
]) {
  const r = hook(command);
  assert.equal(r.status, 2, `blocked: ${command}`);
  assert.match(r.stderr, /only the maintainer approves/);
}
assert.equal(hook('powershell -Command "gh pr merge 12 --admin"', 'PowerShell').status, 2);
for (const command of [
  'gh pr view 12',
  'gh pr list --label human-approved',
  'gh pr checks 12',
  'gh pr create --base main --head fix/x --title t --body-file b.md',
  'gh pr create --title t --body b',
  'gh issue create --title t --body b --label bug',
  'gh api repos/o/r/issues/12',
  'gh api repos/o/r/issues/12/labels --jq "[.[].name] | index(\\"human-approved\\")"',
  'gh api repos/o/r/pulls/12/files --jq ".[].filename"',
  'gh pr merge 12 --auto --rebase',
  'gh pr edit 12 --remove-label human-approved',
  'gh pr edit 12 --add-label bug',
  'gh pr review 12 --comment -b "looks fine"',
  'gh api repos/o/r/rulesets',
  'gh api repos/o/r/commits/main/check-runs --jq ".check_runs[].name"',
  'gh api graphql -f query="query { viewer { login } }"',
  'git commit -m "docs: never run gh pr merge --admin or gh pr review --approve"',
  'node tools/land.js fix/x --open-pr',
]) {
  const r = hook(command);
  assert.equal(r.status, 0, `allowed: ${command}: ${r.stderr}`);
}
const ag = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ toolCall: { args: { CommandLine: 'gh pr review 1 --approve' } } }), encoding: 'utf8' });
assert.equal(JSON.parse(ag.stdout).decision, 'deny', 'Antigravity payloads get a deny decision');

finish('policy gate: no size limit, dependency names, text allowlists, review flags, label verdict, NUL-delimited paths, base...head CLI with mechanical commits and renames, fail closed on unreadable git, self-approval hook');
