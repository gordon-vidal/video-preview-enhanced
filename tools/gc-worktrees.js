#!/usr/bin/env node
'use strict';
// Only the safe forms (`git worktree remove`, `git branch -d`); never force-delete. A squash-merged branch, which
// `git branch -d` refuses, goes through a compare-and-delete `git update-ref -d` once its tip is inside its merged PR's head.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DEFAULT_GRACE_HOURS = 2;
const HOUR_MS = 3600 * 1000;
// `git worktree remove` deletes ignored files without asking; only these regenerable outputs may go with it.
const DISPOSABLE_DIR_NAMES = new Set(['node_modules', 'dist', 'out', 'coverage', '.cache', '.vitest-cache', '.vitest-attachments', '__screenshots__', '__pycache__', '.vscode-test', '.code']);
const DISPOSABLE_PATHS = [/^\.githooks\//, /^src\/.*(\.js|\/)$/, /^test\/media\//, /^build\/libav\/dist_/, /^\.lfs-ids$/, /\.(log|vsix)$/, /(^|\/)(\.DS_Store|Thumbs\.db)$/];

// checkJs: start
/**
 * @typedef {{path: string, head: string, branch: string|null, detached: boolean, bare: boolean,
 *   locked: boolean, prunable: boolean, gitDir?: string|null, operation?: string,
 *   lastActivityMs?: number|null}} Worktree
 * @typedef {{action: 'remove'|'skip', reason: string, prHead?: string}} Decision
 * @typedef {{head: string, mergeCommit: string, base: string}} MergedPr a merged PR's head and merge commit, from gh
 * @typedef {(branch: string, commit: string) => MergedPr|null} PrMerged the merged PR whose head contains commit, or null
 * @typedef {(branch: string) => MergedPr[]|null} PrHeads the merged PRs from branch; null when unknown
 * @typedef {(cwd: string, args: string[]) => {status: number, stdout: string, stderr: string}} GitRunner
 * @typedef {{primary: string, cwd: string, cwdGitDir?: string|null, base: string, baseBranch: string|null,
 *   merged: (commit: string) => boolean, prMerged?: PrMerged, dirty: (wtPath: string) => boolean,
 *   hasSubmodule?: (wtPath: string) => boolean, exists: (wtPath: string) => boolean,
 *   keptIgnored?: (wtPath: string) => string[], platform?: string, graceMs?: number, now?: number}} WorktreeCtx
 * @typedef {{base: string, baseBranch: string|null, merged: (commit: string) => boolean, prMerged?: PrMerged,
 *   keptBranches: Set<string>, graceMs?: number, now?: number, lastActivity?: (name: string) => number|null,
 *   safeDeleteBlocked?: (name: string, commit: string, viaPr: boolean) => string|null}} BranchCtx
 * @typedef {{kind: string, label: string, error: string}} InspectionError
 * @typedef {{path: string, branch: string|null, head: string, action: 'remove'|'skip', reason: string}} PlannedWorktree
 * @typedef {{name: string, commit: string, action: 'remove'|'skip', reason: string, prHead?: string}} PlannedBranch
 * @typedef {{path: string, action: 'remove'|'skip', reason: string}} PlannedOrphan
 * @typedef {{primary: string, base: string, baseCommit: string, worktrees: PlannedWorktree[],
 *   branches: PlannedBranch[], orphans: PlannedOrphan[], errors: InspectionError[]}} Plan
 * @typedef {{kind: 'worktree'|'branch'|'orphan', label: string, ok: boolean, error?: string, tip?: string}} ApplyResult
 */

/**
 * The first entry is always the primary worktree.
 * @param {string} text
 * @returns {Worktree[]}
 */
function parseWorktrees(text) {
  /** @type {string[][]} */
  const blocks = [];
  if (text.includes('\0')) {
    /** @type {string[]} */
    let cur = [];
    for (const token of text.split('\0')) {
      if (token === '') {
        if (cur.length) { blocks.push(cur); cur = []; }
      } else cur.push(token);
    }
    if (cur.length) blocks.push(cur);
  } else {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const lines = block.split(/\r?\n/).filter(Boolean);
      if (lines.length) blocks.push(lines);
    }
  }
  /** @type {Worktree[]} */
  const list = [];
  for (const lines of blocks) {
    /** @type {Worktree|null} */
    let wt = null;
    for (const line of lines) {
      const sp = line.indexOf(' ');
      const key = sp < 0 ? line : line.slice(0, sp);
      if (key === 'worktree') {
        wt = { path: line.slice(sp + 1), head: '', branch: null, detached: false, bare: false, locked: false, prunable: false };
      } else if (!wt) continue;
      else if (key === 'HEAD') wt.head = line.slice(sp + 1);
      else if (key === 'branch') wt.branch = line.slice(sp + 1).replace(/^refs\/heads\//, '');
      else if (key === 'detached') wt.detached = true;
      else if (key === 'bare') wt.bare = true;
      else if (key === 'locked') wt.locked = true;
      else if (key === 'prunable') wt.prunable = true;
    }
    if (wt) list.push(wt);
  }
  return list;
}

/**
 * Case-folded on Windows: git prints C:/x, node C:\x.
 * @param {string} p
 * @param {string} [platform]
 * @returns {string}
 */
function norm(p, platform = path.sep === '\\' ? 'win32' : 'linux') {
  const s = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? s.toLowerCase() : s;
}

/**
 * @param {string} dir
 * @param {string} root
 * @param {string} [platform]
 * @returns {boolean}
 */
function isInside(dir, root, platform) {
  const d = norm(dir, platform);
  const r = norm(root, platform);
  return d === r || d.startsWith(`${r}/`);
}

/**
 * @param {number|null|undefined} lastMs @param {{graceMs?: number, now?: number}} ctx @param {string} what
 * @returns {string|null}
 */
function graceReason(lastMs, ctx, what) {
  if (!ctx.graceMs || typeof lastMs !== 'number' || (ctx.now ?? Date.now()) - lastMs >= ctx.graceMs) return null;
  return `${what} in the last ${ctx.graceMs / HOUR_MS} h (grace period)`;
}

/**
 * How a branch tip reached the base: as an ancestor, or inside the head of a merged (squash or rebase) PR.
 * @param {string|null} branch @param {string} commit @param {{merged: (commit: string) => boolean, prMerged?: PrMerged}} ctx
 * @returns {{pr?: MergedPr}|null}
 */
function mergedVia(branch, commit, ctx) {
  if (ctx.merged(commit)) return {};
  const pr = branch && ctx.prMerged ? ctx.prMerged(branch, commit) : null;
  return pr ? { pr } : null;
}

/** @param {{pr?: MergedPr}} via @param {string} base */
const mergedReason = (via, base) => (via.pr ? `merged as a pull request into ${via.pr.base || base} (head ${via.pr.head.slice(0, 7)})` : `merged into ${base}`);

/** @param {string[]} items @returns {string} */
const listSome = (items) => `${items.slice(0, 3).join(', ')}${items.length > 3 ? ` and ${items.length - 3} more` : ''}`;

/**
 * Cheap, absolute protections come first so git calls run only for candidates.
 * @param {Worktree} wt
 * @param {WorktreeCtx} ctx
 * @returns {Decision}
 */
function classifyWorktree(wt, ctx) {
  const platform = ctx.platform;
  /** @type {(reason: string) => Decision} */
  const skip = (reason) => ({ action: 'skip', reason });
  if (norm(wt.path, platform) === norm(ctx.primary, platform)) return skip('primary worktree');
  if (wt.bare) return skip('bare repository');
  if ((ctx.cwdGitDir && wt.gitDir && norm(wt.gitDir, platform) === norm(ctx.cwdGitDir, platform))
    || isInside(ctx.cwd, wt.path, platform)) {
    return skip('active worktree (current directory)');
  }
  if (wt.branch && ctx.baseBranch && wt.branch === ctx.baseBranch) return skip('base branch');
  if (wt.locked) return skip('locked');
  if (wt.prunable || !ctx.exists(wt.path)) return skip('missing or prunable (run git worktree prune)');
  if (wt.detached || !wt.branch) return skip('detached HEAD');
  if (wt.operation) return skip(`Git operation in progress (${wt.operation})`);
  const grace = graceReason(wt.lastActivityMs, ctx, 'HEAD moved (created, checked out or committed)');
  if (grace) return skip(grace);
  const via = mergedVia(wt.branch, wt.head, ctx);
  if (!via) return skip(`not merged into ${ctx.base}`);
  if (ctx.hasSubmodule && ctx.hasSubmodule(wt.path)) return skip('contains initialized submodule');
  if (ctx.dirty(wt.path)) return skip('has staged, unstaged or untracked changes');
  const kept = ctx.keptIgnored ? ctx.keptIgnored(wt.path) : [];
  if (kept.length) return skip(`holds ignored files that are not build output: ${listSome(kept)}`);
  return { action: 'remove', reason: mergedReason(via, ctx.base) };
}

/**
 * @param {string} name
 * @param {string} commit
 * @param {BranchCtx} ctx
 * @returns {Decision}
 */
function classifyBranch(name, commit, ctx) {
  /** @type {(reason: string) => Decision} */
  const skip = (reason) => ({ action: 'skip', reason });
  if (ctx.baseBranch && name === ctx.baseBranch) return skip('base branch');
  if (ctx.keptBranches.has(name)) return skip('checked out in a worktree that stays');
  const grace = graceReason(ctx.lastActivity ? ctx.lastActivity(name) : null, ctx, 'created or moved');
  if (grace) return skip(grace);
  const via = mergedVia(name, commit, ctx);
  if (!via) return skip(`not merged into ${ctx.base}`);
  const blocked = ctx.safeDeleteBlocked ? ctx.safeDeleteBlocked(name, commit, Boolean(via.pr)) : null;
  if (blocked) return skip(blocked);
  return { action: 'remove', reason: mergedReason(via, ctx.base), ...(via.pr ? { prHead: via.pr.head } : {}) };
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const o = { apply: false, base: 'main', baseExplicit: false, json: false, help: false, graceHours: DEFAULT_GRACE_HOURS, error: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--json') o.json = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--base') {
      o.base = argv[++i] || '';
      o.baseExplicit = true;
      if (!o.base || o.base.startsWith('-')) o.error = '--base needs a ref';
    } else if (a === '--grace-hours') {
      const raw = argv[++i];
      o.graceHours = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
      if (!Number.isFinite(o.graceHours) || o.graceHours < 0) o.error = '--grace-hours needs a number >= 0';
    } else o.error = `unknown argument: ${a}`;
  }
  return o;
}

