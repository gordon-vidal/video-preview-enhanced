#!/usr/bin/env node
'use strict';
// The ruleset drift sensor (.github/workflows/ruleset-drift.yml; docs/FACTORY.md, "The main ruleset"): reads the live
// main ruleset from GitHub and fails on any semantic difference from config/github-main-ruleset.json. Order never
// counts (rules, checks, include patterns, merge methods, bypass actors); read-only fields GitHub adds are dropped, and
// a rule parameter the file leaves out is compared against GitHub's default for it.
// Usage: node tools/check-ruleset.js [--repo owner/name] [--id <ruleset id>] [--file <tracked json>] [--live-json <file>]
//   --repo defaults to $GITHUB_REPOSITORY, else the repository of the current checkout (gh's default);
//   without --id the ruleset is found by the file's name; --live-json compares a saved `gh api` answer instead
//   (a ruleset, or a history version with its `state`)
// Exit: 0 same, 1 drift, 2 cannot read the whole ruleset (missing, no access, bypass list withheld) or usage.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TRACKED = 'config/github-main-ruleset.json';
const USAGE = 'usage: node tools/check-ruleset.js [--repo owner/name] [--id <ruleset id>] [--file <tracked json>] [--live-json <file>]';
const READ_ONLY = ['id', 'node_id', 'source', 'source_type', 'created_at', 'updated_at', '_links', 'current_user_can_bypass'];
// Rule parameters GitHub fills in when a PUT leaves them out (seen on every live and history version of the ruleset).
const PARAM_DEFAULTS = {
  pull_request: { required_reviewers: [], require_extra_approval_for_unattributed_changes: true },
};

class CannotRead extends Error {}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const json = (v) => JSON.stringify(v);

/** Arrays of plain values sort; objects get sorted keys, so JSON text compares by meaning. @param {unknown} v @returns {unknown} */
function canonical(v) {
  if (Array.isArray(v)) {
    const items = v.map(canonical);
    return items.every((x) => !isObject(x) && !Array.isArray(x)) ? items.sort((a, b) => json(a).localeCompare(json(b))) : items;
  }
  if (isObject(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}

/**
 * @param {Record<string, unknown>[]} list @param {(x: Record<string, unknown>) => string} key @param {string} what
 * @returns {Record<string, unknown>}
 */
function keyed(list, key, what) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const item of list) {
    const k = key(item);
    if (k in out) throw new Error(`${what} ${k} appears twice`);
    out[k] = item;
  }
  return out;
}

/**
 * The comparable form of a ruleset: read-only fields dropped, rules keyed by type, status checks by context, bypass
 * actors by type and id, parameter defaults filled in, every key and plain list sorted.
 * @param {Record<string, any>} rs @param {string} side @returns {Record<string, unknown>}
 */
function normalize(rs, side) {
  if (!isObject(rs)) throw new Error(`${side}: not a ruleset object`);
  const body = { ...rs };
  for (const k of READ_ONLY) delete body[k];
  const rules = keyed(Array.isArray(body.rules) ? body.rules : [], (r) => String(r.type), `${side}: rule`);
  for (const [type, rule] of Object.entries(rules)) {
    const params = { ...(PARAM_DEFAULTS[type] ?? {}), ...(/** @type {any} */ (rule).parameters ?? {}) };
    if (Array.isArray(params.required_status_checks)) {
      params.required_status_checks = keyed(params.required_status_checks, (c) => String(c.context), `${side}: required status check`);
    }
    rules[type] = Object.keys(params).length ? { parameters: params } : {};
  }
  body.rules = rules;
  if (Array.isArray(body.bypass_actors)) {
    body.bypass_actors = keyed(body.bypass_actors, (a) => `${a.actor_type}:${a.actor_id ?? ''}`, `${side}: bypass actor`);
  }
  return /** @type {Record<string, unknown>} */ (canonical(body));
}

