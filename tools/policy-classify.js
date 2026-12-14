'use strict';
// The policy/autonomy.json classifier shared by tools/land.js (local landing) and tools/policy-gate.js (the base-trusted
// Policy gate check on every PR): tier, human-gated paths, LOC-ceiling and allowlist loosening, the tamper and holdout
// guards for protected tests, the diff-shape rules (test weakening, test port bundled with production edits) and the PR
// size limit. One module so the local and the server-side verdicts never drift.

const { spawnSync } = require('child_process');

const MIN_REASON = 10;
const ASSERTION = /\b(assert\w*(?:\.\w+)?|expect\w*(?:\.\w+)?|strictEqual|deepStrictEqual|deepEqual|ok)\s*\(/;
const COMMENTED = /^(?:\/\/|\/\*|\*)/;
const TEST_FILE = /\.[jt]s$/;
const SKIP_OR_ONLY = /\.(?:skip|only)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|\b(?:test|it|describe)\.(?:skip|only)\b/;
const TEST_WEAKENED = 'test assertion removed or skipped';
const DEFAULT_MAX_CHANGED_LINES = 1000;
const DEFAULT_MECHANICAL_TRAILER = 'Mechanical';
const APPROVAL_LABEL = 'human-approved';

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

/**
 * How a change weakens test/twin/parity-ledger.json: rows removed, demoted from passing or re-pointed to another twin test.
 * @param {string|undefined} before @param {string|undefined} after @returns {string[]}
 */
function ledgerWeakening(before, after) {
  if (before === undefined || after === undefined) return ['(no before/after: treated as weakened)'];
  let a; let b;
  try { a = JSON.parse(before); b = JSON.parse(after); } catch { return ['(unparseable ledger)']; }
  const rows = (j) => new Map((Array.isArray(j && j.rows) ? j.rows : []).map((r) => [r && r.id, r]));
  const old = rows(a);
  const now = rows(b);
  const out = [];
  for (const [id, r] of old) {
    const n = now.get(id);
    if (!n) out.push(`row ${id} removed`);
    else if (r.status === 'passing' && n.status !== 'passing') out.push(`row ${id} demoted from passing to ${n.status}`);
    else if (r.status === 'passing' && r.twinSpec !== n.twinSpec) out.push(`row ${id} twinSpec changed`);
  }
  return out;
}

const plainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The ceilings of a ratchet file, keyed `file` for a flat ratchet ({file: n}: tools/loc-ratchet.json) and `file [rule]` for
 * ESLint bulk suppressions ({file: {rule: {count: n}}}: config/eslint-suppressions.json). A malformed nested count reads
 * as NaN, which never compares as lowered.
 * @param {Record<string, unknown>} json
 * @returns {Map<string, {ceiling: number, suppression: boolean}>}
 */
function ceilingEntries(json) {
  const out = new Map();
  for (const [file, value] of Object.entries(json)) {
    if (!plainObject(value)) { out.set(file, { ceiling: /** @type {number} */ (value), suppression: false }); continue; }
    for (const [rule, entry] of Object.entries(value)) {
      const count = plainObject(entry) && Number.isFinite(entry.count) ? entry.count : NaN;
      out.set(`${file} [${rule}]`, { ceiling: count, suppression: true });
    }
  }
  return out;
}

/**
 * How a change to a ceiling file loosens it: a ceiling raised, a new entry (its ceiling is whatever the file measured at
 * the time) or a flat entry removed. Lowering a ceiling, and pruning a suppression (its count reaching zero), is the
 * ratchet working and is not gated.
 * @param {string|undefined} before @param {string|undefined} after @returns {string[]}
 */
function ceilingLoosening(before, after) {
  if (before === undefined || after === undefined) return ['(no before/after: treated as loosened)'];
  let a; let b;
  try { a = JSON.parse(before); b = JSON.parse(after); } catch { return ['(unparseable ceilings)']; }
  if (!plainObject(a) || !plainObject(b)) return ['(unparseable ceilings)'];
  const old = ceilingEntries(a);
  const now = ceilingEntries(b);
  const out = [];
  for (const [key, { ceiling, suppression }] of now) {
    const prev = old.get(key);
    if (!prev || prev.suppression !== suppression) out.push(`${key}: new ceiling ${ceiling}`);
    else if (!(ceiling <= prev.ceiling)) out.push(`${key}: ceiling raised ${prev.ceiling} -> ${ceiling}`);
  }
  for (const [key, { suppression }] of old) if (!now.has(key) && !suppression) out.push(`${key}: ceiling removed`);
  return out;
}

/**
 * How a change to a frozen-file allowlist (tools/legacy-js-allowlist.json: {kind: [path, ...]}) loosens it: an entry added.
 * Removing entries is the ratchet working and is not gated.
 * @param {string|undefined} before @param {string|undefined} after @returns {string[]}
 */
function allowlistGrowth(before, after) {
  if (before === undefined || after === undefined) return ['(no before/after: treated as loosened)'];
  let a; let b;
  try { a = JSON.parse(before); b = JSON.parse(after); } catch { return ['(unparseable allowlist)']; }
  const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!plain(a) || !plain(b)) return ['(unparseable allowlist)'];
  const lists = (v) => Object.entries(v).every(([, list]) => Array.isArray(list));
  if (!lists(a) || !lists(b)) return ['(unparseable allowlist)'];
  return Object.entries(b).flatMap(([kind, list]) =>
    list.filter((file) => !(a[kind] || []).includes(file)).map((file) => `${kind}: ${file} added`));
}

