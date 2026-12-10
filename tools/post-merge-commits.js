#!/usr/bin/env node
'use strict';
// Commits added to a branch after its pull request merged reach main never: GitHub freezes a merged PR's headRefOid,
// and squash or rebase merges copy commits, so nothing points at the later ones. This makes them loud.
//   node tools/post-merge-commits.js                    fetch, then list local and origin branches with commits after their PR merged (exit 1 when any)
//   node tools/post-merge-commits.js --no-fetch         the same scan against the refs as they are
//   node tools/post-merge-commits.js --check-push-refs  pre-push: refuse a push that continues the merged head of a branch's PR when none is open (gh missing: warn, allow)
// A same-named branch that does not contain the merged head (a new branch reusing the name, another fork's PR) is not "after the merge".

const { spawnSync } = require('node:child_process');

const PR_FIELDS = 'number,state,headRefName,headRefOid,mergedAt,url';
const SCAN_LIMIT = 200;
const GH_TIMEOUT_MS = 15000;
const OVERRIDE_ENV = 'VPE_ALLOW_POST_MERGE_PUSH';

// checkJs: start
/**
 * @typedef {{number: number, state: string, headRefName: string, headRefOid: string, mergedAt: string|null, url: string}} PullRequest
 * @typedef {{ok: boolean, out: string, err: string}} ExecResult
 * @typedef {(cmd: string, args: string[]) => ExecResult} Exec
 * @typedef {{branch: string, sha: string}} PushedBranch
 * @typedef {{sha: string, subject: string}} Commit
 * @typedef {{branch: string, ref: string, tip: string, pr: PullRequest, commits: Commit[]}} Finding
 */

/**
 * Pre-push stdin ("<localRef> <localSha> <remoteRef> <remoteSha>" per line): the branches a push creates or moves.
 * Tags, deletions and pushes that leave the remote where it is are left out.
 * @param {string} stdin @returns {PushedBranch[]}
 */
function pushedBranches(stdin) {
  /** @type {PushedBranch[]} */
  const out = [];
  for (const line of String(stdin).split(/\r?\n/)) {
    const [, sha = '', remoteRef = '', remoteSha = ''] = line.trim().split(/\s+/);
    if (!remoteRef.startsWith('refs/heads/') || /^0*$/.test(sha) || sha === remoteSha) continue;
    out.push({ branch: remoteRef.slice('refs/heads/'.length), sha });
  }
  return out;
}

/**
 * The most recently merged PR of a branch, unless the branch also has an open PR (new commits then have a home).
 * @param {PullRequest[]} prs @param {string} branch @returns {PullRequest|null}
 */
function mergedWithoutOpen(prs, branch) {
  const own = prs.filter((p) => p.headRefName === branch);
  if (own.some((p) => p.state === 'OPEN')) return null;
  const merged = own.filter((p) => p.state === 'MERGED' && p.mergedAt);
  merged.sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)));
  return merged[0] || null;
}

/** @param {string} sha */
const short = (sha) => sha.slice(0, 9);

/**
 * True only when `git merge-base --is-ancestor` exits 0; 1 (unrelated) and 128 (merged head not in this clone) are false.
 * @param {Exec} exec @param {string} mergedHead @param {string} tip
 */
function continuesMergedHead(exec, mergedHead, tip) {
  return mergedHead !== tip && exec('git', ['merge-base', '--is-ancestor', mergedHead, tip]).ok;
}

/**
 * @param {PushedBranch} push @param {PullRequest[]} prs every PR whose head is named push.branch
 * @param {Exec} exec
 * @returns {string|null} why the push is refused (null = allowed)
 */
function pushRefusal(push, prs, exec) {
  const pr = mergedWithoutOpen(prs, push.branch);
  if (!pr || !continuesMergedHead(exec, pr.headRefOid, push.sha)) return null;
  return [
    `${push.branch}: PR #${pr.number} merged at ${pr.mergedAt} with head ${short(pr.headRefOid)}; pushing ${short(push.sha)} adds commits no pull request will ever merge (${pr.url}).`,
    `  Move them to a new branch from main and land that: git switch -c fix/<topic> origin/main && git cherry-pick ${short(pr.headRefOid)}..${short(push.sha)}`,
  ].join('\n');
}

/** @param {string} text @returns {PullRequest[]} */
function parsePrs(text) {
  const list = JSON.parse(text || '[]');
  if (!Array.isArray(list)) throw new Error('gh pr list did not return a JSON array');
  return list;
}

/**
 * @param {string} stdin pre-push stdin @param {Exec} exec
 * @returns {{refusals: string[], warnings: string[]}}
 */
function checkPushRefs(stdin, exec) {
  /** @type {string[]} */
  const refusals = [];
  /** @type {string[]} */
  const warnings = [];
  for (const push of pushedBranches(stdin)) {
    if (push.branch === 'main') continue;
    const r = exec('gh', ['pr', 'list', '--head', push.branch, '--state', 'all', '--json', PR_FIELDS, '--limit', '30']);
    let prs;
    try {
      if (!r.ok) throw new Error(r.err || 'gh failed');
      prs = parsePrs(r.out);
    } catch (e) {
      warnings.push(`${push.branch}: could not ask GitHub whether its PR already merged (${e instanceof Error ? e.message : e}); pushing anyway. Check later: node tools/post-merge-commits.js`);
      continue;
    }
    const why = pushRefusal(push, prs, exec);
    if (why) refusals.push(why);
  }
  return { refusals, warnings };
}

