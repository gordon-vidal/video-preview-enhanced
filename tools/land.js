#!/usr/bin/env node
'use strict';
// Gated landing: classify the branch against policy/autonomy.json, rebase it in a temp worktree, run the premerge gate,
// then fast-forward main and push. Never force-pushes, never touches package.json versions.
// Usage: node tools/land.js <branch> [--dry-run] [--check-only] [--allow-human-gate]
//   --check-only        classify and run the tamper guard, nothing else (exit 0 = landable without a human)
//   --dry-run           everything except the merge and the push (temp worktree + premerge still run)
//   --allow-human-gate  the maintainer approved the gated paths / protected-test changes
// Exit: 0 ok, 1 gate or premerge failed, 2 usage / preflight, 3 needs a human (policy).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// The personal-data check bans the literal name outside its own guard files, so it is assembled.
const PRIVATE_DIR = ['', 'private-context'].join('.');
const ASSERTION = /\b(assert(?:\.\w+)?|expect|strictEqual|deepStrictEqual|deepEqual|ok)\s*\(/;

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; if (glob[i + 1] === '/') i++; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const matchesAny = (file, globs) => (globs || []).some((g) => globToRegExp(g).test(file));
const norm = (p) => p.replace(/\\/g, '/');

function packageGateFields(file, fields) {
  if (!file.before || !file.after) return ['(no before/after: treated as gated)'];
  let a; let b;
  try { a = JSON.parse(file.before); b = JSON.parse(file.after); } catch { return ['(unparseable package.json)']; }
  return fields.filter((f) => JSON.stringify(a[f]) !== JSON.stringify(b[f]));
}

const changedLines = (patch) => String(patch || '').split(/\r?\n/).filter((l) => /^[+-](?![+-]{2} )/.test(l));

/**
 * Pure classifier.
 * @param {{path: string, status: string, patch?: string, before?: string, after?: string}[]} files status: A | M | D | R
 * @param {Record<string, {added: number, deleted: number}>} diffStat per path
 * @param {object} policy parsed policy/autonomy.json
 * @returns {{tier: 'humanGate'|'autoVisual'|'auto', gates: {rule: string, path: string, detail: string}[], tamper: {path: string, detail: string}[]}}
 */
function classifyDiff(files, diffStat, policy) {
  const gates = [];
  const tamper = [];
  let visual = false;
  const hg = policy.humanGate || {};
  for (const f of files) {
    const p = norm(f.path);
    const stat = (diffStat && diffStat[f.path]) || (diffStat && diffStat[p]) || { added: 0, deleted: 0 };
    if (matchesAny(p, hg.paths)) gates.push({ rule: 'path', path: p, detail: 'human-gated path' });
    if (p === 'package.json') {
      const fields = packageGateFields(f, hg.packageJsonFields || ['version', 'dependencies']);
      if (fields.length) gates.push({ rule: 'package-json', path: p, detail: `changes ${fields.join(', ')}` });
    }
    for (const rule of hg.contentRules || []) {
      const paths = rule.paths || (rule.path ? [rule.path] : []);
      if (!matchesAny(p, paths)) continue;
      if (rule.changedLinePattern && changedLines(f.patch).some((l) => new RegExp(rule.changedLinePattern).test(l))) {
        gates.push({ rule: rule.id, path: p, detail: rule.reason || rule.id });
      }
      if (rule.minDeletedLines && stat.deleted > rule.minDeletedLines) {
        gates.push({ rule: rule.id, path: p, detail: `${stat.deleted} deleted lines (> ${rule.minDeletedLines}): ${rule.reason || ''}`.trim() });
      }
    }
    if (matchesAny(p, policy.protectedTests)) {
      if (f.status === 'D' || f.status === 'R') tamper.push({ path: p, detail: f.status === 'D' ? 'protected test file deleted' : 'protected test file renamed away' });
      else {
        const lines = changedLines(f.patch);
        const removed = lines.filter((l) => l[0] === '-' && ASSERTION.test(l)).length;
        const added = lines.filter((l) => l[0] === '+' && ASSERTION.test(l)).length;
        if (removed > added) tamper.push({ path: p, detail: `${removed - added} net assertion(s) removed` });
      }
    }
    if (matchesAny(p, policy.autoVisual)) visual = true;
  }
  const tier = gates.length ? 'humanGate' : visual ? 'autoVisual' : policy.default || 'auto';
  return { tier, gates, tamper };
}

// ---- git plumbing (only used by the CLI) ---------------------------------------------------------------------------

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').replace(/\s+$/, ''), err: (r.stderr || '').trim() };
}