const changedLines = (patch) => String(patch || '').split(/\r?\n/).filter((l) => /^[+-](?![+-]{2} )/.test(l));

/** @param {object} policy @returns {{maxChangedLines: number, excludePaths: string[], mechanicalTrailer: string}} */
function sizeLimit(policy) {
  const s = policy.sizeLimit || {};
  return {
    maxChangedLines: Number.isFinite(s.maxChangedLines) ? s.maxChangedLines : DEFAULT_MAX_CHANGED_LINES,
    excludePaths: Array.isArray(s.excludePaths) ? s.excludePaths : [],
    mechanicalTrailer: s.mechanicalTrailer || DEFAULT_MECHANICAL_TRAILER,
  };
}

/** @param {Record<string, {added: number, deleted: number}>} diffStat @param {string[]} excludePaths @returns {{counted: number, excluded: number}} */
function countLines(diffStat, excludePaths) {
  let counted = 0;
  let excluded = 0;
  for (const [p, s] of Object.entries(diffStat || {})) {
    const n = (s.added || 0) + (s.deleted || 0);
    if (matchesAny(norm(p), excludePaths)) excluded += n; else counted += n;
  }
  return { counted, excluded };
}

/**
 * The PR size rule: added + deleted lines against maxChangedLines. Only machine-verifiable non-logic diffs are left out:
 * excluded paths (lockfiles) and pure renames, which git -M reports as 0/0. Commits with a `<trailer>: <reason>` trailer
 * are self-declared, so they are listed for the reviewer and never subtracted.
 * @param {Record<string, {added: number, deleted: number}>} diffStat @param {object} policy
 * @param {{sha: string, subject: string, reason: string, diffStat: Record<string, {added: number, deleted: number}>}[]} [mechanical]
 */
function measureSize(diffStat, policy, mechanical = []) {
  const limit = sizeLimit(policy);
  const total = countLines(diffStat, limit.excludePaths);
  const declared = mechanical.map((m) => ({ sha: m.sha, subject: m.subject, reason: m.reason, lines: countLines(m.diffStat, limit.excludePaths).counted }));
  return { changed: total.counted, limit: limit.maxChangedLines, excludedPathLines: total.excluded, mechanical: declared, over: total.counted > limit.maxChangedLines };
}

/** @param {string|undefined} patch @returns {{removed: number, added: number, skips: number}} */
function assertionCounts(patch) {
  const lines = changedLines(patch);
  const count = (sign, re) => lines.filter((l) => l[0] === sign && !COMMENTED.test(l.slice(1).trim()) && re.test(l)).length;
  return { removed: count('-', ASSERTION), added: count('+', ASSERTION), skips: count('+', SKIP_OR_ONLY) };
}

