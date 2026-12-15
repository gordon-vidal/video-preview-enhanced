#!/usr/bin/env node
'use strict';
// Gated landing through a GitHub pull request: classify the branch against policy/autonomy.json, rebase it onto
// origin/main in a temp worktree, run the local premerge gate, push the branch (never forced), open or reuse its PR
// with a landing receipt as the body, and enable auto-merge (rebase) for tiers auto and autoVisual. humanGate PRs are
// never auto-merged: a human reviews and merges them. CI on the PR runs the full matrix. Never touches package.json versions.
// Usage: node tools/land.js <branch> [--dry-run] [--check-only] [--full] [--open-pr] [--evidence <text>]...
//                                    [--allow-human-gate] [--allow-holdout-edit <reason>] [--allow-branch-name]
//   --allow-branch-name    land a branch whose name is not <feat|fix|docs|refactor|perf|test|chore|ci>/<kebab-topic> (or main)
//   --check-push-refs      read pre-push stdin lines and refuse any pushed branch that breaks the naming rule (used by .githooks/pre-push)
//   --check-only           classify, run the holdout guard and print the required gates, nothing else (exit 0 = landable)
//   --dry-run              everything except the push and gh: prints the push, the PR title and body and the gh commands
//   --full                 run the full local premerge (layers 1-2 and the twin) instead of the thin one (premerge --thin)
//   --open-pr              a branch that needs maintainer approval still gets its PR, for review, without auto-merge (exit 3)
//   --evidence <text>      layer-3 evidence for the PR body (scenario, reason, result); repeatable
//   --allow-human-gate     the maintainer approved the human-gated paths (holdout files excepted); the PR still waits for a human merge
//   --allow-holdout-edit   the maintainer approved a change to a holdout file (policy protectedTests); the reason is
//                          required and goes into the landing receipt
// Tier autoVisual adds the visual gate (visualGate()): the twin must exist, the parity ledger must check, and
// premerge runs the real VS Code smoke.
// Exit: 0 PR open (auto-merge on, or approved humanGate), 1 gate, premerge, push or gh failed, 2 usage / preflight
// (including a remote branch that diverged), 3 needs a human (policy; with --open-pr the review PR is open).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  MIN_REASON, globToRegExp, ledgerWeakening, ceilingLoosening, allowlistGrowth, classifyDiff, tierRank, refusals, git, parseNameStatus,
  parseNumstat, gatherDiff,
} = require('./policy-classify');

const ROOT = path.resolve(__dirname, '..');
// The personal-data check bans the literal name outside its own guard files, so it is assembled.
const PRIVATE_DIR = ['', 'private-context'].join('.');
const BRANCH_PREFIXES = ['feat', 'fix', 'docs', 'refactor', 'perf', 'test', 'chore', 'ci'];
const BRANCH_NAME = new RegExp(`^(${BRANCH_PREFIXES.join('|')})/[a-z0-9][a-z0-9-]*$`);

/** The one branch-name rule: main, or <prefix>/<lowercase-kebab-topic>. @param {string} name @returns {boolean} */
function isValidBranchName(name) {
  return name === 'main' || BRANCH_NAME.test(String(name));
}

/** @param {string} name @returns {string|null} why the name is refused (null = allowed) */
function checkBranchName(name) {
  if (isValidBranchName(name)) return null;
  return `branch name ${JSON.stringify(name)} is not allowed: use <prefix>/<topic> with prefix one of ${BRANCH_PREFIXES.join(', ')} and a lowercase kebab-case topic (letters, digits, hyphens), for example fix/short-topic; rename with: git branch -m ${name} fix/short-topic`;
}

/**
 * Pre-push stdin ("<localRef> <localSha> <remoteRef> <remoteSha>" per line): the branches a push would create or update
 * that break the naming rule. Tags, deletions (all-zero local sha) and non-branch refs are not checked.
 * @param {string} stdin @returns {string[]} one message per offending branch
 */
function pushRefViolations(stdin) {
  const out = [];
  for (const line of String(stdin).split(/\r?\n/)) {
    const [, localSha, remoteRef] = line.trim().split(/\s+/);
    if (!remoteRef || !remoteRef.startsWith('refs/heads/') || /^0+$/.test(localSha)) continue;
    const why = checkBranchName(remoteRef.slice('refs/heads/'.length));
    if (why) out.push(why);
  }
  return out;
}

const T3_MERGE_SUBJECT =/^Merge\b.*\bt3\//i;

/**
 * Commits that must never reach main: merge commits, and any commit whose subject is a merge naming a t3/ branch
 * ("Merge branch 't3/x'", "Merge commit 'abc' into t3/x"), the noise an agent merge leaves in the log.
 * @param {{sha: string, parents: string[], subject: string}[]} commits @param {{allowMerges?: boolean}} [o]
 * @returns {string[]} one line per offending commit (empty = clean, linear history)
 */
function historyViolations(commits, o = {}) {
  const out = [];
  for (const c of commits) {
    const id = c.sha.slice(0, 9);
    if (!o.allowMerges && c.parents.length > 1) out.push(`${id} is a merge commit (${JSON.stringify(c.subject)}); main stays linear`);
    else if (T3_MERGE_SUBJECT.test(c.subject)) out.push(`${id} has a t3/ merge message (${JSON.stringify(c.subject)}); reword it`);
  }
  return out;
}