const HELP = `Usage: node tools/gc-worktrees.js [--base <ref>] [--grace-hours <n>] [--apply] [--json]

Removes worktrees and local branches already merged into <ref> (default: main): an
ancestor of <ref>, or a tip inside the head of a merged pull request from that branch
whose merge commit <ref> contains (squash or rebase merges, looked up with gh; without
gh only ancestors count).
Dry run unless --apply. Never touches the primary or the current worktree, the base
branch, or worktrees that are dirty, locked, detached, missing, have a Git operation
in progress, contain initialized submodules or hold ignored files other than build
output and caches (node_modules, dist, out, logs ...); never force-deletes.
Kept for <n> hours (default ${DEFAULT_GRACE_HOURS}; 0 turns it off): worktrees whose HEAD moved (created,
checked out or committed in) and branches created or moved (checking a branch out does
not count). A fresh branch another agent just made still equals <ref>.
Prints each deleted branch's tip and the git branch command that restores it.
`;

/**
 * Does not throw on a non-zero exit.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{status: number, stdout: string, stderr: string}}
 */
function gitRun(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw r.error;
  if (r.signal) throw new Error(`git ${args[0]} terminated by signal ${r.signal}`);
  if (typeof r.status !== 'number') throw new Error(`git ${args[0]} exited without status`);
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  const r = gitRun(cwd, args);
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} exited ${r.status}`).trim());
  return r.stdout.trim();
}

/**
 * @param {string} p
 * @returns {string}
 */
function realPath(p) {
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * @param {string} dir
 * @returns {string}
 */
function gitDirOf(dir) {
  const raw = git(dir, ['rev-parse', '--git-dir']);
  return realPath(path.resolve(dir, raw));
}

/**
 * Throws on git errors (exit other than 0 and 1).
 * @param {string} cwd
 * @param {string} commit
 * @param {string} targetCommit
 * @param {GitRunner} [run]
 * @returns {boolean}
 */
function isAncestor(cwd, commit, targetCommit, run = gitRun) {
  const r = run(cwd, ['merge-base', '--is-ancestor', commit, targetCommit]);
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new Error((r.stderr || r.stdout || `git merge-base exited ${r.status}`).trim());
}

/**
 * Resolved once in the invoking worktree so `--base HEAD` and ambiguous tags stay faithful.
 * @param {string} cwd
 * @param {string} base
 * @param {boolean} baseExplicit
 * @returns {{ref: string, commit: string, branch: string|null}}
 */
function resolveBase(cwd, base, baseExplicit) {
  /** @param {string} spec */
  const resolveCommit = (spec) => {
    const r = gitRun(cwd, ['rev-parse', '--verify', '--quiet', `${spec}^{commit}`]);
    return r.status === 0 ? r.stdout.trim() : null;
  };
  if (!baseExplicit) {
    const commit = resolveCommit('refs/heads/main');
    if (!commit) throw new Error('unknown base ref: main');
    return { ref: 'main', commit, branch: 'main' };
  }
  if (base === 'HEAD') {
    const commit = resolveCommit('HEAD');
    if (!commit) throw new Error('unknown base ref: HEAD');
    const sym = gitRun(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
    const refName = sym.status === 0 ? sym.stdout.trim() : '';
    const branch = refName.startsWith('refs/heads/') ? refName.slice('refs/heads/'.length) : null;
    return { ref: 'HEAD', commit, branch };
  }
  if (base.startsWith('refs/heads/')) {
    const commit = resolveCommit(base);
    if (!commit) throw new Error(`unknown base ref: ${base}`);
    return { ref: base, commit, branch: base.slice('refs/heads/'.length) };
  }
  // Prefer a local branch over a same-named tag.
  const localCommit = resolveCommit(`refs/heads/${base}`);
  if (localCommit) return { ref: base, commit: localCommit, branch: base };
  const anyCommit = resolveCommit(base);
  if (anyCommit) {
    // Preserve local branch identity for shorthands like `heads/release` or `@{-1}`.
    const full = gitRun(cwd, ['rev-parse', '--symbolic-full-name', base]);
    const fullRef = full.status === 0 ? full.stdout.trim() : '';
    const branch = fullRef.startsWith('refs/heads/') ? fullRef.slice('refs/heads/'.length) : null;
    return { ref: base, commit: anyCommit, branch };
  }
  throw new Error(`unknown base ref: ${base}`);
}

/**
 * An attached worktree can be clean during an operation, such as `git bisect start --no-checkout`.
 * @param {string} gitDir
 */
function operationInProgress(gitDir) {
  const markers = [
    'BISECT_START', 'BISECT_LOG', 'BISECT_NAMES', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
    'rebase-merge', 'rebase-apply', 'sequencer',
  ];
  return markers.find((marker) => fs.lstatSync(path.join(gitDir, marker), { throwIfNoEntry: false }));
}

/**
 * Includes branches reserved by a rebase or bisect that `git worktree list` omits.
 * @param {string} gitDir
 */
function inProgressBranches(gitDir) {
  const heads = 'refs/heads/';
  const branches = new Set();
  for (const rel of ['rebase-merge/head-name', 'rebase-apply/head-name', 'rebase-merge/update-refs']) {
    const p = path.join(gitDir, rel);
    if (!fs.statSync(p, { throwIfNoEntry: false })) continue;
    // update-refs: each refname is followed by two object IDs on separate lines.
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      if (line.startsWith(heads)) branches.add(line.slice(heads.length));
    }
  }
  const bisect = path.join(gitDir, 'BISECT_START');
  if (fs.statSync(bisect, { throwIfNoEntry: false })) {
    const raw = fs.readFileSync(bisect, 'utf8').trim();
    if (raw && !raw.startsWith('refs/')) branches.add(raw);
    if (raw.startsWith(heads)) branches.add(raw.slice(heads.length));
  }
  return branches;
}

/**
 * HEAD and its reflog change on `git worktree add`, checkout and commit; the index is skipped because
 * `git status` (including this tool's dirty check) rewrites it.
 * @param {string} gitDir
 * @returns {number|null}
 */
function lastActivity(gitDir) {
  let latest = null;
  for (const rel of ['HEAD', path.join('logs', 'HEAD')]) {
    const st = fs.statSync(path.join(gitDir, rel), { throwIfNoEntry: false });
    if (st && (latest === null || st.mtimeMs > latest)) latest = st.mtimeMs;
  }
  return latest;
}

/**
 * A branch's reflog (or loose ref) changes when it is created or moved.
 * @param {string} commonDir @param {string} name @returns {number|null}
 */
function branchActivity(commonDir, name) {
  let latest = null;
  for (const rel of [path.join('logs', 'refs', 'heads', ...name.split('/')), path.join('refs', 'heads', ...name.split('/'))]) {
    const st = fs.statSync(path.join(commonDir, rel), { throwIfNoEntry: false });
    if (st && st.isFile() && (latest === null || st.mtimeMs > latest)) latest = st.mtimeMs;
  }
  return latest;
}

/**
 * @typedef {{headRefName?: string, headRefOid?: string, baseRefName?: string, mergeCommit?: {oid?: string}|null}} GhPr
 */

/**
 * Runs gh and parses its JSON list; null when gh is missing, signed out, has no GitHub remote or prints no list.
 * @param {string} cwd @param {string[]} args @returns {GhPr[]|null}
 */
function ghJsonList(cwd, args) {
  const r = spawnSync('gh', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) return null;
  try {
    const list = JSON.parse(r.stdout || '[]');
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/**
 * The merged PRs whose head branch is `branch`, into any base (plan() keeps those whose merge commit the base holds).
 * One bulk list answers every branch (one gh call per branch took minutes on a checkout with 170 branches); a list cut
 * off at `limit` falls back to the per-branch query for names it does not hold.
 * @param {string} cwd @param {(args: string[]) => GhPr[]|null} [list]
 * @param {number} [limit] @returns {PrHeads}
 */
function ghMergedPrHeads(cwd, list = (args) => ghJsonList(cwd, args), limit = 1000) {
  /** @type {(prs: GhPr[]) => MergedPr[]} */
  const fields = (prs) => prs
    .map((pr) => ({ head: String(pr?.headRefOid || ''), mergeCommit: String(pr?.mergeCommit?.oid || ''), base: String(pr?.baseRefName || '') }))
    .filter((pr) => pr.head && pr.mergeCommit);
  /** @type {Map<string, MergedPr[]>|null|undefined} */
  let byName;
  let complete = false;
  return (branch) => {
    if (byName === undefined) {
      const all = list(['pr', 'list', '--state', 'merged', '--json', 'headRefName,headRefOid,baseRefName,mergeCommit', '--limit', String(limit)]);
      byName = all && new Map();
      complete = Boolean(all) && all.length < limit;
      for (const pr of all || []) {
        const name = String((pr && pr.headRefName) || '');
        if (byName && name) byName.set(name, [...(byName.get(name) || []), ...fields([pr])]);
      }
    }
    if (!byName) return null;
    if (byName.has(branch) || complete) return byName.get(branch) || [];
    const one = list(['pr', 'list', '--state', 'merged', '--head', branch, '--json', 'headRefOid,baseRefName,mergeCommit', '--limit', '100']);
    return one && fields(one);
  };
}

/** @param {string} cwd @param {string} commit @param {GitRunner} [run] @returns {boolean} */
const hasCommit = (cwd, commit, run = gitRun) => Boolean(commit) && run(cwd, ['cat-file', '-e', `${commit}^{commit}`]).status === 0;

/**
 * The merged PR head that equals or contains `commit`; a head missing locally never matches.
 * @param {string} cwd @param {string} commit @param {string[]} heads @param {GitRunner} [run] @returns {string|null}
 */
function containingHead(cwd, commit, heads, run = gitRun) {
  for (const head of heads) {
    if (head === commit) return head;
    if (!hasCommit(cwd, head, run)) continue;
    if (isAncestor(cwd, commit, head, run)) return head;
  }
  return null;
}

/**
 * Ignored files and directories (collapsed) in a worktree that are not disposable build output or caches.
 * @param {string} wtPath @param {GitRunner} [run] @returns {string[]}
 */
function keptIgnoredFiles(wtPath, run = gitRun) {
  const r = run(wtPath, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  if (r.status !== 0) throw new Error((r.stderr || `git ls-files exited ${r.status}`).trim());
  return r.stdout.split('\0').filter(Boolean).filter((entry) => !isDisposable(entry) && !isSkillsLink(wtPath, entry));
}

/**
 * `.claude/skills` is disposable only as the link tools/link-skills.js makes; a real folder holds local skill edits.
 * @param {string} wtPath @param {string} entry @returns {boolean}
 */
function isSkillsLink(wtPath, entry) {
  if (!/^\.claude\/skills\/?$/.test(entry)) return false;
  try { return fs.lstatSync(path.join(wtPath, '.claude', 'skills')).isSymbolicLink(); } catch { return false; }
}

/** @param {string} entry a path relative to the worktree, `/`-separated, directories ending in `/` @returns {boolean} */
function isDisposable(entry) {
  if (entry.split('/').some((seg) => DISPOSABLE_DIR_NAMES.has(seg))) return true;
  return DISPOSABLE_PATHS.some((re) => re.test(entry));
}

/**
 * The worktree that has `refs/heads/<name>` checked out, or ''.
 * @param {string} cwd @param {string} name @param {GitRunner} [run] @returns {string}
 */
function checkedOutAt(cwd, name, run = gitRun) {
  const ref = `refs/heads/${name}`;
  const r = run(cwd, ['for-each-ref', '--format=%(refname)%09%(worktreepath)', ref]);
  if (r.status !== 0) throw new Error((r.stderr || `git for-each-ref exited ${r.status}`).trim());
  for (const line of r.stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab > 0 && line.slice(0, tab) === ref) return line.slice(tab + 1).trim();
  }
  return '';
}

/**
 * `git worktree remove` refuses a worktree with an initialized submodule unless forced.
 * @param {string} wtPath
 * @param {GitRunner} [run]
 * @returns {boolean}
 */
function hasInitializedSubmodule(wtPath, run = gitRun) {
  const r = run(wtPath, ['ls-files', '--stage', '-z']);
  if (r.status !== 0) throw new Error((r.stderr || `git ls-files exited ${r.status}`).trim());
  for (const entry of r.stdout.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const subPath = entry.slice(tab + 1);
    if (fs.existsSync(path.join(wtPath, subPath, '.git'))) return true;
  }
  return false;
}

/**
 * @param {string} wtPath
 * @param {GitRunner} [run]
 * @returns {boolean}
 */
function isDirtyWorktree(wtPath, run = gitRun) {
  const r = run(wtPath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
  if (r.status !== 0) throw new Error((r.stderr || `git status exited ${r.status}`).trim());
  return r.stdout.trim() !== '';
}

/**
 * Reads only.
 * @param {{cwd: string, base: string, baseExplicit?: boolean, graceMs?: number, now?: number, prHeads?: PrHeads}} opts
 * @returns {Plan}
 */
function plan({ cwd, base, baseExplicit = base !== 'main', graceMs = DEFAULT_GRACE_HOURS * HOUR_MS, now = Date.now(), prHeads }) {
  const wtOut = gitRun(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (wtOut.status !== 0) throw new Error('not a git repository');
  const worktrees = parseWorktrees(wtOut.stdout);
  if (!worktrees.length) throw new Error('not a git repository');

  const baseInfo = resolveBase(cwd, base, baseExplicit);
  const primary = worktrees[0].path;
  const cwdReal = realPath(cwd);
  const cwdGitDir = gitDirOf(cwd);

  const primaryHeadRes = gitRun(primary, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const primaryHead = primaryHeadRes.status === 0 ? primaryHeadRes.stdout.trim() : null;

  /** @type {InspectionError[]} */
  const errors = [];
  /** @type {(commit: string) => boolean} */
  const merged = (commit) => isAncestor(primary, commit, baseInfo.commit);
  const lookupPrHeads = prHeads || ghMergedPrHeads(primary);
  /** @type {Map<string, MergedPr[]|null>} */
  const prHeadCache = new Map();
  // gh lists PRs merged into any base: only one whose merge commit the base holds merged this branch into it.
  /** @type {PrMerged} */
  const prMerged = (branch, commit) => {
    if (!prHeadCache.has(branch)) prHeadCache.set(branch, lookupPrHeads(branch));
    for (const pr of prHeadCache.get(branch) || []) {
      if (!hasCommit(primary, pr.mergeCommit) || !isAncestor(primary, pr.mergeCommit, baseInfo.commit)) continue;
      if (containingHead(primary, commit, [pr.head])) return pr;
    }
    return null;
  };

  /** @type {WorktreeCtx} */
  const ctx = {
    primary,
    cwd: cwdReal,
    cwdGitDir,
    base: baseInfo.ref,
    baseBranch: baseInfo.branch,
    merged,
    prMerged,
    dirty: isDirtyWorktree,
    hasSubmodule: hasInitializedSubmodule,
    keptIgnored: keptIgnoredFiles,
    exists: (p) => fs.existsSync(p),
    graceMs,
    now,
  };

  /** @type {PlannedWorktree[]} */
  const plannedWorktrees = [];
  /** @type {Set<string>} */
  const keptBranches = new Set();

  for (const wt of worktrees) {
    const wtCopy = { ...wt, path: wt.path };
    /** @type {Decision} */
    let d;
    try {
      if (ctx.exists(wt.path)) {
        wtCopy.gitDir = gitDirOf(wt.path);
        wtCopy.operation = operationInProgress(wtCopy.gitDir);
        wtCopy.lastActivityMs = lastActivity(wtCopy.gitDir);
        for (const branch of inProgressBranches(wtCopy.gitDir)) keptBranches.add(branch);
      }
      d = classifyWorktree(wtCopy, ctx);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push({ kind: 'worktree', label: wt.path, error: msg });
      d = { action: 'skip', reason: `inspection error: ${msg}` };
    }
    if (d.action === 'skip' && wt.branch) keptBranches.add(wt.branch);
    plannedWorktrees.push({ path: wt.path, branch: wt.branch, head: wt.head, ...d });
  }

  // Scan admin dirs too: locked/offline worktrees still reserve rebase branches; any read error blocks branch deletion.
  let reservationScanIncomplete = false;
  /** @type {string|null} */
  let commonDir = null;
  try {
    const commonRaw = git(primary, ['rev-parse', '--git-common-dir']);
    commonDir = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(primary, commonRaw);
    const adminRoot = path.join(commonDir, 'worktrees');
    let entries = [];
    try {
      entries = fs.readdirSync(adminRoot, { withFileTypes: true });
    } catch (e) {
      if (!e || /** @type {{ code?: string }} */ (e).code !== 'ENOENT') throw e;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const adminDir = path.join(adminRoot, entry.name);
      try {
        for (const branch of inProgressBranches(adminDir)) keptBranches.add(branch);
      } catch (e) {
        reservationScanIncomplete = true;
        errors.push({ kind: 'worktree', label: adminDir, error: e instanceof Error ? e.message : String(e) });
      }
    }
  } catch (e) {
    reservationScanIncomplete = true;
    errors.push({ kind: 'worktree', label: primary, error: e instanceof Error ? e.message : String(e) });
  }

  // strip=2 with tabs: exact local names even when a tag shares the name.
  const refsRaw = git(primary, ['for-each-ref', '--format=%(refname:strip=2)%09%(objectname)%09%(upstream)', 'refs/heads']);
  /** @type {PlannedBranch[]} */
  const plannedBranches = [];
  for (const line of refsRaw ? refsRaw.split(/\r?\n/) : []) {
    const [name, commit, upstreamRef = ''] = line.split('\t');
    /** @type {Decision} */
    let d;
    try {
      d = classifyBranch(name, commit, {
        base: baseInfo.ref,
        baseBranch: baseInfo.branch,
        merged,
        prMerged,
        keptBranches,
        graceMs,
        now,
        lastActivity: (branch) => (commonDir ? branchActivity(commonDir, branch) : null),
        safeDeleteBlocked: (_name, tip, viaPr) => {
          if (reservationScanIncomplete) return 'incomplete worktree reservation scan';
          if (viaPr) return null;
          // Match git branch -d's check so a dry run does not advertise deletions git will refuse.
          if (upstreamRef) {
            const up = gitRun(primary, ['rev-parse', '--verify', '--quiet', `${upstreamRef}^{commit}`]);
            if (up.status === 0) {
              if (!isAncestor(primary, tip, up.stdout.trim())) {
                return `not merged into upstream ${upstreamRef.replace(/^refs\/remotes\//, '')} (git branch -d would refuse)`;
              }
              return null;
            }
          }
          if (primaryHead && !isAncestor(primary, tip, primaryHead)) {
            return 'not merged into primary HEAD (git branch -d would refuse)';
          }
          return null;
        },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push({ kind: 'branch', label: name, error: msg });
      d = { action: 'skip', reason: `inspection error: ${msg}` };
    }
    plannedBranches.push({ name, commit, ...d });
  }

  /** @type {PlannedOrphan[]} */
  const orphans = [];
  const claudeWtDir = path.join(primary, '.claude', 'worktrees');
  if (fs.existsSync(claudeWtDir)) {
    const regPaths = new Set(worktrees.map((w) => norm(w.path)));
    for (const entry of fs.readdirSync(claudeWtDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(claudeWtDir, entry.name);
      if (regPaths.has(norm(full))) continue;
      if (isInside(cwd, full)) {
        orphans.push({ path: full, action: 'skip', reason: 'active directory' });
      } else if (fs.existsSync(path.join(full, '.git'))) {
        orphans.push({ path: full, action: 'skip', reason: 'unregistered .claude/worktrees dir still has .git' });
      } else if (!isEmptyTree(full)) {
        orphans.push({ path: full, action: 'skip', reason: 'unregistered .claude/worktrees dir has files' });
      } else {
        orphans.push({ path: full, action: 'remove', reason: 'unregistered empty .claude/worktrees dir' });
      }
    }
  }

  return { primary, base: baseInfo.ref, baseCommit: baseInfo.commit, worktrees: plannedWorktrees, branches: plannedBranches, orphans, errors };
}