/**
 * The diff-shape rules (policy diffShape). Under a test path, a skip/only added or a file losing net assertions needs a
 * human; assertions only move between files in a test port, where a deleted legacy test's assertions must be re-added in
 * the port target. A test port in the same diff as a production edit needs a human too: one kind of change per PR.
 * @param {{path: string, status: string, patch?: string, from?: string}[]} files @param {object} policy
 * @returns {{rule: string, path: string, detail: string}[]}
 */
function diffShapeGates(files, policy) {
  const ds = policy.diffShape || {};
  const port = ds.testPort || {};
  const gates = [];
  const deleted = [];
  const ported = [];
  const production = [];
  let lost = 0;
  let readded = 0;
  for (const f of files) {
    const p = norm(f.path);
    const from = f.from ? norm(f.from) : undefined;
    const paths = [p, from].filter(Boolean);
    if (paths.some((q) => matchesAny(q, ds.productionPaths))) production.push(p);
    const legacyGone = f.status === 'D' && matchesAny(p, port.from);
    if (legacyGone || (from && matchesAny(from, port.from))) deleted.push(from || p);
    const c = assertionCounts(f.patch);
    if (matchesAny(p, port.to) && (f.status === 'A' || from || c.added > c.removed)) ported.push(p);
    if (from && TEST_FILE.test(from) && matchesAny(from, ds.testPaths) && !(TEST_FILE.test(p) && matchesAny(p, ds.testPaths))) {
      gates.push({ rule: 'test-weakening', path: from, detail: `${TEST_WEAKENED}: test file renamed out of the test paths (to ${p})` });
      continue;
    }
    if (!paths.some((q) => matchesAny(q, ds.testPaths))) continue;
    if (c.skips) gates.push({ rule: 'test-weakening', path: p, detail: `${TEST_WEAKENED}: ${c.skips} skip/only added` });
    if (legacyGone) { lost += c.removed; continue; }
    if (matchesAny(p, port.to)) readded += Math.max(0, c.added - c.removed);
    if (c.removed > c.added) gates.push({ rule: 'test-weakening', path: p, detail: `${TEST_WEAKENED}: ${c.removed - c.added} net assertion(s) removed in this file` });
  }
  if (lost > readded) {
    gates.push({ rule: 'test-weakening', path: '(deleted legacy tests)', detail: `${TEST_WEAKENED}: ${lost - readded} assertion(s) of deleted legacy tests not re-added in the port target` });
  }
  if (deleted.length && ported.length && production.length) {
    const shown = production.slice(0, 3).join(', ') + (production.length > 3 ? ', ...' : '');
    gates.push({ rule: 'one-kind-of-change', path: '(whole diff)', detail: `test port bundled with production edits; split into separate PRs (${shown})` });
  }
  return gates;
}

const UNREADABLE_PATH = /^"|[\x00-\x1f\x7f]/;

/**
 * Pure classifier.
 * @param {{path: string, status: string, patch?: string, before?: string, after?: string, from?: string}[]} files status: A | M | D | R
 * @param {Record<string, {added: number, deleted: number}>} diffStat per path
 * @param {object} policy parsed policy/autonomy.json
 * @param {{mechanical?: {sha: string, subject: string, reason: string, diffStat: Record<string, {added: number, deleted: number}>}[]}} [o]
 * @returns {{tier: 'humanGate'|'autoVisual'|'auto', gates: {rule: string, path: string, detail: string}[], tamper: {path: string, detail: string}[], holdout: {path: string, detail: string}[], size: ReturnType<typeof measureSize>}}
 */