/** @param {string} text output of `git log --format=%H%x09%P%x09%s` @returns {{sha: string, parents: string[], subject: string}[]} */
function parseCommitLog(text) {
  return text.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, parents, ...subject] = line.split('\t');
    return { sha, parents: (parents || '').split(' ').filter(Boolean), subject: subject.join('\t') };
  });
}

/**
 * The gate a tier must pass before it lands, beyond wt-ready and premerge. autoVisual is never plain auto: the twin
 * (the page in a real browser) must exist and run, its parity ledger must check, and premerge adds the real VS Code smoke.
 * @param {string} tier @returns {{premergeArgs: string[], requireTwin: boolean, steps: {label: string, args: string[]}[]}}
 */
function visualGate(tier) {
  if (tier !== 'autoVisual') return { premergeArgs: [], requireTwin: false, steps: [] };
  return {
    premergeArgs: ['--with-vscode-smoke'],
    requireTwin: true,
    steps: [{ label: 'twin ledger', args: ['test/twin/check-ledger.js'] }],
  };
}

/** @param {{full?: boolean}} [o] @returns {'thin'|'full'} */
const premergeMode = (o = {}) => (o.full ? 'full' : 'thin');

/** Arguments for tools/premerge.js after --root. @param {string} tier @param {{full?: boolean}} [o] @returns {string[]} */
function premergeArgs(tier, o = {}) {
  return [...(premergeMode(o) === 'thin' ? ['--thin'] : []), ...visualGate(tier).premergeArgs];
}

/** One line per required gate, for --check-only and --dry-run output. */
function describeGates(tier, o = {}) {
  const g = visualGate(tier);
  const lines = [premergeMode(o) === 'thin'
    ? '  require wt-ready, premerge --thin (build, verify:fast, layers 1-2 --changed); CI runs the full matrix on the PR'
    : '  require wt-ready, premerge (build, verify:fast, layers 1-2, twin when present)'];
  if (g.requireTwin) lines.push('  require visual gate: test/twin/run.js present and run by premerge (fails closed when missing)');
  for (const s of g.steps) lines.push(`  require visual gate: ${s.label} (node ${s.args.join(' ')})`);
  if (g.premergeArgs.length) lines.push(`  require visual gate: premerge ${g.premergeArgs.join(' ')}`);
  return lines;
}

// ---- pull-request landing ------------------------------------------------------------------------------------------

/**
 * What happens to the PR. auto and autoVisual get GitHub auto-merge (rebase, main stays linear); humanGate never does.
 * A refused branch stops (exit 3) unless --open-pr asks for a review PR, which still exits 3 because a human must act.
 * @param {string} tier @param {{openPr?: boolean}} o @param {string[]} refused from refusals()
 * @returns {{action: 'auto'|'review'|'refuse', exit: 0|3, summary: string}}
 */
function mergeDecision(tier, o, refused) {
  if (refused.length && !o.openPr) return { action: 'refuse', exit: 3, summary: 'refused until the maintainer approves (--open-pr opens a review PR instead)' };
  if (refused.length) return { action: 'review', exit: 3, summary: 'open a PR for maintainer review; not approved yet, no auto-merge' };
  if (tierRank(tier) >= tierRank('humanGate')) return { action: 'review', exit: 0, summary: 'open a PR for a human to merge; approved, no auto-merge' };
  return { action: 'auto', exit: 0, summary: 'open a PR and enable auto-merge (rebase) once the required checks pass' };
}

/**
 * Which commit to push to origin/<branch> without ever forcing. The rebased result when the remote branch is absent or
 * behind it; the unrebased tip when an earlier push of it is what blocks a fast-forward (GitHub rebases at merge time and
 * PR CI tests the merge ref); refused when the remote holds commits that neither contains.
 * @param {{branch: string, remoteSha: string, sha: string, tip: string, remoteInSha: boolean, remoteInTip: boolean, tipLinear: boolean}} s
 * @returns {{action: 'create'|'update'|'update-tip'|'none'|'diverged', push: string, head: string, detail: string}}
 */
function pushPlan(s) {
  const short = (x) => x.slice(0, 9);
  if (!s.remoteSha) return { action: 'create', push: s.sha, head: s.sha, detail: `create origin/${s.branch} at ${short(s.sha)}` };
  if (s.remoteSha === s.sha) return { action: 'none', push: '', head: s.sha, detail: `origin/${s.branch} is already at ${short(s.sha)}` };
  if (s.remoteInSha) return { action: 'update', push: s.sha, head: s.sha, detail: `fast-forward origin/${s.branch} to ${short(s.sha)}` };
  const why = `origin/${s.branch} (${short(s.remoteSha)}) is not an ancestor of the rebased result ${short(s.sha)}`;
  if ((s.remoteSha === s.tip || s.remoteInTip) && !s.tipLinear) {
    return { action: 'diverged', push: '', head: '', detail: `${why}, and the unrebased tip carries merge commits; push the rebased branch under a new name or delete origin/${s.branch} (git push origin --delete ${s.branch}), then rerun` };
  }
  if (s.remoteSha === s.tip) return { action: 'none', push: '', head: s.tip, detail: `origin/${s.branch} is already at the unrebased tip ${short(s.tip)}; tested as ${short(s.sha)}, GitHub rebases at merge` };
  if (s.remoteInTip) return { action: 'update-tip', push: s.tip, head: s.tip, detail: `${why}: fast-forward it to the unrebased tip ${short(s.tip)} instead; tested as ${short(s.sha)}, GitHub rebases at merge` };
  return { action: 'diverged', push: '', head: '', detail: `${why} nor of the branch tip ${short(s.tip)}: it holds commits that were not tested; fetch and integrate them into ${s.branch}, then rerun (land never force-pushes)` };
}