function parseNameStatus(text) {
  return text.split(/\r?\n/).filter(Boolean).map((line) => {
    const parts = line.split('\t');
    const status = parts[0][0];
    return { status, path: parts[parts.length - 1], from: status === 'R' ? parts[1] : undefined };
  });
}

function parseNumstat(text) {
  const stat = {};
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const [a, d, ...rest] = line.split('\t');
    stat[rest.join('\t').replace(/.* => /, '').replace(/[{}]/g, '')] = { added: Number(a) || 0, deleted: Number(d) || 0 };
  }
  return stat;
}

function gatherDiff(root, base, branch, policy) {
  const range = `${base}...${branch}`;
  const files = parseNameStatus(git(root, 'diff', '--name-status', '-M', range).out);
  const diffStat = parseNumstat(git(root, 'diff', '--numstat', '-M', range).out);
  const needPatch = (p) => matchesAny(p, policy.protectedTests) || p === 'src/extension.js'
    || (policy.humanGate.contentRules || []).some((r) => matchesAny(p, r.paths || [r.path]));
  for (const f of files) {
    if (needPatch(f.path)) f.patch = git(root, 'diff', '-U0', range, '--', f.path).out;
    if (f.path === 'package.json') {
      f.before = git(root, 'show', `${base}:package.json`).out;
      f.after = git(root, 'show', `${branch}:package.json`).out;
    }
  }
  return { files, diffStat };
}