function classifyDiff(files, diffStat, policy, o = {}) {
  const gates = [];
  const tamper = [];
  const holdout = [];
  let visual = false;
  const hg = policy.humanGate || {};
  for (const f of files) {
    const p = norm(f.path);
    const paths = [p, f.from && norm(f.from)].filter(Boolean);
    const stat = (diffStat && diffStat[f.path]) || (diffStat && diffStat[p]) || { added: 0, deleted: 0 };
    for (const q of paths) if (UNREADABLE_PATH.test(q)) gates.push({ rule: 'unreadable-path', path: JSON.stringify(q), detail: 'quoted or control-character path: cannot be matched against the policy (fail closed)' });
    for (const q of paths) if (matchesAny(q, hg.paths)) gates.push({ rule: 'path', path: q, detail: q === p ? 'human-gated path' : `human-gated path (renamed to ${p})` });
    if (p === 'package.json') {
      const fields = packageGateFields(f, hg.packageJsonFields || ['version', 'dependencies']);
      if (fields.length) gates.push({ rule: 'package-json', path: p, detail: `changes ${fields.join(', ')}` });
    }
    const ceilingPath = paths.find((q) => matchesAny(q, hg.ceilingFiles));
    if (ceilingPath) {
      const loosened = f.status === 'D' ? ['(ceiling file deleted)'] : ceilingPath !== p ? [`(ceiling file renamed to ${p})`] : ceilingLoosening(f.before, f.after);
      if (loosened.length) gates.push({ rule: 'loc-ceiling', path: ceilingPath, detail: `ratchet ceiling loosened (split the file or function instead): ${loosened.join('; ')}` });
    }
    const allowlistPath = paths.find((q) => matchesAny(q, hg.allowlistFiles));
    if (allowlistPath) {
      const grown = f.status === 'D' ? ['(allowlist deleted)'] : allowlistPath !== p ? [`(allowlist renamed to ${p})`] : allowlistGrowth(f.before, f.after);
      if (grown.length) gates.push({ rule: 'frozen-allowlist', path: allowlistPath, detail: `frozen-file allowlist loosened (port the file to TypeScript instead): ${grown.join('; ')}` });
    }
    for (const rule of hg.contentRules || []) {
      const rulePaths = rule.paths || (rule.path ? [rule.path] : []);
      if (!paths.some((q) => matchesAny(q, rulePaths))) continue;
      if (rule.changedLinePattern && changedLines(f.patch).some((l) => new RegExp(rule.changedLinePattern).test(l))) {
        gates.push({ rule: rule.id, path: p, detail: rule.reason || rule.id });
      }
      if (rule.minDeletedLines && stat.deleted > rule.minDeletedLines) {
        gates.push({ rule: rule.id, path: p, detail: `${stat.deleted} deleted lines (> ${rule.minDeletedLines}): ${rule.reason || ''}`.trim() });
      }
    }
    const fromProtected = Boolean(f.from) && matchesAny(norm(f.from), policy.protectedTests);
    if (fromProtected && !matchesAny(p, policy.protectedTests)) {
      tamper.push({ path: norm(f.from), detail: `protected test file renamed away (to ${p})` });
    } else if (matchesAny(p, policy.protectedTests)) {
      if (f.status === 'D') tamper.push({ path: p, detail: 'protected test file deleted' });
      else if (f.status === 'R' && !f.from) tamper.push({ path: p, detail: 'protected test file renamed (source unknown)' });
      else {
        const { removed, added } = assertionCounts(f.patch);
        if (removed > added) tamper.push({ path: p, detail: `${removed - added} net assertion(s) removed` });
      }
    }
    for (const q of paths) {
      if (!matchesAny(q, policy.protectedTests)) continue;
      const verb = { A: 'added', D: 'deleted', R: 'renamed' }[f.status] || 'modified';
      let detail = `holdout file ${verb}`;
      if (q === p && /(^|\/)parity-ledger\.json$/.test(q) && f.status !== 'D') {
        const weak = ledgerWeakening(f.before, f.after);
        if (weak.length) detail += `; weakens the ledger: ${weak.join('; ')}`;
      }
      holdout.push({ path: q, detail });
    }
    if (matchesAny(p, policy.autoVisual)) visual = true;
  }
  gates.push(...diffShapeGates(files, policy));
  for (const q of Object.keys(diffStat || {})) if (UNREADABLE_PATH.test(q)) gates.push({ rule: 'unreadable-path', path: JSON.stringify(q), detail: 'quoted or control-character path in the diff stat (fail closed)' });
  const size = measureSize(diffStat, policy, o.mechanical);
  if (size.over) {
    gates.push({ rule: 'pr-size', path: '(whole diff)', detail: `${size.changed} changed lines exceed the ${size.limit}-line limit (split the PR; only lockfiles and pure renames are not counted)` });
  }
  const tier = gates.length || holdout.length || tamper.length ? 'humanGate' : visual ? 'autoVisual' : policy.default || 'auto';
  return { tier, gates, tamper, holdout, size };
}