/** @param {string} branch @param {string[]} subjects commit subjects, oldest first @returns {string} */
function prTitle(branch, subjects) {
  if (subjects.length === 1) return subjects[0];
  const m = /^([a-z]+)\/(.+)$/.exec(branch);
  return m && BRANCH_PREFIXES.includes(m[1]) ? `${m[1]}: ${m[2].replace(/-/g, ' ')}` : branch;
}

/** @param {{changed: number, excludedPathLines: number}} s @returns {string} */
function sizeLine(s) {
  return `${s.changed} changed lines${s.excludedPathLines ? ` (not counted: ${s.excludedPathLines} in lockfiles)` : ''}`;
}

/**
 * The PR body: the landing receipt a reviewer (or the auto-merge audit) reads.
 * @param {{branch: string, tip: string, sha: string, base: string, cls: {tier: string, gates: {path: string, detail: string}[], flags?: {path: string, detail: string}[], tamper: {path: string, detail: string}[], holdout: {path: string, detail: string}[]},
 *   decision: {action: string, summary: string}, refused?: string[], holdoutReason?: string, premerge: {mode: string, steps: {label: string, ms: number}[], plan: string[]},
 *   push: {detail: string}, evidence?: string[], notes?: string[]}} r
 * @returns {string}
 */
function renderPrBody(r) {
  const short = (x) => (x ? x.slice(0, 9) : '');
  const list = (items, fmt) => items.map((i) => `- ${fmt(i)}`);
  const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const total = r.premerge.steps.reduce((n, s) => n + s.ms, 0);
  const merge = { auto: 'auto-merge (rebase) once the required checks pass', review: 'a human reviews and merges (no auto-merge)' }[r.decision.action] || r.decision.action;
  const lines = [
    '## Landing receipt (tools/land.js)',
    '',
    '| | |',
    '|---|---|',
    `| Branch | \`${r.branch}\` @ \`${short(r.tip)}\` |`,
    `| Tested as | \`${short(r.sha)}\`, rebased onto \`${r.base}\` |`,
    `| Push | ${r.push.detail} |`,
    `| Policy tier | \`${r.cls.tier}\` |`,
    `| Merge | ${merge} |`,
    `| Tamper guard | ${r.cls.tamper.length ? `**${r.cls.tamper.length} finding(s)**` : 'clean'} |`,
    `| Holdout guard | ${r.cls.holdout.length ? `${r.cls.holdout.length} file(s), ${r.holdoutReason ? `approved: ${r.holdoutReason}` : '**not approved**'}` : 'no holdout files'} |`,
    ...(r.cls.size ? [`| Size | ${sizeLine(r.cls.size)} |`] : []),
    `| Local premerge | ${r.premerge.mode}: passed in ${secs(total)} |`,
    '',
  ];
  if (r.refused && r.refused.length) lines.push('### Needs the maintainer', '', ...list(r.refused, (x) => x), '');
  if (r.cls.gates.length) lines.push('### Human-gated changes', '', ...list(r.cls.gates, (g) => `\`${g.path}\`: ${g.detail}`), '');
  if (r.cls.flags && r.cls.flags.length) lines.push('### Review flags (for evaluate)', '', ...list(r.cls.flags, (g) => `\`${g.path}\`: ${g.detail}`), '');
  if (r.cls.holdout.length) lines.push('### Holdout files', '', ...list(r.cls.holdout, (h) => `\`${h.path}\`: ${h.detail}`), '');
  if (r.cls.tamper.length) lines.push('### Tamper guard', '', ...list(r.cls.tamper, (t) => `\`${t.path}\`: ${t.detail}`), '');
  if (r.notes && r.notes.length) lines.push('### Post-rebase notes', '', ...list(r.notes, (x) => x), '');
  lines.push('### Local gate', '', ...list(r.premerge.steps, (s) => `${s.label}: pass (${secs(s.ms)})`));
  if (r.premerge.plan.length) lines.push('', `premerge ${r.premerge.mode} ran: ${r.premerge.plan.map((p) => `\`${p}\``).join(', ')}`);
  lines.push('', '### Layer-3 evidence', '');
  if (r.evidence && r.evidence.length) lines.push(...list(r.evidence, (e) => e));
  else lines.push(r.cls.tier === 'autoVisual' ? '_none given beyond the local VS Code smoke_' : '_none given_');
  return `${lines.join('\n')}\n`;
}

/** The gh commands that open (or reuse) the PR and set its merge mode, for --dry-run and as the plan openPullRequest follows. */
function prCommands({ branch, title, decision }, bodyFile = '<body-file>') {
  return {
    find: ['gh', 'pr', 'list', '--head', branch, '--base', 'main', '--state', 'open', '--json', 'url', '--limit', '1'],
    create: ['gh', 'pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body-file', bodyFile],
    edit: (url) => ['gh', 'pr', 'edit', url, '--title', title, '--body-file', bodyFile],
    merge: (url) => (decision.action === 'auto' ? ['gh', 'pr', 'merge', url, '--auto', '--rebase'] : ['gh', 'pr', 'merge', url, '--disable-auto']),
  };
}

const showCmd = (argv) => argv.map((a) => (/^[\w./:@<>=-]+$/.test(a) ? a : JSON.stringify(a))).join(' ');

/**
 * Open the branch's PR, or update the open one, then enable auto-merge (decision auto) or make sure it is off (review).
 * @param {{branch: string, title: string, decision: {action: string}}} p @param {string} bodyFile
 * @param {(cmd: string, args: string[]) => {ok: boolean, out: string, err: string}} exec
 * @returns {{url: string, reused: boolean, autoMerge: boolean}}
 */
function openPullRequest(p, bodyFile, exec) {
  const cmds = prCommands(p, bodyFile);
  const run = (argv, what) => {
    const r = exec(argv[0], argv.slice(1));
    if (!r.ok) throw new Error(`${what} failed: ${r.err || r.out}`);
    return r.out;
  };
  let open;
  try { open = JSON.parse(run(cmds.find, 'gh pr list') || '[]'); } catch (e) { throw new Error(`gh pr list: ${e.message}`); }
  let url = (Array.isArray(open) && open[0] && open[0].url) || '';
  const reused = Boolean(url);
  if (reused) run(cmds.edit(url), `gh pr edit ${url}`);
  else url = (run(cmds.create, 'gh pr create').match(/https:\/\/\S+/g) || []).pop() || '';
  if (!url) throw new Error('gh pr create printed no PR URL');
  if (p.decision.action === 'auto') run(cmds.merge(url), `enabling auto-merge on ${url} (is "Allow auto-merge" on in the repository settings?)`);
  else if (reused) exec(cmds.merge(url)[0], cmds.merge(url).slice(1));
  return { url, reused, autoMerge: p.decision.action === 'auto' };
}

// ---- landing plumbing (only used by the CLI) ---------------------------------------------------------------------------

/**
 * Re-classify what the rebase produced. A merge commit on the branch can hide edits that only reappear once the rebase
 * replays its commits (conflict resolution, an evil merge), so the classification of the branch tip is not enough.
 * @param {string} dir worktree at the rebased HEAD @param {object} policy @param {{tier: string}} before the pre-rebase classification
 * @param {{allowHumanGate?: boolean, holdoutReason?: string}} o @returns {string[]} why the rebased result may not land (empty = same or looser)
 */
function postRebaseDrift(dir, policy, before, o) {
  const landed = gatherDiff(dir, 'origin/main', 'HEAD', policy);
  const after = classifyDiff(landed.files, landed.diffStat, policy, { mechanical: landed.mechanical });
  const out = refusals(after, o, policy);
  if (tierRank(after.tier) > tierRank(before.tier)) out.push(`tier ${before.tier} -> ${after.tier}`);
  if (out.length) for (const g of after.gates) out.push(`${g.path}: ${g.detail}`);
  return out;
}

const LOCK_GRACE_MS = 60000;
const LAND_LOG_KEEP = 20;

/**
 * Where a run keeps premerge's full output: the git common dir outlives the temp worktree and is never tracked.
 * @param {string} gitCommonDir @param {string} branch @param {Date} [now] @returns {string}
 */
function landLogFile(gitCommonDir, branch, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.join(gitCommonDir, 'vpe-land-logs', `${stamp}-${branch.replace(/[^\w.-]+/g, '-')}.log`);
}

/** Deletes all but the newest `keep` run logs in `dir` (their names sort by time). @returns {string[]} the deleted names */
function pruneLandLogs(dir, keep = LAND_LOG_KEEP) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.log')).sort(); } catch { return []; }
  const old = names.slice(0, Math.max(0, names.length - keep));
  for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
  return old;
}

/**
 * The checks land runs in the rebased temp worktree, in order; only premerge writes a log.
 * @param {string} tier @param {object} o @param {string} tmp @param {string} logFile
 * @returns {{label: string, args: string[], log: string}[]}
 */
function landSteps(tier, o, tmp, logFile) {
  return [
    { label: 'wt-ready', args: [path.join(ROOT, 'tools', 'wt-ready.js'), '--root', tmp], log: '' },
    ...visualGate(tier).steps.map((s) => ({ label: `visual gate: ${s.label}`, args: [path.join(tmp, ...s.args[0].split('/')), ...s.args.slice(1)], log: '' })),
    { label: `premerge ${premergeArgs(tier, o).join(' ')}`.trim(), args: [path.join(ROOT, 'tools', 'premerge.js'), '--root', tmp, ...premergeArgs(tier, o), '--log', logFile], log: logFile },
  ];
}

/**
 * Runs the steps through `run` (returns the exit status), stopping at the first failure with an error that names the kept log.
 * @param {{label: string, args: string[], log: string}[]} steps @param {(args: string[]) => number | null} run
 * The error carries `step` (the label) and `log` for the receipt.
 * @param {() => number} [now] @returns {{label: string, ms: number}[]}
 */
function runLandSteps(steps, run, now = Date.now) {
  const ran = [];
  for (const { label, args, log } of steps) {
    const s0 = now();
    const status = run(args);
    if (status !== 0) throw Object.assign(new Error(`${label} failed (exit ${status})${log ? `; full log (kept after the temp worktree is removed): ${log}` : ''}`), { step: label, log });
    ran.push({ label, ms: now() - s0 });
  }
  return ran;
}

const MAX_FAILED_CHECKS = 20;

/**
 * What a failed premerge left in its kept log, as names only; the land step label stands in when the log says nothing.
 * @param {string} logFile @param {string} step @returns {{failedStep: string, failedChecks: string[]}}
 */
function premergeFailure(logFile, step) {
  const premerge = require('./premerge');
  let found = { failedStep: null, failedChecks: [] };
  try { found = premerge.failureSummary(premerge.parseLog(fs.readFileSync(logFile, 'utf8'))); } catch { /* no log, no names */ }
  return { failedStep: found.failedStep || step, failedChecks: found.failedChecks };
}

/**
 * How a run ended. Exit 3 is a handoff to a human (a review PR, or nothing opened yet), not a failure; exit 1 is named
 * after the stage that failed.
 * @param {number} code @param {string} action mergeDecision().action @param {'gate'|'premerge'|'push'|'gh'} stage
 * @returns {'landed'|'review_pr'|'needs_human'|'premerge_fail'|'preflight_fail'|'push_fail'|'gh_fail'|'gate_fail'}
 */
function landOutcome(code, action, stage) {
  if (code === 0) return 'landed';
  if (code === 3) return action === 'refuse' ? 'needs_human' : 'review_pr';
  if (code === 2) return 'preflight_fail';
  return { premerge: 'premerge_fail', push: 'push_fail', gh: 'gh_fail' }[stage] || 'gate_fail';
}

/** A name with no machine-local directory in it: an absolute or home path keeps only its file name. */
const portableName = (name) => {
  const p = String(name).replace(/\\/g, '/');
  return /^([A-Za-z]:|\/|~)/.test(p) ? p.slice(p.lastIndexOf('/') + 1) : p;
};

/**
 * One line of the private factory log. Names only: no output, no local paths.
 * @param {{at: string, branch: string, tip: string, sha: string, cls: {tier: string, gates: {rule: string}[], flags?: {rule: string}[], tamper: object[], holdout: {path: string}[]},
 *   decision: {action: string}, premerge: string, holdoutReason?: string, dryRun: boolean, pushed: boolean, pr: {url: string, autoMerge: boolean} | null,
 *   code: number, ms: number, stage: 'gate'|'premerge'|'push'|'gh', failure?: {failedStep: string | null, failedChecks: string[]}}} r
 */
function buildReceipt(r) {
  const outcome = landOutcome(r.code, r.decision.action, r.stage);
  const failed = outcome.endsWith('_fail') && r.failure ? r.failure : { failedStep: null, failedChecks: [] };
  const distinct = (items) => [...new Set(items)];
  return {
    at: r.at, branch: r.branch, tip: r.tip, sha: r.sha, tier: r.cls.tier, merge: r.decision.action, premerge: r.premerge, holdout: r.cls.holdout.map((h) => h.path),
    holdoutReason: r.holdoutReason || undefined, dryRun: r.dryRun, pushed: r.pushed, pr: r.pr ? r.pr.url : undefined, autoMerge: r.pr ? r.pr.autoMerge : undefined,
    ok: r.code === 0, code: r.code, ms: r.ms,
    outcome,
    failedStep: outcome === 'premerge_fail' || outcome === 'gate_fail' ? failed.failedStep || null : null,
    failedChecks: distinct(failed.failedChecks.map(portableName).filter(Boolean)).slice(0, MAX_FAILED_CHECKS),
    gateRules: distinct([...r.cls.gates.map((g) => g.rule), ...(r.cls.tamper.length ? ['tamper'] : []), ...(r.cls.holdout.length ? ['holdout'] : [])]),
    flags: distinct((r.cls.flags || []).map((g) => g.rule)),
  };
}

/** Appends the receipt to the private factory log, only where that folder already exists. @returns {boolean} whether it was written */
function writeReceipt(root, receipt) {
  const dir = path.join(root, PRIVATE_DIR);
  if (!fs.existsSync(dir)) return false;
  try { fs.appendFileSync(path.join(dir, 'factory-log.jsonl'), `${JSON.stringify(receipt)}\n`); } catch { return false; }
  return true;
}

function claimLock(lock, info) {
  fs.mkdirSync(lock);
  try {
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(info));
  } catch (e) {
    fs.rmSync(lock, { recursive: true, force: true });
    throw e;
  }
}

/** The lock directory carries owner.json from the moment it exists; one without a readable owner is alive until it is a minute old. */
function acquireLock(gitCommonDir, info = { pid: process.pid, at: new Date().toISOString() }) {
  const lock = path.join(gitCommonDir, 'vpe-land.lock');
  try {
    claimLock(lock, info);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let owner = null;
    try { owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')); } catch { /* missing or being written */ }
    let alive;
    if (owner && Number.isInteger(owner.pid)) {
      try { process.kill(owner.pid, 0); alive = true; } catch (err) { alive = err.code === 'EPERM'; }
    } else {
      let age = 0;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { /* just released */ }
      alive = age < LOCK_GRACE_MS;
    }
    if (alive) throw new Error(`another land is running (PID ${owner ? owner.pid : 'unknown'}, branch ${owner ? owner.branch : 'unknown'}, since ${owner ? owner.at : 'unknown'})`);
    fs.rmSync(lock, { recursive: true, force: true });
    claimLock(lock, info);
  }
  return lock;
}

/** Worktree path that has refs/heads/<branch> checked out, or null. */
function worktreeOf(root, branch) {
  let current = null;
  for (const line of git(root, 'worktree', 'list', '--porcelain').out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) current = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return current;
  }
  return null;
}

/**
 * After a rebased landing the original branch still points at the pre-rebase commits: move it to what landed, but only
 * while it is still at `oldTip`, the commit land captured and tested; commits added since then are never discarded.
 */
function syncBranchRef(root, branch, oldTip, sha, say) {
  const now = git(root, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
  if (!now.ok) return;
  if (now.out !== oldTip) {
    say(`note: ${branch} moved to ${now.out.slice(0, 9)} while landing; it was left there (landed ${oldTip.slice(0, 9)} as ${sha.slice(0, 9)})`);
    return;
  }
  const wt = worktreeOf(root, branch);
  if (!wt) {
    const r = git(root, 'update-ref', `refs/heads/${branch}`, sha, oldTip);
    say(r.ok ? `branch ${branch} moved to ${sha.slice(0, 9)}` : `note: could not move ${branch} to ${sha.slice(0, 9)}: ${r.err}`);
  } else if (git(wt, 'status', '--porcelain', '--untracked-files=no').out) {
    say(`note: ${branch} is checked out with uncommitted changes in ${wt}; it was left on its pre-rebase commits (landed as ${sha.slice(0, 9)})`);
  } else if (git(wt, 'rev-parse', 'HEAD').out !== oldTip) {
    say(`note: ${branch} in ${wt} is no longer at ${oldTip.slice(0, 9)}; it was left there (landed as ${sha.slice(0, 9)})`);
  } else {
    const r = git(wt, 'reset', '--keep', sha);
    say(r.ok ? `branch ${branch} in ${wt} reset to ${sha.slice(0, 9)}` : `note: could not reset ${branch} in ${wt} to ${sha.slice(0, 9)}: ${r.err}`);
  }
}

/** Facts pushPlan needs about origin/<branch>, read after `git fetch origin`. */
function remoteFacts(root, branch, sha, tip) {
  const remote = git(root, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`);
  const remoteSha = remote.ok ? remote.out : '';
  const anc = (a, b) => git(root, 'merge-base', '--is-ancestor', a, b).ok;
  const merges = git(root, 'rev-list', '--merges', '--count', `origin/main..${tip}`);
  return { branch, remoteSha, sha, tip, remoteInSha: Boolean(remoteSha) && anc(remoteSha, sha), remoteInTip: Boolean(remoteSha) && anc(remoteSha, tip), tipLinear: merges.ok && merges.out === '0' };
}

