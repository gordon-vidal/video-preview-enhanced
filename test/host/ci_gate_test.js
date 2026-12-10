'use strict';
// The Publish workflow's CI gate (tools/ci-gate.js): nothing reaches the Marketplace or Open VSX unless ci.yml
// concluded success on exactly the published commit. Fixtures in test/host/fixtures/ci-gate are `gh api` listings of
// actions/workflows/ci.yml/runs; failure.json is the run that failed after v0.15.0 had already been published.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ciVerdict, waitForCi, parseArgs } = require('../../tools/ci-gate');

const ROOT = path.resolve(__dirname, '..', '..');
const FIX = path.join(__dirname, 'fixtures', 'ci-gate');
const runs = (name) => JSON.parse(fs.readFileSync(path.join(FIX, `${name}.json`), 'utf8')).workflow_runs;
const SHA = '933e8003be4694c1e3dd9c5e6b1f76c48a987e3a';
const TARGET = { sha: SHA, workflow: 'ci.yml', branch: 'main' };
let cases = 0;

// ---- the workflow: every publish job waits for the gate ------------------------------------------------------------
const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf8').replace(/\r\n/g, '\n');
const job = (id) => new RegExp(`^  ${id}:\\n((?:(?: {4}.*)?\\n)+?)(?=^  \\S|(?![\\s\\S]))`, 'm').exec(wf)?.[1] ?? '';
const needs = (id) => (/^ {4}needs: \[([^\]]*)\]$/m.exec(job(id))?.[1] ?? /^ {4}needs: (\S+)$/m.exec(job(id))?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const gate = job('ci-gate');
assert.ok(gate, 'publish.yml has a ci-gate job');
assert.match(gate, /run: node tools\/ci-gate\.js --sha "\$GITHUB_SHA"/, 'the gate checks the commit this run publishes');
assert.match(gate, /^ {6}actions: read$/m, 'the gate can read workflow runs');
assert.doesNotMatch(gate, /write/, 'the gate holds no write permission');
assert.doesNotMatch(gate, /if: .*dry_run/, 'a dry run exercises the gate too');
assert.ok(needs('marketplace').includes('ci-gate'), 'the Marketplace publish waits for the CI gate');
assert.ok(needs('open-vsx').includes('marketplace') && needs('github-release').includes('marketplace'), 'Open VSX and the release come after the Marketplace job');
const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8'));
assert.ok(policy.humanGate.paths.includes('tools/ci-gate.js'), 'loosening the gate needs a human, like the workflow that runs it');
for (const id of ['check', 'package', 'marketplace', 'open-vsx', 'github-release', 'ci-gate']) {
  for (const m of job(id).matchAll(/uses: (\S+)/g)) assert.match(m[1], /@[0-9a-f]{40}$/, `${id}: ${m[1]} is pinned to a commit`);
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
  cases++;

  finish(`ci_gate_test: ${cases} groups passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