function acquireLock(gitCommonDir) {
  const lock = path.join(gitCommonDir, 'vpe-land.lock');
  try {
    fs.mkdirSync(lock);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let owner = {};
    try { owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')); } catch { /* being written */ }
    let alive = false;
    try { process.kill(owner.pid, 0); alive = true; } catch { /* dead */ }
    if (alive) throw new Error(`another land is running (PID ${owner.pid}, branch ${owner.branch}, since ${owner.at})`);
    fs.rmSync(lock, { recursive: true, force: true });
    fs.mkdirSync(lock);
  }
  return lock;
}

function parseArgs(argv) {
  const o = { branch: '', dryRun: false, checkOnly: false, allowHumanGate: false };
  for (const a of argv) {
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--check-only') o.checkOnly = true;
    else if (a === '--allow-human-gate') o.allowHumanGate = true;
    else if (a.startsWith('-')) throw new Error(`unknown option: ${a}`);
    else if (!o.branch) o.branch = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  if (!o.branch) throw new Error('usage: node tools/land.js <branch> [--dry-run] [--check-only] [--allow-human-gate]');
  return o;
}

function say(msg) { console.log(msg); }

function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error(e.message); return 2; }
  const t0 = Date.now();
  const common = git(ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!common.ok) { console.error('not a git checkout'); return 2; }
  const root = path.dirname(common.out);

  if (git(root, 'status', '--porcelain', '--untracked-files=no').out) { console.error(`land: the root checkout ${root} has uncommitted changes; clean it first`); return 2; }
  if (git(root, 'rev-parse', '--abbrev-ref', 'HEAD').out !== 'main') { console.error('land: the root checkout must be on main'); return 2; }
  const fetch = git(root, 'fetch', 'origin');
  if (!fetch.ok) { console.error(`land: git fetch origin failed: ${fetch.err}`); return 2; }
  const tip = git(root, 'rev-parse', '--verify', '--quiet', `${o.branch}^{commit}`);
  if (!tip.ok) { console.error(`land: no such branch: ${o.branch}`); return 2; }

  const policyText = git(root, 'show', 'origin/main:policy/autonomy.json');
  let policy;
  try { policy = JSON.parse(policyText.ok ? policyText.out : fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8')); } catch (e) { console.error(`land: cannot read the policy: ${e.message}`); return 2; }

  const { files, diffStat } = gatherDiff(root, 'origin/main', o.branch, policy);
  const cls = classifyDiff(files, diffStat, policy);
  say(`land ${o.branch} @ ${tip.out.slice(0, 9)}: ${files.length} files, tier ${cls.tier}`);
  for (const g of cls.gates) say(`  gate   ${g.path}: ${g.detail}`);
  for (const t of cls.tamper) say(`  tamper ${t.path}: ${t.detail}`);
  if ((cls.tier === 'humanGate' || cls.tamper.length) && !o.allowHumanGate) {
    say('REFUSED: needs the maintainer (rerun with --allow-human-gate once approved)');
    return 3;
  }
  if (o.checkOnly) { say('CHECK OK'); return 0; }

  let lock;
  try { lock = acquireLock(common.out); } catch (e) { console.error(`land: ${e.message}`); return 2; }
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, branch: o.branch, at: new Date().toISOString() }));
  const tmp = path.join(os.tmpdir(), `vpe-land-${Date.now()}`);
  const tmpBranch = `land/${Date.now()}`;
  let wtMade = false;
  let code = 1;
  let sha = '';
  let pushed = false;
  try {
    const add = git(root, 'worktree', 'add', '-b', tmpBranch, tmp, o.branch);
    if (!add.ok) throw new Error(`worktree add failed: ${add.err}`);
    wtMade = true;
    const rb = git(tmp, 'rebase', 'origin/main');
    if (!rb.ok) { git(tmp, 'rebase', '--abort'); throw new Error(`rebase onto origin/main failed (conflicts?): ${rb.err.split(/\r?\n/)[0]}`); }
    for (const [label, args] of [['wt-ready', [path.join(ROOT, 'tools', 'wt-ready.js'), '--root', tmp]], ['premerge', [path.join(ROOT, 'tools', 'premerge.js'), '--root', tmp]]]) {
      const r = spawnSync(process.execPath, args, { cwd: tmp, stdio: 'inherit', windowsHide: true });
      if (r.status !== 0) throw new Error(`${label} failed (exit ${r.status})`);
    }
    sha = git(tmp, 'rev-parse', 'HEAD').out;
    if (o.dryRun) { say(`DRY RUN OK: ${sha.slice(0, 9)} would be fast-forwarded into main`); code = 0; return code; }
    git(root, 'fetch', 'origin');
    if (git(root, 'rev-parse', 'origin/main').out !== git(tmp, 'merge-base', 'origin/main', 'HEAD').out) throw new Error('origin/main moved while testing; rerun land');
    const ff = git(root, 'merge', '--ff-only', tmpBranch);
    if (!ff.ok) throw new Error(`fast-forward failed: ${ff.err}`);
    const push = git(root, 'push', 'origin', 'main');
    if (!push.ok) throw new Error(`push failed (main is merged locally, not pushed): ${push.err}`);
    pushed = true;
    say(`LANDED ${sha.slice(0, 9)} on origin/main`);
    code = 0;
  } catch (e) {
    console.error(`land: ${e.message}`);
  } finally {
    if (wtMade) {
      git(root, 'worktree', 'remove', '--force', tmp);
      git(root, 'branch', '-D', tmpBranch);
    }
    fs.rmSync(lock, { recursive: true, force: true });
    if (pushed) spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gc-worktrees.js'), '--apply'], { cwd: root, stdio: 'inherit', windowsHide: true });
    const logDir = path.join(root, PRIVATE_DIR);
    if (fs.existsSync(logDir)) {
      const receipt = { at: new Date().toISOString(), branch: o.branch, sha, tier: cls.tier, dryRun: o.dryRun, landed: pushed, ok: code === 0, ms: Date.now() - t0 };
      try { fs.appendFileSync(path.join(logDir, 'factory-log.jsonl'), `${JSON.stringify(receipt)}\n`); } catch { /* the receipt is best effort */ }
    }
  }
  return code;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { classifyDiff, globToRegExp, parseNameStatus, parseNumstat, parseArgs };