/** @param {string} dir @returns {boolean} */
function isEmptyTree(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) return false;
    if (!isEmptyTree(path.join(dir, entry.name))) return false;
  }
  return true;
}

/**
 * Revalidates each item right before removal; worktrees go first (a checked-out branch cannot be deleted).
 * @param {Plan} p
 * @param {GitRunner} [run]
 * @returns {ApplyResult[]}
 */
function apply(p, run = gitRun) {
  /** @type {(cwd: string, args: string[]) => string} */
  const g = (cwd, args) => {
    const r = run(cwd, args);
    if (r.status !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} exited ${r.status}`).trim());
    return r.stdout.trim();
  };
  /** @type {ApplyResult[]} */
  const results = [];
  /** @type {Set<string>} */
  const failedWorktreeBranches = new Set();

  for (const w of p.worktrees) {
    if (w.action !== 'remove') continue;
    try {
      const curHead = g(w.path, ['rev-parse', '--verify', 'HEAD']);
      if (curHead !== w.head) throw new Error('worktree HEAD changed since planning');
      const sym = run(w.path, ['symbolic-ref', '--quiet', 'HEAD']);
      const curBranch = sym.status === 0 ? sym.stdout.trim() : '';
      if (!w.branch || curBranch !== `refs/heads/${w.branch}`) {
        throw new Error('worktree branch changed or detached since planning');
      }
      if (hasInitializedSubmodule(w.path, run)) throw new Error('worktree now contains an initialized submodule');
      if (isDirtyWorktree(w.path, run)) throw new Error('worktree became dirty since planning');
      const operation = operationInProgress(gitDirOf(w.path));
      if (operation) throw new Error(`Git operation in progress (${operation})`);
      const kept = keptIgnoredFiles(w.path, run);
      if (kept.length) throw new Error(`worktree holds ignored files that are not build output: ${listSome(kept)}`);
      g(p.primary, ['worktree', 'remove', '--', w.path]);
      results.push({ kind: 'worktree', label: w.path, ok: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (w.branch) failedWorktreeBranches.add(w.branch);
      results.push({ kind: 'worktree', label: w.path, ok: false, error: msg });
    }
  }

  for (const b of p.branches) {
    if (b.action !== 'remove') continue;
    if (failedWorktreeBranches.has(b.name)) {
      results.push({ kind: 'branch', label: b.name, ok: false, error: 'worktree removal failed; branch kept' });
      continue;
    }
    try {
      const tip = run(p.primary, ['rev-parse', '--verify', '--quiet', `refs/heads/${b.name}^{commit}`]);
      if (tip.status !== 0 || tip.stdout.trim() !== b.commit) {
        throw new Error('branch tip changed since planning');
      }
      if (b.prHead) {
        if (containingHead(p.primary, b.commit, [b.prHead], run) !== b.prHead) throw new Error('branch is no longer inside its merged pull request');
        // git branch -d refuses a branch checked out in a worktree; update-ref does not, so ask right before deleting.
        const at = checkedOutAt(p.primary, b.name, run);
        if (at) throw new Error(`branch is now checked out in ${at}`);
        g(p.primary, ['update-ref', '-d', `refs/heads/${b.name}`, b.commit]);
        results.push({ kind: 'branch', label: b.name, ok: true, tip: b.commit });
        continue;
      }
      if (!isAncestor(p.primary, b.commit, p.baseCommit, run)) {
        throw new Error(`branch is no longer merged into ${p.base}`);
      }
      g(p.primary, ['branch', '-d', '--', b.name]);
      results.push({ kind: 'branch', label: b.name, ok: true, tip: b.commit });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      results.push({ kind: 'branch', label: b.name, ok: false, error: msg });
    }
  }
  for (const o of p.orphans || []) {
    if (o.action !== 'remove') continue;
    try {
      if (fs.existsSync(path.join(o.path, '.git')) || !isEmptyTree(o.path)) {
        throw new Error('directory is no longer empty');
      }
      fs.rmSync(o.path, { recursive: true, force: false });
      results.push({ kind: 'orphan', label: o.path, ok: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      results.push({ kind: 'orphan', label: o.path, ok: false, error: msg });
    }
  }
  return results;
}

/**
 * @param {Plan} p
 * @param {ApplyResult[]|null} results
 * @returns {string}
 */
function format(p, results) {
  const lines = [`Base: ${p.base} (${p.baseCommit.slice(0, 7)})${results ? '' : ' (dry run; use --apply to remove)'}`];
  for (const w of p.worktrees) {
    lines.push(`worktree ${w.action === 'remove' ? 'REMOVE' : 'skip  '} ${w.path} [${w.branch || 'detached'}]: ${w.reason}`);
  }
  for (const b of p.branches) {
    lines.push(`branch   ${b.action === 'remove' ? 'DELETE' : 'skip  '} ${b.name}: ${b.reason}`);
  }
  for (const o of p.orphans || []) {
    lines.push(`orphan   ${o.action === 'remove' ? 'REMOVE' : 'skip  '} ${o.path}: ${o.reason}`);
  }
  for (const err of p.errors) lines.push(`ERROR    ${err.kind} ${err.label}: ${err.error}`);
  for (const r of results || []) {
    const restore = r.tip ? ` (was ${r.tip.slice(0, 9)}; restore: git branch ${r.label} ${r.tip})` : '';
    lines.push(`${r.ok ? 'done  ' : 'FAILED'} ${r.kind} ${r.label}${r.ok ? restore : `: ${r.error}`}`);
  }
  return lines.join('\n');
}

/**
 * @param {string[]} argv
 * @param {{cwd: string, out: (text: string) => void, err: (text: string) => void, prHeads?: PrHeads}} io
 * @returns {number}
 */
function main(argv, io) {
  const o = parseArgs(argv);
  if (o.error) { io.err(`${o.error}\n${HELP}`); return 2; }
  if (o.help) { io.out(HELP); return 0; }
  try {
    const p = plan({ cwd: io.cwd, base: o.base, baseExplicit: o.baseExplicit, graceMs: o.graceHours * HOUR_MS, prHeads: io.prHeads });
    const results = o.apply ? apply(p) : null;
    io.out(o.json ? JSON.stringify({ ...p, applied: !!results, results: results || [] }, null, 2) : format(p, results));
    const failed = p.errors.length > 0 || (!!results && results.some((r) => !r.ok));
    return failed ? 1 : 0;
  } catch (e) {
    io.err(`gc-worktrees: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}
// checkJs: end

module.exports = { parseWorktrees, classifyWorktree, classifyBranch, ghMergedPrHeads, isDisposable, parseArgs, isInside, isAncestor, plan, apply, main };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), {
    cwd: process.cwd(),
    out: (t) => console.log(t),
    err: (t) => console.error(t),
  });
}
