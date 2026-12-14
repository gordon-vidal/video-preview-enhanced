#!/usr/bin/env node
'use strict';
// Read-only drift sensor (.github/workflows/ruleset-drift.yml): fails when the live ruleset named like
// config/github-main-ruleset.json means something else than the file. It only reads GitHub; it never repairs.
// Usage: node tools/check-ruleset.js [--repo owner/name] [--file <tracked json>] [--live-json <saved GET answer>]
//   --repo defaults to $GITHUB_REPOSITORY, else gh's repository for this checkout
// Exit: 0 same meaning, 1 drift, 2 cannot check (no such ruleset, no access, bypass list withheld) or usage.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TRACKED = 'config/github-main-ruleset.json';
const USAGE = 'usage: node tools/check-ruleset.js [--repo owner/name] [--file <tracked json>] [--live-json <saved GET answer>]';
const COMPARED = ['name', 'target', 'enforcement', 'conditions', 'bypass_actors', 'rules'];
// GitHub fills these in when a write leaves them out (seen on every live read of the ruleset).
const PARAM_DEFAULTS = {
  pull_request: { required_reviewers: [], require_extra_approval_for_unattributed_changes: true },
};

class CannotCheck extends Error {}

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const json = (v) => JSON.stringify(v);

/** Keys and list items sorted (no list in a ruleset is ordered), so equal meaning gives equal JSON. @param {unknown} v @returns {unknown} */
function canonical(v) {
  if (Array.isArray(v)) return v.map((x) => json(canonical(x))).sort().map((x) => JSON.parse(x));
  if (isObject(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}

/** @param {unknown} list @param {(x: Record<string, any>) => string} key @param {string} what @returns {Record<string, unknown>} */
function keyed(list, key, what) {
  if (!Array.isArray(list)) throw new CannotCheck(`${what}: not a list`);
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const item of list) {
    if (!isObject(item)) throw new CannotCheck(`${what}: ${json(item)} is not an object`);
    const k = key(item);
    if (Object.hasOwn(out, k)) throw new CannotCheck(`${what} ${k} appears twice`);
    out[k] = item;
  }
  return out;
}

/**
 * The comparable form: only the fields a ruleset write sets; rules keyed by type with GitHub's parameter defaults filled
 * in, status checks by context, bypass actors by type and id; every key and plain list sorted.
 * @param {Record<string, any>} rs @param {string} side @returns {Record<string, unknown>}
 */
function normalize(rs, side) {
  /** @type {Record<string, any>} */
  const body = Object.fromEntries(COMPARED.filter((k) => k in rs).map((k) => [k, rs[k]]));
  if ('rules' in body) {
    body.rules = keyed(body.rules, (r) => String(r.type), `${side}: rule`);
    for (const [type, rule] of Object.entries(body.rules)) {
      const params = { ...(Object.hasOwn(PARAM_DEFAULTS, type) ? PARAM_DEFAULTS[type] : {}), ...(/** @type {any} */ (rule).parameters ?? {}) };
      if ('required_status_checks' in params) {
        params.required_status_checks = keyed(params.required_status_checks, (c) => String(c.context), `${side}: required status check`);
      }
      body.rules[type] = Object.keys(params).length ? { parameters: params } : {};
    }
  }
  if ('bypass_actors' in body) {
    body.bypass_actors = keyed(body.bypass_actors, (a) => `${a.actor_type}:${a.actor_id ?? ''}`, `${side}: bypass actor`);
  }
  return /** @type {Record<string, unknown>} */ (canonical(body));
}

/** @param {unknown} live @param {unknown} tracked @param {string} at @returns {string[]} */
function diffValues(live, tracked, at) {
  if (isObject(live) && isObject(tracked)) {
    return [...new Set([...Object.keys(live), ...Object.keys(tracked)])].sort().flatMap((k) => {
      const p = at ? `${at}.${k}` : k;
      if (!Object.hasOwn(live, k)) return [`${p}: missing on GitHub (the file has ${json(tracked[k])})`];
      if (!Object.hasOwn(tracked, k)) return [`${p}: only on GitHub (${json(live[k])}), not in the file`];
      return diffValues(live[k], tracked[k], p);
    });
  }
  return json(live) === json(tracked) ? [] : [`${at}: GitHub has ${json(live)}, the file has ${json(tracked)}`];
}

/**
 * @param {unknown} live the GET answer for one ruleset
 * @param {unknown} tracked the parsed tracked file
 * @returns {string[]} one line per difference in meaning; empty when there is none
 */
function compareRulesets(live, tracked) {
  if (!isObject(tracked)) throw new CannotCheck('the file is not a ruleset object');
  const unchecked = Object.keys(tracked).filter((k) => !COMPARED.includes(k));
  if (unchecked.length) throw new CannotCheck(`the file sets ${unchecked.join(', ')}, which this checker does not compare`);
  if (!isObject(live)) throw new CannotCheck('GitHub did not return a ruleset object');
  // Trap: GitHub leaves bypass_actors out for anonymous reads and tokens without admin access; missing is not empty.
  if (!Array.isArray(live.bypass_actors)) {
    throw new CannotCheck('GitHub did not return bypass_actors, so this token cannot see the whole ruleset (it needs repository administration access)');
  }
  return diffValues(normalize(live, 'GitHub'), normalize(tracked, 'the file'), '');
}

/** @param {string} route @returns {unknown} */
function ghApi(route) {
  const r = spawnSync('gh', ['api', route], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (r.error) throw new CannotCheck(`gh api ${route}: ${r.error.message} (is the GitHub CLI installed?)`);
  if (r.status !== 0) throw new CannotCheck(`gh api ${route} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new CannotCheck(`gh api ${route} did not answer JSON`);
  }
}

/**
 * Finds the repository's own ruleset by name and reads it; GET requests only.
 * @param {string} repo owner/name, or '' for gh's repository of this checkout
 * @param {string} name @param {(route: string) => unknown} api @returns {unknown}
 */
function fetchLive(repo, name, api = ghApi) {
  const base = `repos/${repo || '{owner}/{repo}'}/rulesets`;
  const list = api(`${base}?includes_parents=false&per_page=100`);
  if (!Array.isArray(list)) throw new CannotCheck(`${base} did not answer a list`);
  const named = list.filter((r) => isObject(r) && r.name === name);
  if (named.length !== 1) throw new CannotCheck(`expected one ruleset named "${name}", GitHub has ${named.length}`);
  return api(`${base}/${named[0].id}`);
}

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
function parseArgs(argv, env = process.env) {
  const o = { repo: env.GITHUB_REPOSITORY || '', file: path.join(ROOT, TRACKED), liveJson: '' };
  /** @type {Record<string, keyof typeof o>} */
  const keys = { '--repo': 'repo', '--file': 'file', '--live-json': 'liveJson' };
  for (let i = 0; i < argv.length; i++) {
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) throw new Error(USAGE);
    o[key] = argv[++i];
  }
  if (o.repo && !/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error(`--repo must be owner/name\n${USAGE}`);
  return o;
}

/** @param {string} file @returns {unknown} */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new CannotCheck(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** @returns {number} the exit code */
function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const shown = path.relative(ROOT, o.file).replace(/\\/g, '/');
  try {
    const tracked = readJson(o.file);
    if (!isObject(tracked) || typeof tracked.name !== 'string') throw new CannotCheck(`${shown} has no ruleset name`);
    const live = o.liveJson ? readJson(o.liveJson) : fetchLive(o.repo, tracked.name);
    const diffs = compareRulesets(live, tracked);
    if (!diffs.length) {
      console.log(`ruleset "${tracked.name}" on GitHub matches ${shown}`);
      return 0;
    }
    console.error(`::error::ruleset "${tracked.name}" on GitHub differs from ${shown} (${diffs.length}):`);
    for (const d of diffs) console.error(`  ${d}`);
    console.error(`Re-apply ${shown} to GitHub by hand, or change the file in a reviewed pull request.`);
    return 1;
  } catch (err) {
    if (!(err instanceof CannotCheck)) throw err;
    console.error(`::error::cannot check the ruleset: ${err.message}`);
    return 2;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { compareRulesets, fetchLive, parseArgs, CannotCheck };