const TIER_RANK = { auto: 0, autoVisual: 1, humanGate: 2 };
/** @param {string} tier @returns {number} higher is stricter; an unknown tier ranks strictest */
const tierRank = (tier) => (tier in TIER_RANK ? TIER_RANK[tier] : 3);

/**
 * Whether a classified branch may land without (more) maintainer approval. Holdout files need their own, reasoned
 * approval: --allow-human-gate alone never lets an agent edit the tests that judge it.
 * @param {{gates: {path: string}[], holdout: {path: string}[]}} cls
 * @param {{allowHumanGate?: boolean, holdoutReason?: string}} o
 * @param {object} policy @returns {string[]} why it is refused (empty = may land)
 */
function refusals(cls, o, policy) {
  const out = [];
  if (cls.holdout.length && !o.holdoutReason) out.push('holdout files changed: rerun with --allow-holdout-edit "<reason>" once the maintainer approved');
  const other = cls.gates.filter((g) => !matchesAny(g.path, policy.protectedTests));
  if (other.length && !o.allowHumanGate) out.push('human-gated paths changed: rerun with --allow-human-gate once the maintainer approved');
  return out;
}

/**
 * The server-side verdict: auto and autoVisual pass on their own; humanGate, or any gate, holdout or tamper finding,
 * passes only while the PR carries the human-approved label.
 * @param {{tier: string, gates: {path: string, detail: string}[], holdout: {path: string, detail: string}[], tamper: {path: string, detail: string}[]}} cls
 * @param {string[]} labels the PR's current label names
 * @returns {{pass: boolean, needsHuman: boolean, approved: boolean, reasons: string[]}}
 */
function gateVerdict(cls, labels) {
  const reasons = [
    ...cls.gates.map((g) => `gate \`${g.path}\`: ${g.detail}`),
    ...cls.holdout.map((h) => `holdout \`${h.path}\`: ${h.detail}`),
    ...cls.tamper.map((t) => `tamper \`${t.path}\`: ${t.detail}`),
  ];
  const needsHuman = tierRank(cls.tier) >= tierRank('humanGate') || reasons.length > 0;
  if (needsHuman && !reasons.length) reasons.push(`tier \`${cls.tier}\``);
  const approved = (labels || []).some((l) => String(l).toLowerCase() === APPROVAL_LABEL);
  return { pass: !needsHuman || approved, needsHuman, approved, reasons };
}

// ---- git plumbing --------------------------------------------------------------------------------------------------

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  return { ok: r.status === 0, out: (r.stdout || '').replace(/\s+$/, ''), err: (r.stderr || r.error?.message || '').trim() };
}

/**
 * A git read whose output is evidence: a failure throws instead of reading as empty output (an empty diff).
 * @param {typeof git} run @param {string} cwd @param {...string} args @returns {string}
 */