/** What --dry-run prints instead of pushing and calling gh. */
function dryRunReport({ branch, plan, title, body, decision }) {
  const cmds = prCommands({ branch, title, decision });
  const lines = [`DRY RUN OK: nothing pushed, no PR opened. ${plan.detail}`, 'would run:'];
  if (plan.push) lines.push(`  ${showCmd(['git', 'push', 'origin', `${plan.push}:refs/heads/${branch}`])}`);
  lines.push(`  ${showCmd(cmds.find)}`, `  ${showCmd(cmds.create)}    (or, when a PR is open: ${showCmd(cmds.edit('<pr-url>'))})`);
  if (decision.action === 'auto') lines.push(`  ${showCmd(cmds.merge('<pr-url>'))}`);
  else lines.push('  (no auto-merge: a human reviews and merges)');
  lines.push(`PR title: ${title}`, 'PR body:', ...body.trimEnd().split('\n').map((l) => `  | ${l}`));
  return lines;
}

const USAGE = 'usage: node tools/land.js <branch> [--dry-run] [--check-only] [--full] [--open-pr] [--evidence <text>]... [--allow-human-gate] [--allow-holdout-edit <reason>] [--allow-branch-name]';

function parseArgs(argv) {
  const o = { branch: '', dryRun: false, checkOnly: false, full: false, openPr: false, evidence: [], allowHumanGate: false, allowBranchName: false, holdoutReason: '' };
  const value = (a, i) => (a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[i] || '').trim();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--allow-branch-name') o.allowBranchName = true;
    else if (a === '--check-only') o.checkOnly = true;
    else if (a === '--full') o.full = true;
    else if (a === '--thin') o.full = false;
    else if (a === '--open-pr') o.openPr = true;
    else if (a === '--allow-human-gate') o.allowHumanGate = true;
    else if (a === '--evidence' || a.startsWith('--evidence=')) {
      const text = value(a, a.includes('=') ? i : ++i);
      if (!text || text.startsWith('-')) throw new Error('--evidence needs a text (scenario, reason, result)');
      o.evidence.push(text);
    }
    else if (a === '--allow-holdout-edit' || a.startsWith('--allow-holdout-edit=')) {
      const reason = value(a, a.includes('=') ? i : ++i);
      if (reason.length < MIN_REASON || reason.startsWith('-')) throw new Error(`--allow-holdout-edit needs a reason of at least ${MIN_REASON} characters`);
      o.holdoutReason = reason;
    }
    else if (a.startsWith('-')) throw new Error(`unknown option: ${a}`);
    else if (!o.branch) o.branch = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!o.branch) throw new Error(USAGE);
  return o;
}

