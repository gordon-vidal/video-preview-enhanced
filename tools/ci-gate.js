#!/usr/bin/env node
'use strict';
// The CI gate of the Publish workflow (.github/workflows/publish.yml): waits for the CI workflow (ci.yml) on exactly
// this commit and passes only when a run of it on main concluded success. Fails closed: no run, a failed, cancelled
// or skipped run, unreadable runs, or a run still going at the deadline all fail, so nothing is published from a
// commit CI did not pass. docs/RELEASING.md has the recovery steps.
// Usage: node tools/ci-gate.js --sha <commit> [--repo owner/name] [--workflow ci.yml] [--branch main]
//          [--timeout-min 75] [--missing-min 5] [--poll-s 30]
//   --repo defaults to $GITHUB_REPOSITORY; runs are read with `gh api` (GH_TOKEN with actions: read)
// Exit: 0 CI passed on the commit, 1 it did not (failed, missing, unreadable or timed out), 2 usage.

const { spawnSync } = require('node:child_process');

const USAGE = 'usage: node tools/ci-gate.js --sha <commit> [--repo owner/name] [--workflow ci.yml] [--branch main] [--timeout-min N] [--missing-min N] [--poll-s N]';
const EVENTS = new Set(['push', 'workflow_dispatch']);
const MAX_API_ERRORS = 3;

/**
 * @typedef {{ id: number, path?: string, event: string, head_branch: string | null, head_sha: string,
 *   status: string, conclusion: string | null, run_attempt?: number, html_url?: string }} WorkflowRun
 * @typedef {{ state: 'pass' | 'fail' | 'wait' | 'missing', detail: string }} Verdict
 * @typedef {{ sha: string, workflow: string, branch: string }} Target
 */

/** @param {WorkflowRun} r @returns {string} */
function describe(r) {
  const result = r.status === 'completed' ? (r.conclusion ?? 'no conclusion') : r.status;
  return `run ${r.id} (${r.event}, attempt ${r.run_attempt ?? 1}): ${result}${r.html_url ? ` ${r.html_url}` : ''}`;
}

/**
 * Decides from one listing of workflow runs. Only push and workflow_dispatch runs of the workflow on the branch at
 * exactly the commit count: a pull request run tests a merge ref, not this commit. One successful run passes (the
 * listing shows each run's latest attempt); otherwise a run still going means wait.
 * @param {WorkflowRun[]} runs @param {Target} target @returns {Verdict}
 */
function ciVerdict(runs, target) {
  const path = `.github/workflows/${target.workflow}`;
  const mine = runs.filter((r) => r.head_sha === target.sha && r.head_branch === target.branch && EVENTS.has(r.event) && (!r.path || r.path === path));
  if (!mine.length) return { state: 'missing', detail: `no ${target.workflow} run on ${target.branch} for ${target.sha} yet` };
  const passed = mine.find((r) => r.status === 'completed' && r.conclusion === 'success');
  if (passed) return { state: 'pass', detail: `${target.workflow} passed on ${target.sha}: ${describe(passed)}` };
  const running = mine.filter((r) => r.status !== 'completed');
  if (running.length) return { state: 'wait', detail: `waiting for ${target.workflow} on ${target.sha}: ${running.map(describe).join('; ')}` };
  return { state: 'fail', detail: `${target.workflow} did not pass on ${target.sha}: ${mine.map(describe).join('; ')}` };
}

/**
 * @param {{ fetchRuns: () => Promise<WorkflowRun[]>, sleep: (ms: number) => Promise<void>, now: () => number,
 *   log?: (line: string) => void, timeoutMs: number, missingMs: number, pollMs: number } & Target} o
 * @returns {Promise<{ pass: boolean, detail: string }>}
 */