function gitEvidence(run, cwd, ...args) {
  const r = run(cwd, ...args);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.err}`);
  return r.out;
}

/**
 * `git diff --name-status -z`: NUL-separated status and path tokens; R (rename) and C (copy) carry source then target.
 * @param {string} text @returns {{status: string, path: string, from?: string}[]}
 */
function parseNameStatus(text) {
  const t = String(text).split('\0');
  const out = [];
  for (let i = 0; i < t.length; i++) {
    if (!t[i]) continue;
    const status = t[i][0];
    if (status === 'R' || status === 'C') {
      const [src, dst] = [t[i + 1], t[i + 2]];
      i += 2;
      out.push(status === 'R' ? { status, path: dst, from: src } : { status, path: dst });
    } else out.push({ status, path: t[++i] });
  }
  return out;
}

/**
 * `git diff --numstat -z`: `added\tdeleted\tpath\0`, or `added\tdeleted\t\0from\0to\0` for a rename or copy.
 * @param {string} text @returns {Record<string, {added: number, deleted: number}>} keyed by the target path
 */
function parseNumstat(text) {
  const stat = {};
  const t = String(text).split('\0');
  for (let i = 0; i < t.length; i++) {
    if (!t[i]) continue;
    const [a, d, ...rest] = t[i].split('\t');
    let p = rest.join('\t');
    if (p === '') { p = t[i + 2]; i += 2; }
    if (p !== undefined) stat[p] = { added: Number(a) || 0, deleted: Number(d) || 0 };
  }
  return stat;
}

/**
 * Commits in base..branch that declare themselves mechanical with a `<trailer>: <reason>` trailer, with their own numstat
 * (listed for the reviewer, never subtracted from the size count).
 * @param {string} root @param {string} base @param {string} branch @param {object} policy @param {typeof git} [run]
 */
function mechanicalCommits(root, base, branch, policy, run = git) {
  const key = sizeLimit(policy).mechanicalTrailer;
  const log = gitEvidence(run, root, 'log', '--no-merges', `--format=%H%x1f%s%x1f%(trailers:key=${key},valueonly,separator=%x1d)%x1e`, `${base}..${branch}`);
  return log.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [sha, subject, trailers] = r.split('\x1f');
    return { sha, subject, reason: String(trailers || '').split('\x1d')[0].trim() };
  }).filter((m) => m.reason).map((m) => ({ ...m, diffStat: parseNumstat(gitEvidence(run, root, 'show', '--numstat', '-z', '--format=', '-M', m.sha)) }));
}

/**
 * Everything classifyDiff needs for base...branch. Before/after contents come from the merge base, so commits that landed
 * on base after the branch forked never read as the branch's own change. Every read is required evidence and a failed one
 * throws; only the side a status says is absent (before of an add or copy, after of a delete) is left undefined.
 * @param {string} root @param {string} base @param {string} branch @param {object} policy @param {typeof git} [run]
 */
function gatherDiff(root, base, branch, policy, run = git) {
  const read = (...args) => gitEvidence(run, root, ...args);
  const range = `${base}...${branch}`;
  const mb = read('merge-base', base, branch);
  const files = parseNameStatus(read('diff', '--name-status', '-z', '-M', range));
  const diffStat = parseNumstat(read('diff', '--numstat', '-z', '-M', range));
  const hg = policy.humanGate || {};
  const needPatch = (p) => matchesAny(p, policy.protectedTests) || matchesAny(p, (policy.diffShape || {}).testPaths)
    || (hg.contentRules || []).some((r) => matchesAny(p, r.paths || [r.path]));
  for (const f of files) {
    if (needPatch(f.path) || (f.from && needPatch(f.from))) f.patch = read('diff', '-M', '-U0', range, '--', ...[f.from, f.path].filter(Boolean));
    if (f.path === 'package.json' || matchesAny(f.path, hg.ceilingFiles) || matchesAny(f.path, hg.allowlistFiles) || (matchesAny(f.path, policy.protectedTests) && /\.json$/.test(f.path))) {
      if (f.status !== 'A' && f.status !== 'C') f.before = read('show', `${mb}:${f.from || f.path}`);
      if (f.status !== 'D') f.after = read('show', `${branch}:${f.path}`);
    }
  }
  return { files, diffStat, mechanical: mechanicalCommits(root, base, branch, policy, run) };
}

module.exports = {
  APPROVAL_LABEL, MIN_REASON, globToRegExp, matchesAny, ledgerWeakening, ceilingLoosening, allowlistGrowth, sizeLimit,
  measureSize, classifyDiff, tierRank, refusals, gateVerdict, git, parseNameStatus, parseNumstat, mechanicalCommits, gatherDiff,
};
