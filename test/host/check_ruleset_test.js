'use strict';
// tools/check-ruleset.js against fixtures/ruleset/live.json, a real GET answer for the main ruleset (admin view).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { compareRulesets, fetchLive, parseArgs, CannotCheck } = require('../../tools/check-ruleset');

const ROOT = path.resolve(__dirname, '..', '..');
const TRACKED_FILE = path.join(ROOT, 'config', 'github-main-ruleset.json');
const LIVE_FILE = path.join(__dirname, 'fixtures', 'ruleset', 'live.json');
const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const tracked = load(TRACKED_FILE);
const rule = (rs, type) => rs.rules.find((r) => r.type === type);
const checks = (rs) => rule(rs, 'required_status_checks').parameters.required_status_checks;
const drift = (mutate) => {
  const live = load(LIVE_FILE);
  mutate(live);
  return compareRulesets(live, tracked);
};
const cannotCheck = (pattern) => (err) => err instanceof CannotCheck && pattern.test(err.message);
let cases = 0;

// ---- same meaning passes ------------------------------------------------------------------------------------------
assert.deepEqual(compareRulesets(load(LIVE_FILE), tracked), [], 'the live answer, with every field GitHub adds, matches the file');
const actors = [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }, { actor_id: null, actor_type: 'OrganizationAdmin', bypass_mode: 'always' }];
const reviewers = [{ file_patterns: ['*.json'], minimum_approvals: 1, reviewer: { id: 1, type: 'Team' } }, { file_patterns: ['*.js'], minimum_approvals: 1, reviewer: { id: 2, type: 'Team' } }];
const withLists = (rs) => ({ ...rs, bypass_actors: [...actors], conditions: { ref_name: { include: ['refs/heads/main', 'refs/heads/release'], exclude: [] } } });
const shuffled = withLists(load(LIVE_FILE));
shuffled.rules.reverse();
checks(shuffled).reverse();
rule(shuffled, 'pull_request').parameters.allowed_merge_methods.reverse();
shuffled.bypass_actors.reverse();
shuffled.conditions.ref_name.include.reverse();
shuffled.some_new_metadata = { from: 'GitHub' };
const trackedLists = withLists(tracked);
trackedLists.rules = trackedLists.rules.map((r) => (r.type === 'pull_request' ? { ...r, parameters: { ...r.parameters, required_reviewers: [...reviewers] } } : r));
rule(shuffled, 'pull_request').parameters.required_reviewers = [...reviewers].reverse();
assert.deepEqual(compareRulesets(shuffled, trackedLists), [], 'order and fields a ruleset write cannot set never count');
assert.deepEqual(drift((l) => { delete rule(l, 'pull_request').parameters.required_reviewers; }), [],
  'a parameter GitHub leaves out compares as its default');
cases++;

// ---- drift fails, naming the difference ---------------------------------------------------------------------------
assert.deepEqual(drift((l) => { rule(l, 'required_status_checks').parameters.required_status_checks = checks(l).filter((c) => c.context !== 'Policy gate'); }),
  ['rules.required_status_checks.parameters.required_status_checks.Policy gate: missing on GitHub (the file has {"context":"Policy gate","integration_id":15368})']);
assert.deepEqual(drift((l) => { checks(l).push({ context: 'Extra', integration_id: 15368 }); }),
  ['rules.required_status_checks.parameters.required_status_checks.Extra: only on GitHub ({"context":"Extra","integration_id":15368}), not in the file']);
assert.deepEqual(drift((l) => { checks(l)[0].integration_id = 1; }),
  ['rules.required_status_checks.parameters.required_status_checks.Static checks.integration_id: GitHub has 1, the file has 15368']);
assert.deepEqual(drift((l) => { delete checks(l)[0].integration_id; }),
  ['rules.required_status_checks.parameters.required_status_checks.Static checks.integration_id: missing on GitHub (the file has 15368)']);
assert.deepEqual(drift((l) => { l.bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }); }),
  ['bypass_actors.RepositoryRole:5: only on GitHub ({"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"always"}), not in the file']);
assert.deepEqual(drift((l) => { l.enforcement = 'evaluate'; }), ['enforcement: GitHub has "evaluate", the file has "active"']);
assert.deepEqual(drift((l) => { rule(l, 'required_status_checks').parameters.strict_required_status_checks_policy = true; }),
  ['rules.required_status_checks.parameters.strict_required_status_checks_policy: GitHub has true, the file has false']);
assert.deepEqual(drift((l) => { l.rules = l.rules.filter((r) => r.type !== 'non_fast_forward'); }),
  ['rules.non_fast_forward: missing on GitHub (the file has {})']);
assert.deepEqual(drift((l) => { l.rules.push({ type: 'required_signatures' }); }), ['rules.required_signatures: only on GitHub ({}), not in the file']);
assert.deepEqual(drift((l) => { l.rules.push({ type: 'constructor' }); }), ['rules.constructor: only on GitHub ({}), not in the file'], 'names never resolve through the prototype');
assert.deepEqual(drift((l) => { rule(l, 'pull_request').parameters.require_extra_approval_for_unattributed_changes = false; }),
  ['rules.pull_request.parameters.require_extra_approval_for_unattributed_changes: GitHub has false, the file has true'], 'a changed default is drift');