async function waitForCi(o) {
  const log = o.log ?? (() => {});
  const start = o.now();
  let errors = 0;
  for (;;) {
    /** @type {Verdict} */
    let v;
    try {
      v = ciVerdict(await o.fetchRuns(), o);
      errors = 0;
    } catch (err) {
      errors++;
      const msg = err instanceof Error ? err.message : String(err);
      if (errors >= MAX_API_ERRORS) return { pass: false, detail: `could not read the ${o.workflow} runs (${errors} errors in a row): ${msg}` };
      v = { state: 'wait', detail: `reading the ${o.workflow} runs failed (${errors}/${MAX_API_ERRORS}), retrying: ${msg}` };
    }
    if (v.state === 'pass') return { pass: true, detail: v.detail };
    if (v.state === 'fail') return { pass: false, detail: v.detail };
    const minutes = (o.now() - start) / 60_000;
    if (v.state === 'missing' && o.now() - start >= o.missingMs) {
      return { pass: false, detail: `${v.detail} after ${minutes.toFixed(1)} min: ${o.workflow} must run on every push to ${o.branch}` };
    }
    if (o.now() - start >= o.timeoutMs) return { pass: false, detail: `still not done after ${minutes.toFixed(1)} min: ${v.detail}` };
    log(v.detail);
    await o.sleep(o.pollMs);
  }
}

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
function parseArgs(argv, env = process.env) {
  const o = { sha: '', repo: env.GITHUB_REPOSITORY || '', workflow: 'ci.yml', branch: 'main', timeoutMin: '75', missingMin: '5', pollS: '30' };
  const keys = { '--sha': 'sha', '--repo': 'repo', '--workflow': 'workflow', '--branch': 'branch', '--timeout-min': 'timeoutMin', '--missing-min': 'missingMin', '--poll-s': 'pollS' };
  for (let i = 0; i < argv.length; i++) {
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) throw new Error(USAGE);
    o[key] = argv[++i];
  }
  if (!/^[0-9a-f]{40}$/.test(o.sha)) throw new Error(`--sha must be a full 40-character commit id\n${USAGE}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error(`--repo (or $GITHUB_REPOSITORY) must be owner/name\n${USAGE}`);
  const num = (name, s) => {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number\n${USAGE}`);
    return n;
  };
  return {
    sha: o.sha, repo: o.repo, workflow: o.workflow, branch: o.branch,
    timeoutMs: num('--timeout-min', o.timeoutMin) * 60_000, missingMs: num('--missing-min', o.missingMin) * 60_000, pollMs: num('--poll-s', o.pollS) * 1000,
  };
}

/**
 * @typedef {(args: string[]) => { status: number | null, stdout: string, stderr: string, error?: Error }} Gh
 * @typedef {{ argv: string[], env: NodeJS.ProcessEnv, gh: Gh, sleep: (ms: number) => Promise<void>, now: () => number,
 *   out: (line: string) => void, err: (line: string) => void }} MainDeps
 */

/** @type {Gh} */
function runGh(args) {
  return spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
}

/** @param {Gh} gh @param {string} repo @param {Target} t @returns {Promise<WorkflowRun[]>} */
async function ghRuns(gh, repo, t) {
  const r = gh(['api', '-X', 'GET', `repos/${repo}/actions/workflows/${t.workflow}/runs`, '-f', `head_sha=${t.sha}`, '-f', `branch=${t.branch}`, '-f', 'per_page=100']);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`gh api exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  const body = JSON.parse(r.stdout);
  if (!Array.isArray(body.workflow_runs)) throw new Error('gh api answered without workflow_runs');
  return body.workflow_runs;
}

/** @param {Partial<MainDeps>} [deps] @returns {Promise<number>} the exit code; non-zero fails the gate job */
async function main(deps = {}) {
  /** @type {MainDeps} */
  const d = {
    argv: process.argv.slice(2), env: process.env, gh: runGh,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), now: () => Date.now(),
    out: (line) => console.log(line), err: (line) => console.error(line), ...deps,
  };
  let o;
  try { o = parseArgs(d.argv, d.env); } catch (err) {
    d.err(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const result = await waitForCi({ ...o, fetchRuns: () => ghRuns(d.gh, o.repo, o), sleep: d.sleep, now: d.now, log: d.out });
  d.out(result.pass ? `::notice::${result.detail}` : `::error::${result.detail}; nothing is published`);
  return result.pass ? 0 : 1;
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { ciVerdict, waitForCi, parseArgs, main };
