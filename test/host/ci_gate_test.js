'use strict';
// The Publish workflow's CI gate (tools/ci-gate.js): nothing reaches the Marketplace or Open VSX unless ci.yml
// concluded success on exactly the published commit. Fixtures in test/host/fixtures/ci-gate are `gh api` listings of
// actions/workflows/ci.yml/runs; failure.json is the run that failed after v0.15.0 had already been published.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');
const { ciVerdict, waitForCi, parseArgs, main } = require('../../tools/ci-gate');

const ROOT = path.resolve(__dirname, '..', '..');
const FIX = path.join(__dirname, 'fixtures', 'ci-gate');
const fixture = (name) => fs.readFileSync(path.join(FIX, `${name}.json`), 'utf8');
const runs = (name) => JSON.parse(fixture(name)).workflow_runs;
const SHA = '933e8003be4694c1e3dd9c5e6b1f76c48a987e3a';
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const TARGET = { sha: SHA, workflow: 'ci.yml', branch: 'main' };
const workflow = (name) => YAML.parse(fs.readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8'));
let cases = 0;

/**
 * Evaluates a workflow value the way Actions does for the subset ci.yml's concurrency uses: `${{ }}` with string
 * literals, ==, !=, &&, ||, format() and github.*. A whole-value expression keeps its type; embedded ones interpolate.
 * @param {unknown} value @param {{ ref: string, sha: string }} github
 */
function evaluate(value, github) {
  if (typeof value !== 'string') return value;
  const run = (e) => {
    assert.match(e, /^[\s\w.'{}(),=!&|/-]*$/, `evaluate() does not know this expression: ${e}`);
    const format = (f, ...args) => f.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
    return new Function('github', 'format', `return (${e.replace(/==|!=/g, (op) => `${op}=`)});`)(github, format);
  };
  const whole = /^\$\{\{(.*)\}\}$/s.exec(value.trim());
  if (whole && !whole[1].includes('}}')) return run(whole[1]);
  return value.replace(/\$\{\{(.*?)\}\}/gs, (_, e) => String(run(e)));
}

// ---- ci.yml: the run of a release commit on main is never replaced by a newer push ---------------------------------
const ci = workflow('ci.yml');
const ciGroup = (ref, sha) => ({ group: evaluate(ci.concurrency.group, { ref, sha }), cancel: evaluate(ci.concurrency['cancel-in-progress'], { ref, sha }) });
const onMain = ciGroup('refs/heads/main', SHA);
assert.notEqual(onMain.group, ciGroup('refs/heads/main', OTHER_SHA).group,
  'each commit on main has its own CI concurrency group: a newer push must not replace the pending run of a version bump');
assert.equal(onMain.cancel, false, 'CI on main is never cancelled by concurrency');
const onPr = ciGroup('refs/pull/7/merge', SHA);
assert.equal(onPr.group, ciGroup('refs/pull/7/merge', OTHER_SHA).group, 'pushes to one pull request still share a group');
assert.equal(onPr.cancel, true, 'a newer push to a pull request still cancels its older run');
assert.notEqual(onPr.group, ciGroup('refs/pull/8/merge', SHA).group, 'pull requests do not cancel each other');
for (const [id, j] of Object.entries(ci.jobs)) assert.equal(j.concurrency, undefined, `ci.yml ${id}: no job-level concurrency group`);
cases++;

// ---- publish.yml: nothing that can publish runs unless the gate passed ----------------------------------------------
const pub = workflow('publish.yml');
const jobs = pub.jobs;
const needsOf = (id) => [jobs[id].needs ?? []].flat();
/** @param {string} id @returns {Set<string>} every job that must succeed before `id` starts */
const upstream = (id, seen = new Set()) => {
  for (const n of needsOf(id)) if (!seen.has(n)) upstream(n, seen.add(n));
  return seen;
};
const grantsWrite = (p) => p === 'write-all' || (p !== null && typeof p === 'object' && Object.values(p).includes('write'));
assert.ok(!grantsWrite(pub.permissions), 'the workflow default grants no write permission');
const publishing = [];
for (const [id, j] of Object.entries(jobs)) {
  assert.doesNotMatch(String(j.if ?? ''), /\b(always|failure|cancelled)\s*\(/, `${id}: a status function in if: would run it after a failed or cancelled gate`);
  if (grantsWrite(j.permissions) || /\bsecrets\./.test(JSON.stringify(j))) publishing.push(id);
}
for (const id of ['marketplace', 'open-vsx', 'github-release']) assert.ok(publishing.includes(id), `${id} is recognised as publishing`);
for (const id of publishing) assert.ok(upstream(id).has('ci-gate'), `${id} holds a write permission or a secret and must depend on ci-gate`);
assert.ok(needsOf('open-vsx').includes('marketplace') && needsOf('github-release').includes('marketplace'), 'Open VSX and the release come after the Marketplace job');

const gate = jobs['ci-gate'];
assert.ok(gate, 'publish.yml has a ci-gate job');
const gateRun = gate.steps.map((s) => s.run ?? '').find((r) => r.includes('tools/ci-gate.js')) ?? '';
assert.match(gateRun, /^node tools\/ci-gate\.js --sha "\$GITHUB_SHA"/, 'the gate checks the commit this run publishes');
assert.deepEqual(gate.permissions, { contents: 'read', actions: 'read' }, 'the gate reads workflow runs and holds no write permission');
assert.doesNotMatch(String(gate.if ?? ''), /dry_run/, 'a dry run exercises the gate too');
const deadline = Number(/--timeout-min (\d+)/.exec(gateRun)?.[1]);
assert.ok(deadline >= 75, `the gate waits at least 75 min (CI on main took up to ~30 min with queueing), not ${deadline}`);
assert.ok(gate['timeout-minutes'] >= deadline + 5, 'the job outlives the gate deadline, so the gate reports why it failed');
const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8'));
assert.ok(policy.humanGate.paths.includes('tools/ci-gate.js'), 'loosening the gate needs a human, like the workflow that runs it');
for (const [id, j] of Object.entries(jobs)) {
  for (const s of j.steps ?? []) if (s.uses) assert.match(s.uses, /@[0-9a-f]{40}$/, `${id}: ${s.uses} is pinned to a commit`);
}
cases++;

// ---- one listing -> one verdict ------------------------------------------------------------------------------------
const verdict = (name) => ciVerdict(runs(name), TARGET);
assert.equal(verdict('success').state, 'pass', 'a successful push run passes');
assert.equal(verdict('failure').state, 'fail', 'the v0.15.0 CI failure blocks the publish');
assert.match(verdict('failure').detail, /run 47965108891 \(push, attempt 1\): failure https:\/\/github\.com\/OWNER\/REPO\/actions\/runs\/47965108891/);
assert.equal(verdict('cancelled').state, 'fail', 'a cancelled run is not a pass');
assert.equal(verdict('in-progress').state, 'wait', 'a run in progress means wait');
assert.equal(verdict('rerun-queued').state, 'wait', 'a re-run of a failed run means wait for its new attempt');
assert.match(verdict('rerun-queued').detail, /attempt 2\): queued/);
assert.equal(verdict('missing').state, 'missing', 'no run yet');
assert.equal(verdict('foreign').state, 'missing', 'pull request runs, other commits and other workflows never count');
assert.equal(verdict('pull-request-on-main').state, 'missing', 'a pull request run that passed on the same commit and branch name does not count');
assert.equal(verdict('other-branch').state, 'missing', 'a push run that passed on the same commit on another branch does not count');
assert.equal(verdict('dispatch-success').state, 'pass', 'a manual CI run on main that passed on the same commit counts');
assert.equal(ciVerdict(runs('success'), { ...TARGET, sha: '0'.repeat(40) }).state, 'missing', 'a success on another commit is not this commit');
cases++;

// ---- the wait loop on a fake clock ---------------------------------------------------------------------------------
/** Answers each poll from the next listing (the last repeats); a string entry throws, like a failing `gh api`. */
async function simulate(sequence, opts = {}) {
  let t = 0;
  let polls = 0;
  const log = [];
  const result = await waitForCi({
    ...TARGET, timeoutMs: 50 * 60_000, missingMs: 5 * 60_000, pollMs: 30_000, ...opts,
    fetchRuns: async () => {
      const step = sequence[Math.min(polls++, sequence.length - 1)];
      if (step.startsWith('error:')) throw new Error(step.slice(6));
      return runs(step);
    },
    sleep: async (ms) => { t += ms; },
    now: () => t,
    log: (line) => log.push(line),
  });
  return { ...result, polls, minutes: t / 60_000, log };
}

(async () => {
  let r = await simulate(['in-progress', 'in-progress', 'in-progress', 'success']);
  assert.deepEqual([r.pass, r.polls, r.minutes], [true, 4, 1.5], 'in progress, then success: passes on the poll that sees it');
  assert.equal(r.log.length, 3);
  assert.match(r.log[0], /^waiting for ci\.yml on 933e8003\S*: run 47965108891 \(push, attempt 1\): in_progress/);

  r = await simulate(['in-progress', 'failure']);
  assert.deepEqual([r.pass, r.polls], [false, 2], 'in progress, then failure: fails at once');
  assert.match(r.detail, /did not pass/);

  r = await simulate(['missing', 'missing', 'in-progress', 'success']);
  assert.equal(r.pass, true, 'a CI run that registers a little after the publish run starts is waited for');

  r = await simulate(['missing']);
  assert.equal(r.pass, false, 'no CI run at all fails closed');
  assert.equal(r.minutes, 5, 'after the missing-run grace, not the full timeout');
  assert.match(r.detail, /no ci\.yml run on main for 933e8003\S* yet after 5\.0 min: ci\.yml must run on every push to main/);

  r = await simulate(['in-progress']);
  assert.equal(r.pass, false, 'a run that never finishes fails at the deadline');
  assert.equal(r.minutes, 50);
  assert.match(r.detail, /^still not done after 50\.0 min: waiting for ci\.yml/);

  r = await simulate(['error:HTTP 502', 'in-progress', 'success']);
  assert.equal(r.pass, true, 'one failed API read is retried');
  assert.match(r.log[0], /reading the ci\.yml runs failed \(1\/3\), retrying: HTTP 502/);

  r = await simulate(['error:HTTP 401: Bad credentials']);
  assert.deepEqual([r.pass, r.polls], [false, 3], 'runs that cannot be read fail after three errors in a row');
  assert.match(r.detail, /could not read the ci\.yml runs \(3 errors in a row\): HTTP 401: Bad credentials/);
  cases++;

  // ---- command line ----------------------------------------------------------------------------------------------
  const o = parseArgs(['--sha', SHA, '--timeout-min', '40', '--poll-s', '15'], { GITHUB_REPOSITORY: 'owner/repo' });
  assert.deepEqual(o, { sha: SHA, repo: 'owner/repo', workflow: 'ci.yml', branch: 'main', timeoutMs: 40 * 60_000, missingMs: 5 * 60_000, pollMs: 15_000 });
  assert.throws(() => parseArgs(['--sha', 'main'], { GITHUB_REPOSITORY: 'owner/repo' }), /full 40-character commit id/, 'a branch name is not a commit');
  assert.throws(() => parseArgs(['--sha', SHA], {}), /owner\/name/);
  assert.throws(() => parseArgs(['--sha', SHA, '--poll-s', '0'], { GITHUB_REPOSITORY: 'o/r' }), /positive number/);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'ci-gate.js'), '--bogus'], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '' } });
  assert.equal(cli.status, 2, 'usage errors exit 2');
  assert.match(cli.stderr, /usage: node tools\/ci-gate\.js/);

  /** Runs main() with `gh` answering every call with one fixture, on a fake clock. */
  async function cli2(name) {
    const calls = [];
    const out = [];
    let t = 0;
    const code = await main({
      argv: ['--sha', SHA, '--repo', 'owner/repo'],
      env: {},
      gh: (args) => { calls.push(args); return { status: 0, stdout: fixture(name), stderr: '' }; },
      sleep: async (ms) => { t += ms; },
      now: () => t,
      out: (line) => out.push(line),
      err: (line) => out.push(line),
    });
    return { code, calls, out };
  }
  let c = await cli2('failure');
  assert.equal(c.code, 1, 'a failed CI run makes the gate job fail');
  assert.match(c.out.at(-1), /^::error::ci\.yml did not pass on 933e8003\S*: run 47965108891 \(push, attempt 1\): failure .*; nothing is published$/);
  assert.deepEqual(c.calls[0], ['api', '-X', 'GET', 'repos/owner/repo/actions/workflows/ci.yml/runs', '-f', `head_sha=${SHA}`, '-f', 'branch=main', '-f', 'per_page=100']);
  c = await cli2('missing');
  assert.equal(c.code, 1, 'no CI run fails the job after the grace period');
  assert.match(c.out.at(-1), /^::error::no ci\.yml run on main/);
  c = await cli2('success');
  assert.equal(c.code, 0, 'CI passed: the gate job passes');
  assert.match(c.out.at(-1), /^::notice::ci\.yml passed on 933e8003/);
  cases++;

  finish(`ci_gate_test: ${cases} groups passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