assert.deepEqual(drift((l) => { l.conditions.ref_name.include.push('refs/heads/release'); }),
  ['conditions.ref_name.include: GitHub has ["refs/heads/main","refs/heads/release"], the file has ["refs/heads/main"]']);
cases++;

// ---- what cannot be read fails closed -----------------------------------------------------------------------------
assert.throws(() => drift((l) => { delete l.bypass_actors; }), cannotCheck(/did not return bypass_actors/), 'a withheld bypass list is not an empty one');
assert.throws(() => compareRulesets(null, tracked), cannotCheck(/did not return a ruleset object/));
assert.throws(() => drift((l) => { l.rules.push({ type: 'deletion' }); }), cannotCheck(/rule deletion appears twice/));
assert.throws(() => compareRulesets(load(LIVE_FILE), { ...tracked, id: 1 }), cannotCheck(/the file sets id/), 'the file cannot carry a field the checker ignores');
const api = (answers) => (route) => {
  if (!(route in answers)) throw new CannotCheck(`gh api ${route} exited 1: HTTP 404`);
  return answers[route];
};
const LIST = 'repos/o/r/rulesets?includes_parents=false&per_page=100';
assert.equal(fetchLive('o/r', 'Protect main', api({ [LIST]: [{ id: 7, name: 'Protect main' }], 'repos/o/r/rulesets/7': 'live' })), 'live');
assert.throws(() => fetchLive('o/r', 'Protect main', api({ [LIST]: [] })), cannotCheck(/expected one ruleset named "Protect main", GitHub has 0/));
assert.throws(() => fetchLive('o/r', 'Protect main', api({ [LIST]: [{ id: 7, name: 'Protect main' }, { id: 8, name: 'Protect main' }] })), cannotCheck(/GitHub has 2/));
assert.throws(() => fetchLive('o/r', 'Protect main', api({})), cannotCheck(/HTTP 404/));
assert.throws(() => fetchLive('o/r', 'Protect main', api({ [LIST]: { message: 'Not Found' } })), cannotCheck(/did not answer a list/));
cases++;

// ---- command line: exit 0 same, 1 drift, 2 cannot check -----------------------------------------------------------
assert.deepEqual(parseArgs([], { GITHUB_REPOSITORY: 'owner/repo' }), { repo: 'owner/repo', file: TRACKED_FILE, liveJson: '' });
assert.throws(() => parseArgs(['--repo', 'not a repo'], {}), /--repo must be owner\/name/);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-ruleset-'));
const save = (name, value) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};
const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'check-ruleset.js'), ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '' } });
try {
  let r = cli('--live-json', LIVE_FILE);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ruleset "Protect main" on GitHub matches config\/github-main-ruleset\.json/);
  r = cli('--live-json', save('downgraded.json', { ...load(LIVE_FILE), enforcement: 'disabled' }));
  assert.equal(r.status, 1, 'drift exits 1');
  assert.match(r.stderr, /^::error::ruleset "Protect main" on GitHub differs from config\/github-main-ruleset\.json \(1\):\n {2}enforcement: GitHub has "disabled"/m);
  const { bypass_actors: _withheld, ...anonymous } = load(LIVE_FILE);
  r = cli('--live-json', save('anonymous.json', anonymous));
  assert.equal(r.status, 2, 'a partial read exits 2, never 0');
  assert.match(r.stderr, /::error::cannot check the ruleset: GitHub did not return bypass_actors/);
  r = cli('--live-json', path.join(tmp, 'missing.json'));
  assert.equal(r.status, 2, 'an unreadable answer exits 2');
  assert.match(r.stderr, /::error::cannot check the ruleset: cannot read /);
  r = cli('--file', save('nameless.json', {}), '--live-json', LIVE_FILE);
  assert.equal(r.status, 2, 'a tracked file without a name exits 2');
  assert.match(r.stderr, /has no ruleset name/);
  assert.equal(cli('--bogus').status, 2, 'usage errors exit 2');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
cases++;

// ---- the workflow reads only ----------------------------------------------------------------------------------------
const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ruleset-drift.yml'), 'utf8').replace(/\r\n/g, '\n');
assert.match(wf, /^ {2}schedule:\n {4}- cron: '[^']+'$/m, 'runs daily');
assert.match(wf, /^ {2}workflow_dispatch:$/m, 'runs on demand');
assert.match(wf, /^permissions: \{\}$/m, 'GITHUB_TOKEN gets nothing at workflow level');
assert.equal(wf.match(/permissions:/g).length, 2, 'one workflow-level and one job-level permissions block');
assert.match(wf, /^ {4}permissions:\n {6}contents: read\n {4}steps:$/m, 'the job token reads contents only');
assert.match(wf, /^ {10}node tools\/check-ruleset\.js --repo "\$GITHUB_REPOSITORY"$/m, 'the job runs the checker on this repository');
assert.doesNotMatch(wf, /--method|-X\s|\bPUT\b|\bPATCH\b|\bPOST\b|\bDELETE\b/, 'no write call to GitHub');
for (const m of wf.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `${m[1]} is pinned to a commit`);
cases++;

finish(`check_ruleset_test: ${cases} groups passed`);
