'use strict';
// The ruleset drift sensor (tools/check-ruleset.js, .github/workflows/ruleset-drift.yml): the live main ruleset must
// mean the same as config/github-main-ruleset.json. Fixtures in test/host/fixtures/ruleset are `gh api` answers:
// live-current.json (the ruleset as applied, admin view), history-61964499.json (a past version without the Policy
// gate check and without the GitHub Actions app pin) and live-no-bypass.json (what a token without write access sees).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { compareRulesets, parseArgs, CannotRead } = require('../../tools/check-ruleset');

const ROOT = path.resolve(__dirname, '..', '..');
const FIX = path.join(__dirname, 'fixtures', 'ruleset');
const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const fixture = (name) => load(path.join(FIX, `${name}.json`));
const TRACKED_FILE = path.join(ROOT, 'config', 'github-main-ruleset.json');
const tracked = load(TRACKED_FILE);
const clone = (v) => JSON.parse(JSON.stringify(v));
const rule = (rs, type) => rs.rules.find((r) => r.type === type);
let cases = 0;

// ---- same meaning passes --------------------------------------------------------------------------------------------
assert.deepEqual(compareRulesets(fixture('live-current'), tracked), [], 'the applied ruleset (with the fields GitHub adds) matches the file');
const shuffled = clone(fixture('live-current'));
shuffled.rules.reverse();
rule(shuffled, 'required_status_checks').parameters.required_status_checks.reverse();
rule(shuffled, 'pull_request').parameters.allowed_merge_methods.reverse();
assert.deepEqual(compareRulesets(shuffled, tracked), [], 'order of rules, checks and merge methods never counts');
const lean = clone(fixture('live-current'));
delete rule(lean, 'pull_request').parameters.required_reviewers;
assert.deepEqual(compareRulesets(lean, tracked), [], 'a parameter GitHub leaves out compares as its default');
cases++;

// ---- drift fails, naming the difference -----------------------------------------------------------------------------
const history = compareRulesets(fixture('history-61964499'), tracked);
assert.ok(history.includes('rules.required_status_checks.parameters.required_status_checks.Policy gate: missing on GitHub (the file has {"context":"Policy gate","integration_id":15368})'),
  `version 61964499 lacks the Policy gate check:\n${history.join('\n')}`);
assert.ok(history.includes('rules.required_status_checks.parameters.required_status_checks.Static checks.integration_id: missing on GitHub (the file has 15368)'),
  'version 61964499 does not pin the checks to the GitHub Actions app');
assert.equal(history.length, 8, 'seven unpinned checks and the missing Policy gate');

const drift = (mutate) => {
  const live = clone(fixture('live-current'));
  mutate(live);
  return compareRulesets(live, tracked);
};
assert.deepEqual(drift((l) => { rule(l, 'required_status_checks').parameters.strict_required_status_checks_policy = true; }),
  ['rules.required_status_checks.parameters.strict_required_status_checks_policy: GitHub has true, the file has false']);
assert.deepEqual(drift((l) => { l.bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }); }),
  ['bypass_actors.RepositoryRole:5: only on GitHub ({"actor_id":5,"actor_type":"RepositoryRole","bypass_mode":"always"}); not in the file']);
assert.deepEqual(drift((l) => { l.enforcement = 'evaluate'; }), ['enforcement: GitHub has "evaluate", the file has "active"']);
assert.deepEqual(drift((l) => { l.rules = l.rules.filter((r) => r.type !== 'non_fast_forward'); }), ['rules.non_fast_forward: missing on GitHub (the file has {})']);
assert.deepEqual(drift((l) => { rule(l, 'pull_request').parameters.require_extra_approval_for_unattributed_changes = false; }),
  ['rules.pull_request.parameters.require_extra_approval_for_unattributed_changes: GitHub has false, the file has true'], 'a changed default is drift');
assert.deepEqual(drift((l) => { l.conditions.ref_name.include.push('refs/heads/release'); }),
  ['conditions.ref_name.include: GitHub has ["refs/heads/main","refs/heads/release"], the file has ["refs/heads/main"]']);
assert.deepEqual(drift((l) => { l.rules.push({ type: 'required_signatures' }); }), ['rules.required_signatures: only on GitHub ({}); not in the file'],
  'a rule added by hand is drift too');
cases++;

// ---- a partial read is not a pass -----------------------------------------------------------------------------------
assert.throws(() => compareRulesets(fixture('live-no-bypass'), tracked), (err) => err instanceof CannotRead && /did not return bypass_actors/.test(err.message),
  'a token that cannot see the bypass list fails instead of passing');
assert.throws(() => compareRulesets({ ...fixture('live-current'), rules: [{ type: 'deletion' }, { type: 'deletion' }] }, tracked), /rule deletion appears twice/);
cases++;

// ---- command line, offline --------------------------------------------------------------------------------------------
assert.deepEqual(parseArgs(['--id', '27740404'], { GITHUB_REPOSITORY: 'owner/repo' }), { repo: 'owner/repo', id: '27740404', file: TRACKED_FILE, liveJson: '' });
assert.throws(() => parseArgs(['--id', 'main'], {}), /--id must be a number/);
const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'check-ruleset.js'), ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '' } });
let r = cli('--live-json', path.join(FIX, 'live-current.json'));
assert.equal(r.status, 0, r.stderr);
assert.match(r.stdout, /ruleset "Protect main" on GitHub matches config\/github-main-ruleset\.json/);
r = cli('--live-json', path.join(FIX, 'history-61964499.json'));
assert.equal(r.status, 1, 'drift exits 1');
assert.match(r.stderr, /^::error::ruleset "Protect main" on GitHub differs from config\/github-main-ruleset\.json \(8\):/m);
r = cli('--live-json', path.join(FIX, 'live-no-bypass.json'));
assert.equal(r.status, 2, 'cannot read exits 2, never 0');
assert.match(r.stderr, /::error::cannot check the ruleset: GitHub did not return bypass_actors/);
assert.equal(cli('--bogus').status, 2, 'usage errors exit 2');
cases++;

// ---- the workflow: daily, on changes to the file, fails without its token ---------------------------------------------
const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ruleset-drift.yml'), 'utf8').replace(/\r\n/g, '\n');
assert.match(wf, /^ {2}schedule:\n {4}- cron: '[^']+'$/m, 'runs on a schedule');
assert.match(wf, /^ {2}push:\n {4}branches: \[main\]\n {4}paths:\n(?: {6}- .*\n)*? {6}- config\/github-main-ruleset\.json$/m, 'runs when the tracked file changes on main');
assert.match(wf, /^permissions: \{\}$/m, 'GITHUB_TOKEN gets no permissions at workflow level');
assert.match(wf, /^ {4}environment: ruleset-sensor$/m, 'the token lives in an environment limited to main');
assert.match(wf, /GH_TOKEN: \$\{\{ secrets\.RULESET_TOKEN \}\}/);
assert.match(wf, /if \[ -z "\$GH_TOKEN" \]; then echo "::error::[^"]*RULESET_TOKEN[^"]*"; exit 1; fi/, 'a missing token fails loudly');
assert.match(wf, /^ {10}node tools\/check-ruleset\.js --repo "\$GITHUB_REPOSITORY"$/m, 'the job runs the checker on this repository');
for (const m of wf.matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `${m[1]} is pinned to a commit`);
cases++;

finish(`check_ruleset_test: ${cases} groups passed`);