/** @param {unknown} live @param {unknown} tracked @param {string} at @returns {string[]} */
function diffValues(live, tracked, at) {
  if (isObject(live) && isObject(tracked)) {
    return [...new Set([...Object.keys(live), ...Object.keys(tracked)])].sort().flatMap((k) => {
      const p = at ? `${at}.${k}` : k;
      if (!(k in live)) return [`${p}: missing on GitHub (the file has ${json(tracked[k])})`];
      if (!(k in tracked)) return [`${p}: only on GitHub (${json(live[k])}); not in the file`];
      return diffValues(live[k], tracked[k], p);
    });
  }
  return json(live) === json(tracked) ? [] : [`${at}: GitHub has ${json(live)}, the file has ${json(tracked)}`];
}

/**
 * @param {Record<string, any>} live the GET answer (a history version's `state` is unwrapped)
 * @param {Record<string, any>} tracked config/github-main-ruleset.json
 * @returns {string[]} one line per difference; empty when they mean the same
 */
function compareRulesets(live, tracked) {
  const ruleset = isObject(live) && isObject(live.state) && 'version_id' in live ? live.state : live;
  if (isObject(ruleset) && !('bypass_actors' in ruleset)) {
    throw new CannotRead('GitHub did not return bypass_actors: it shows them only to a token with write access to the ruleset, so this token cannot check the whole ruleset (docs/FACTORY.md, "The main ruleset")');
  }
  return diffValues(normalize(ruleset, 'GitHub'), normalize(tracked, 'the file'), '');
}

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
function parseArgs(argv, env = process.env) {
  const o = { repo: env.GITHUB_REPOSITORY || '', id: '', file: path.join(ROOT, TRACKED), liveJson: '' };
  const keys = { '--repo': 'repo', '--id': 'id', '--file': 'file', '--live-json': 'liveJson' };
  for (let i = 0; i < argv.length; i++) {
    const key = keys[argv[i]];
    if (!key || i + 1 >= argv.length) throw new Error(USAGE);
    o[key] = argv[++i];
  }
  if (o.id && !/^\d+$/.test(o.id)) throw new Error(`--id must be a number\n${USAGE}`);
  if (o.repo && !/^[\w.-]+\/[\w.-]+$/.test(o.repo)) throw new Error(`--repo must be owner/name\n${USAGE}`);
  return o;
}

/** @param {string} route @returns {any} */
function ghApi(route) {
  const r = spawnSync('gh', ['api', route], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (r.error) throw new CannotRead(`gh api ${route}: ${r.error.message} (is the GitHub CLI installed?)`);
  if (r.status !== 0) throw new CannotRead(`gh api ${route} exited ${r.status}: ${(r.stderr || r.stdout).trim()}`);
  return JSON.parse(r.stdout);
}

/** @param {ReturnType<typeof parseArgs>} o @param {Record<string, any>} tracked @returns {Record<string, any>} */
function fetchLive(o, tracked) {
  const repo = o.repo || '{owner}/{repo}';
  let id = o.id;
  if (!id) {
    const list = ghApi(`repos/${repo}/rulesets?includes_parents=false&per_page=100`);
    const named = (Array.isArray(list) ? list : []).filter((r) => r.name === tracked.name && r.source_type === 'Repository');
    if (named.length !== 1) throw new CannotRead(`expected one repository ruleset named "${tracked.name}" on ${repo}, found ${named.length}`);
    id = String(named[0].id);
  }
  return ghApi(`repos/${repo}/rulesets/${id}`);
}

function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  try {
    const tracked = JSON.parse(fs.readFileSync(o.file, 'utf8'));
    const live = o.liveJson ? JSON.parse(fs.readFileSync(o.liveJson, 'utf8')) : fetchLive(o, tracked);
    const diffs = compareRulesets(live, tracked);
    if (!diffs.length) {
      console.log(`ruleset "${tracked.name}" on GitHub matches ${path.relative(ROOT, o.file).replace(/\\/g, '/')}`);
      return 0;
    }
    console.error(`::error::ruleset "${tracked.name}" on GitHub differs from ${path.relative(ROOT, o.file).replace(/\\/g, '/')} (${diffs.length}):`);
    for (const d of diffs) console.error(`  ${d}`);
    console.error('Apply the file (docs/FACTORY.md, "The main ruleset") or change the file in a reviewed pull request.');
    return 1;
  } catch (err) {
    console.error(`::error::cannot check the ruleset: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { compareRulesets, normalize, parseArgs, CannotRead };