/**
 * @param {Exec} exec @param {string} tip @param {PullRequest} pr @param {string} base e.g. origin/main
 * @returns {Commit[]} commits on tip after the merged head whose change main does not already hold
 */
function commitsAfterMerge(exec, tip, pr, base) {
  if (!continuesMergedHead(exec, pr.headRefOid, tip)) return [];
  // --cherry-pick drops single commits main already picked; the merge-tree check below only clears the branch as a whole.
  const log = exec('git', ['log', '--no-merges', '--cherry-pick', '--right-only', '--format=%H%x09%s', `${base}...${tip}`, `^${pr.headRefOid}`]);
  if (!log.ok) throw new Error(`git log ${base}...${short(tip)}: ${log.err}`);
  if (!log.out) return [];
  // A squash elsewhere hides the same change from --cherry-pick; merging the branch into base then changes nothing.
  const mergedTree = exec('git', ['merge-tree', '--write-tree', `--merge-base=${pr.headRefOid}`, base, tip]);
  const baseTree = exec('git', ['rev-parse', `${base}^{tree}`]);
  if (mergedTree.ok && baseTree.ok && mergedTree.out.split(/\r?\n/)[0] === baseTree.out) return [];
  return log.out.split(/\r?\n/).filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
  });
}

/**
 * Every local and remote-tracking branch whose tip carries commits after its PR merged.
 * @param {{exec: Exec, remote?: string, base?: string, limit?: number}} o
 * @returns {Finding[]}
 */
function scan({ exec, remote = 'origin', base = 'main', limit = SCAN_LIMIT }) {
  const r = exec('gh', ['pr', 'list', '--state', 'all', '--json', PR_FIELDS, '--limit', String(limit)]);
  if (!r.ok) throw new Error(`gh pr list failed: ${r.err}`);
  const prs = parsePrs(r.out);
  /** @type {Finding[]} */
  const findings = [];
  const branches = [...new Set(prs.map((p) => p.headRefName))].sort();
  for (const branch of branches) {
    const pr = mergedWithoutOpen(prs, branch);
    if (!pr) continue;
    const seen = new Set();
    for (const ref of [`refs/heads/${branch}`, `refs/remotes/${remote}/${branch}`]) {
      const tip = exec('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      if (!tip.ok || seen.has(tip.out)) continue;
      seen.add(tip.out);
      const commits = commitsAfterMerge(exec, tip.out, pr, `refs/remotes/${remote}/${base}`);
      if (commits.length) findings.push({ branch, ref, tip: tip.out, pr, commits });
    }
  }
  return findings;
}

/** @param {Finding} f @returns {string} */
function formatFinding(f) {
  const n = f.commits.length;
  return [
    `${f.ref}: ${n} commit${n === 1 ? '' : 's'} after PR #${f.pr.number} merged at ${f.pr.mergedAt} (merged head ${short(f.pr.headRefOid)}, tip ${short(f.tip)}; ${f.pr.url})`,
    ...f.commits.map((c) => `  ${short(c.sha)} ${c.subject}`),
    `  Land them from a new branch (git switch -c fix/<topic> origin/main && git cherry-pick ${short(f.pr.headRefOid)}..${short(f.tip)}), or delete the branch if they are obsolete.`,
  ].join('\n');
}
// checkJs: end

/** @param {string} [cwd] @returns {Exec} */
function createExec(cwd = process.cwd()) {
  return (cmd, args) => {
    const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: GH_TIMEOUT_MS });
    return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || r.error || '').trim() };
  };
}

/**
 * @param {string[]} argv
 * @param {{exec?: Exec, readStdin?: () => string, log?: (s: string) => void, error?: (s: string) => void, env?: Record<string, string|undefined>}} [io]
 * @returns {number} exit code
 */
function main(argv, io = {}) {
  const exec = io.exec || createExec();
  const log = io.log || ((s) => process.stdout.write(`${s}\n`));
  const error = io.error || ((s) => process.stderr.write(`${s}\n`));
  if (argv[0] === '--check-push-refs') {
    const read = io.readStdin || (() => require('node:fs').readFileSync(0, 'utf8'));
    const { refusals, warnings } = checkPushRefs(read(), exec);
    const allowed = (io.env || process.env)[OVERRIDE_ENV] === '1';
    for (const w of warnings) error(`pre-push: WARNING ${w}`);
    for (const r of refusals) error(allowed ? `pre-push: WARNING (allowed by ${OVERRIDE_ENV}=1) ${r}` : `pre-push: ${r}`);
    if (!refusals.length || allowed) return 0;
    error(`pre-push: refused. If the commits are meant to be orphaned, push once with ${OVERRIDE_ENV}=1 set (bash: ${OVERRIDE_ENV}=1 git push); Git LFS and the branch-name check still run.`);
    return 1;
  }
  if (!argv.includes('--no-fetch')) {
    const f = exec('git', ['fetch', 'origin', '--prune', '--quiet']);
    if (!f.ok) error(`WARNING git fetch origin failed (${f.err}); scanning the refs as they are`);
  }
  let findings;
  try { findings = scan({ exec }); } catch (e) { error(`post-merge-commits: ${e instanceof Error ? e.message : e}`); return 2; }
  for (const f of findings) log(formatFinding(f));
  log(findings.length ? `${findings.length} branch ref(s) hold commits after their PR merged.` : 'No branch holds commits after its PR merged.');
  return findings.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { pushedBranches, mergedWithoutOpen, continuesMergedHead, pushRefusal, checkPushRefs, commitsAfterMerge, scan, formatFinding, main, createExec };