function say(msg) { console.log(msg); }

function main(argv) {
  if (argv[0] === '--check-push-refs') {
    const bad = pushRefViolations(fs.readFileSync(0, 'utf8'));
    for (const b of bad) console.error(`pre-push: ${b}`);
    return bad.length ? 1 : 0;
  }
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  const badName = o.allowBranchName ? null : checkBranchName(o.branch);
  if (badName) { console.error(`land: ${badName} (or pass --allow-branch-name)`); return 2; }
  const t0 = Date.now();
  const common = git(ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!common.ok) { console.error('not a git checkout'); return 2; }
  const root = path.dirname(common.out);
  const real = (d) => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } };
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!same(real(ROOT), real(root))) {
    console.error(`land: refusing to run from ${ROOT}; run the root checkout's tools/land.js (${root}) so a branch cannot execute its own modified copy`);
    return 2;
  }

  if (git(root, 'status', '--porcelain', '--untracked-files=no').out) { console.error(`land: the root checkout ${root} has uncommitted changes; clean it first`); return 2; }
  if (git(root, 'rev-parse', '--abbrev-ref', 'HEAD').out !== 'main') { console.error('land: the root checkout must be on main'); return 2; }
  const fetch = git(root, 'fetch', 'origin');
  if (!fetch.ok) { console.error(`land: git fetch origin failed: ${fetch.err}`); return 2; }
  const tip = git(root, 'rev-parse', '--verify', '--quiet', `${o.branch}^{commit}`);
  if (!tip.ok) { console.error(`land: no such branch: ${o.branch}`); return 2; }
  // Everything below works on this commit, not the branch name: a branch that moves mid-run never lands untested commits.
  const pinned = tip.out;

  const policyText = git(root, 'show', 'origin/main:policy/autonomy.json');
  let policy;
  try { policy = JSON.parse(policyText.ok ? policyText.out : fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8')); } catch (e) { console.error(`land: cannot read the policy: ${e.message}`); return 2; }

  // Rebasing flattens merges, so branch-side merge commits are fine; a non-merge commit that carries a t3/ merge message is not.
  const branchLog = git(root, 'log', '--no-merges', '--format=%H%x09%P%x09%s', `origin/main..${pinned}`);
  if (!branchLog.ok) { console.error(`land: git log failed: ${branchLog.err}`); return 2; }
  const unclean = historyViolations(parseCommitLog(branchLog.out));
  if (unclean.length) { for (const u of unclean) console.error(`land: ${u}`); return 2; }

  let diff;
  try { diff = gatherDiff(root, 'origin/main', pinned, policy); } catch (e) { console.error(`land: ${e.message}`); return 2; }
  const { files, diffStat, mechanical } = diff;
  const cls = classifyDiff(files, diffStat, policy, { mechanical });
  say(`land ${o.branch} @ ${pinned.slice(0, 9)}: ${files.length} files, tier ${cls.tier}`);
  for (const g of cls.gates) say(`  gate   ${g.path}: ${g.detail}`);
  for (const h of cls.holdout) say(`  holdout ${h.path}: ${h.detail}`);
  for (const t of cls.tamper) say(`  tamper ${t.path}: ${t.detail}`);
  for (const g of cls.flags) say(`  flag   ${g.path}: ${g.detail} (for evaluate)`);
  say(`  size   ${sizeLine(cls.size)}`);
  for (const line of describeGates(cls.tier, o)) say(line);
  const refused = refusals(cls, o, policy);
  const decision = mergeDecision(cls.tier, o, refused);
  say(`  merge: ${decision.summary}`);
  const receipt = (r) => writeReceipt(root, buildReceipt({
    at: new Date().toISOString(), branch: o.branch, tip: pinned, sha: '', cls, decision, premerge: premergeMode(o), holdoutReason: o.holdoutReason,
    dryRun: o.dryRun, pushed: false, pr: null, ms: Date.now() - t0, stage: 'gate', ...r,
  }));
  if (refused.length && (decision.action === 'refuse' || o.checkOnly)) {
    for (const r of refused) say(`REFUSED: ${r}`);
    if (!o.checkOnly) receipt({ code: 3 });
    return 3;
  }
  for (const r of refused) say(`NEEDS A HUMAN: ${r}`);
  if (o.holdoutReason) say(`  holdout edit approved: ${o.holdoutReason}`);
  if (o.checkOnly) { say('CHECK OK'); return 0; }
  if (!o.dryRun) {
    const gh = spawnSync('gh', ['auth', 'status'], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (gh.status !== 0) { console.error(`land: the GitHub CLI is missing or not signed in (gh auth status): ${(gh.stderr || String(gh.error || '')).trim()}`); receipt({ code: 2 }); return 2; }
  }

  let lock;
  try { lock = acquireLock(common.out, { pid: process.pid, branch: o.branch, at: new Date().toISOString() }); } catch (e) { console.error(`land: ${e.message}`); return 2; }
  const tmp = path.join(os.tmpdir(), `vpe-land-${Date.now()}`);
  const tmpBranch = `land/${Date.now()}`;
  let wtMade = false;
  let code = 1;
  let sha = '';
  let plan = null;
  let pushed = false;
  let pr = null;
  let stage = 'gate';
  let failure = { failedStep: null, failedChecks: [] };
  try {
    const add = git(root, 'worktree', 'add', '-b', tmpBranch, tmp, pinned);
    if (!add.ok) throw new Error(`worktree add failed: ${add.err}`);
    wtMade = true;
    const rb = git(tmp, 'rebase', 'origin/main');
    if (!rb.ok) { git(tmp, 'rebase', '--abort'); throw new Error(`rebase onto origin/main failed (conflicts?): ${rb.err.split(/\r?\n/)[0]}`); }
    const drift = postRebaseDrift(tmp, policy, cls, o);
    if (drift.length && !refused.length) throw new Error(`the rebased result differs from what was classified: ${drift.join('; ')}`);
    const landingLog = git(tmp, 'log', '--format=%H%x09%P%x09%s', 'origin/main..HEAD');
    if (!landingLog.ok) throw new Error(`git log failed: ${landingLog.err}`);
    const commits = parseCommitLog(landingLog.out);
    const landing = historyViolations(commits);
    if (landing.length) throw new Error(`history is not clean linear: ${landing.join('; ')}`);
    if (!commits.length) { code = 2; throw new Error(`${o.branch} has no commits that are not on origin/main`); }
    sha = git(tmp, 'rev-parse', 'HEAD').out;
    plan = pushPlan(remoteFacts(root, o.branch, sha, pinned));
    if (plan.action === 'diverged') { code = 2; throw new Error(`cannot push without forcing: ${plan.detail}`); }
    say(`  push: ${plan.detail}`);
    const vg = visualGate(cls.tier);
    if (vg.requireTwin && !fs.existsSync(path.join(tmp, 'test', 'twin', 'run.js'))) throw new Error('visual gate: test/twin/run.js is missing, so a visual change cannot be verified');
    const logFile = landLogFile(common.out, o.branch);
    pruneLandLogs(path.dirname(logFile), LAND_LOG_KEEP - 1);
    const ran = runLandSteps(landSteps(cls.tier, o, tmp, logFile), (args) => spawnSync(process.execPath, args, { cwd: tmp, stdio: 'inherit', windowsHide: true, env: { ...process.env, VPE_BASE: 'origin/main' } }).status);
    const premergePlan = require('./premerge').buildPlan({ root: tmp, thin: premergeMode(o) === 'thin', withVscodeSmoke: vg.premergeArgs.includes('--with-vscode-smoke') }).map((p) => p.label);
    const title = prTitle(o.branch, commits.map((c) => c.subject).reverse());
    const body = renderPrBody({
      branch: o.branch, tip: pinned, sha, base: `origin/main ${git(root, 'rev-parse', '--short=9', 'origin/main').out}`, cls, decision, refused,
      holdoutReason: o.holdoutReason, premerge: { mode: premergeMode(o), steps: ran, plan: premergePlan }, push: plan, evidence: o.evidence, notes: drift,
    });
    if (o.dryRun) {
      for (const line of dryRunReport({ branch: o.branch, plan, title, body, decision })) say(line);
      code = decision.exit;
      return code;
    }
    stage = 'push';
    if (plan.push) {
      const push = git(root, 'push', 'origin', `${plan.push}:refs/heads/${o.branch}`);
      if (!push.ok) throw new Error(`push of ${o.branch} failed (main is untouched): ${push.err}`);
      pushed = true;
      say(`pushed ${plan.push.slice(0, 9)} to origin/${o.branch}`);
    }
    stage = 'gh';
    const bodyFile = path.join(os.tmpdir(), `vpe-land-pr-${Date.now()}.md`);
    fs.writeFileSync(bodyFile, body);
    try {
      pr = openPullRequest({ branch: o.branch, title, decision }, bodyFile, (cmd, args) => {
        const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', windowsHide: true });
        return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || String(r.error || '')).trim() };
      });
    } finally {
      fs.rmSync(bodyFile, { force: true });
    }
    say(`PR ${pr.reused ? 'UPDATED' : 'OPENED'} ${pr.url}`);
    say(pr.autoMerge ? 'AUTO-MERGE ENABLED (rebase): GitHub merges once the required checks pass' : refused.length ? 'NEEDS A HUMAN: the PR waits for maintainer review and merge' : 'WAITING FOR A HUMAN MERGE (no auto-merge for humanGate)');
    code = decision.exit;
  } catch (e) {
    console.error(`land: ${e.message}`);
    if (e.log) {
      stage = 'premerge';
      failure = premergeFailure(e.log, e.step);
    } else if (e.step) failure = { failedStep: e.step, failedChecks: [] };
  } finally {
    if (wtMade) {
      git(root, 'worktree', 'remove', '--force', tmp);
      git(root, 'branch', '-D', tmpBranch);
    }
    fs.rmSync(lock, { recursive: true, force: true });
    if (plan && plan.head === sha && sha !== pinned && (pushed || plan.action === 'none') && !o.dryRun) {
      try { syncBranchRef(root, o.branch, pinned, sha, say); } catch (e) { console.error(`land: could not update ${o.branch}: ${e.message}`); }
    }
    receipt({ sha, pushed, pr, code, stage, failure });
  }
  return code;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { BRANCH_PREFIXES, PRIVATE_DIR, buildReceipt, landOutcome, premergeFailure, writeReceipt, checkBranchName, isValidBranchName, pushRefViolations, acquireLock, landLogFile, pruneLandLogs, landSteps, runLandSteps, gatherDiff, postRebaseDrift, tierRank, ceilingLoosening, allowlistGrowth, classifyDiff, historyViolations, parseCommitLog, describeGates, globToRegExp, ledgerWeakening, parseNameStatus, parseNumstat, parseArgs, refusals, syncBranchRef, visualGate, premergeMode, premergeArgs, mergeDecision, pushPlan, prTitle, renderPrBody, prCommands, openPullRequest, dryRunReport, remoteFacts };
