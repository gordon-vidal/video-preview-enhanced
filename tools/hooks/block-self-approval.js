#!/usr/bin/env node
'use strict';
// Agents never sign off their own work: blocks adding the human-approved label (the Policy gate's approval, see
// docs/FACTORY.md) on edit or create, approving a PR review, `gh pr merge --admin`, API writes to rulesets, statuses,
// reviews, checks or branch protection, and API writes with a body or labels to an issue or pull request. Reads stay allowed. Exit 2 + stderr = block; exit 0 = no opinion.

const { words, base, isPowerShell, splitSegments, WRAPPERS, SHELL_WRAPPERS, runHook } = require('./block-visible-launch');

const APPROVAL = /human-approved/i;
const GUARDED_ENDPOINT = /(^|\/)(rulesets|statuses|reviews|check-runs|check-suites|protection)(\/|\?|$)/i;
const LABELS_ENDPOINT = /(^|\/)labels(\/|\?|$)/i;
const ISSUE_OR_PULL = /(^|\/)(issues|pulls)\/[^/?]+/i;
const GUARDED_MUTATION = /\b(addPullRequestReview|submitPullRequestReview|addLabelsToLabelable|createRepositoryRuleset|updateRepositoryRuleset|deleteRepositoryRuleset|createCheckRun|updateCheckRun|createBranchProtectionRule|updateBranchProtectionRule|deleteBranchProtectionRule)\b/;
const API_VALUE_FLAGS = new Set(['-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header', '--input', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);
const API_BODY_FLAGS = /^(-f|-F|--field|--raw-field|--input)(=|$)|^-[fF]./;
const HTTP_CLIENTS = new Set(['curl', 'wget', 'invoke-restmethod', 'irm', 'invoke-webrequest', 'iwr']);
const HTTP_WRITE = /(-X|--request|-Method)[\s=]*['"]?(POST|PUT|PATCH|DELETE)\b|\s(-d|--data[\w-]*|-Body|--post-data)(\s|=)/i;

/** @param {string[]} args the words after `gh api` @returns {{endpoint: string, method: string, body: boolean}} */
function apiCall(args) {
  let endpoint = '';
  let method = '';
  let body = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.match(/^(--method|-X)=?(.+)$/);
    if (eq && eq[2]) { method = eq[2]; continue; }
    if (API_BODY_FLAGS.test(a)) body = true;
    if (API_VALUE_FLAGS.has(a)) { if (a === '-X' || a === '--method') method = args[i + 1] || ''; i++; continue; }
    if (a.startsWith('-')) continue;
    if (!endpoint) endpoint = a;
  }
  return { endpoint, method: (method || (body ? 'POST' : 'GET')).toUpperCase(), body };
}

/** @param {string[]} args @returns {string[]} the values of every --label / -l flag */
function labelValues(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--label' || a === '-l') out.push(args[++i] || '');
    else if (a.startsWith('--label=')) out.push(a.slice(8));
    else if (/^-l./.test(a)) out.push(a.slice(2));
  }
  return out;
}

/** @param {string[]} w words of one `gh ...` command @returns {string|null} */
function ghViolation(w) {
  const [group, verb] = [String(w[1] || '').toLowerCase(), String(w[2] || '').toLowerCase()];
  const args = w.slice(1);
  const text = args.join(' ');
  if ((group === 'pr' || group === 'issue') && verb === 'edit' && args.some((a) => /^--add-label(=|$)/.test(a)) && APPROVAL.test(text)) {
    return `gh ${group} edit --add-label human-approved`;
  }
  if ((group === 'pr' || group === 'issue') && verb === 'create' && labelValues(args).some((l) => APPROVAL.test(l))) {
    return `gh ${group} create --label human-approved`;
  }
  if (group === 'pr' && verb === 'review' && args.some((a) => a === '--approve' || a === '-a')) return 'gh pr review --approve';
  if (group === 'pr' && verb === 'merge' && args.includes('--admin')) return 'gh pr merge --admin';
  if (group === 'api') {
    const { endpoint, method, body } = apiCall(args.slice(1));
    if (/^graphql$/i.test(endpoint)) return /\bmutation\b/i.test(text) && GUARDED_MUTATION.test(text) ? 'gh api graphql approval/ruleset/check mutation' : null;
    if (method === 'GET') return null;
    if (GUARDED_ENDPOINT.test(endpoint)) return `gh api ${method} ${endpoint}`;
    if (LABELS_ENDPOINT.test(endpoint) && APPROVAL.test(text)) return `gh api ${method} ${endpoint} (human-approved)`;
    if (ISSUE_OR_PULL.test(endpoint) && (body || /labels|human-approved/i.test(text))) return `gh api ${method} ${endpoint} (issue/pull request write)`;
  }
  return null;
}

/** @param {string} command @param {string} [toolName] @returns {string|null} what the command tries */
function violation(command, toolName) {
  for (const { text, heredocBody } of splitSegments(command, isPowerShell(command, toolName))) {
    let w = words(text).filter(Boolean);
    // Only leading VAR=value words are assignments; later ones are arguments (gh api -f query=...).
    while (w.length && /^[A-Za-z_]\w*=/.test(w[0])) w = w.slice(1);
    if (heredocBody && w.length && SHELL_WRAPPERS.has(base(w[0]))) {
      const inner = violation(heredocBody);
      if (inner) return inner;
    }
    while (w.length && (WRAPPERS.has(w[0].toLowerCase()) || /^[-/][A-Za-z]+$/.test(w[0]))) w = w.slice(1);
    if (w.length === 1 && /\s/.test(w[0])) {
      const inner = violation(w[0], toolName);
      if (inner) return inner;
      continue;
    }
    if (!w.length) continue;
    const prog = base(w[0]);
    if (prog === 'gh') {
      const hit = ghViolation(w);
      if (hit) return hit;
    } else if (HTTP_CLIENTS.has(prog) && /api\.github\.com/i.test(text) && HTTP_WRITE.test(` ${text}`)) {
      const url = (text.match(/api\.github\.com\/\S+/i) || [''])[0];
      if (GUARDED_ENDPOINT.test(url.replace(/['"]+$/, '')) || (LABELS_ENDPOINT.test(url) && APPROVAL.test(text))
        || (ISSUE_OR_PULL.test(url) && /labels|human-approved/i.test(text))) return `${prog} write to ${url}`;
    }
  }
  return null;
}

/** @param {string} command @param {string} [toolName] @returns {string|null} why the command is blocked */
function violationReason(command, toolName) {
  const hit = violation(command, toolName);
  if (!hit) return null;
  return `Blocked (${hit}): only the maintainer approves human-gated pull requests. Agents never add the ` +
    'human-approved label, approve reviews, merge with --admin, or write rulesets, statuses, reviews or checks. ' +
    'Open the PR (node tools/land.js <branch> --open-pr) and hand it to the maintainer; see docs/FACTORY.md.';
}

if (require.main === module) runHook(violationReason);

module.exports = { violation, violationReason };
