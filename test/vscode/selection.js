'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { mightMatch, exactNames, isUnder } = require('./pattern');

const QUARANTINE_FILE = path.join(__dirname, 'quarantine.json');

/** @returns {{ id: string, reason: string, added: string, expires: string }[]} */
function loadQuarantine(file = QUARANTINE_FILE) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

/** A quarantined id covers that exact check and anything below it (id/...). */
function quarantineEntry(name, entries) {
  return entries.find((e) => name === e.id || name.startsWith(e.id + '/'));
}

/** @param {{ expires: string }[]} entries @param {Date} [now] entries whose expiry day has passed */
function expiredQuarantine(entries, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  return entries.filter((e) => e.expires < today);
}

function quarantineProblems(entries, now) {
  return expiredQuarantine(entries, now).map((e) =>
    `quarantine entry ${e.id} expired ${e.expires}: fix the check or renew the entry in test/vscode/quarantine.json`);
}

/** Throws when any entry is past its expiry: an expired quarantine must not keep hiding a failure. */
function assertQuarantineCurrent(entries, now) {
  const problems = quarantineProblems(entries, now);
  if (problems.length) throw new Error(problems.join('\n'));
  return entries;
}

/**
 * Quarantined checks stay in the report but stop gating: a failure keeps `ok: false` (flake history and
 * --rerun-failed must see it) and gains `quarantined` plus `quarantinedFailure: true`, which the runner's exit
 * code ignores. Setup aborts and skips are never quarantined.
 */
function tagQuarantined(results, entries) {
  return results.map((r) => {
    const entry = r.name && !r.skipped && !r.abort && quarantineEntry(r.name, entries);
    if (!entry) return r;
    return r.ok ? { ...r, quarantined: entry.reason } : { ...r, quarantined: entry.reason, quarantinedFailure: true };
  });
}

let committed;
/** The committed list; throws when an entry has expired. */
function committedQuarantine() {
  if (!committed) committed = assertQuarantineCurrent(loadQuarantine());
  return committed;
}

/**
 * Narrows the scenario list to what --grep / --sub / a rerun can select, so a scenario that cannot match is never
 * launched. `resultText(scenario, step)` returns the source that names a step's results (null when unknown):
 * an unanchored pattern that appears in none of it cannot match them.
 */
function selectScenarios(list, grep, sub, failed, resultText) {
  const includes = isUnder;
  return list.flatMap((scenario) => {
    const steps = scenario.steps.flatMap((step) => {
      const base = `${scenario.name}/${step.case}`;
      const targets = failed && failed.filter((name) => includes(base, name) || includes(name, base));
      if (targets && !targets.length) return [];
      const all = !grep || grep.test(scenario.name) || grep.test(base);
      const text = resultText ? resultText(scenario, step) : null;
      if ((!all && !mightMatch(base, grep, text)) || !mightMatch(base, sub, text)) return [];
      const keep = step.only && new RegExp(step.only);
      const drop = step.skip && new RegExp(step.skip);
      const requested = (name) => (all || grep.test(name)) && (!sub || sub.test(name)) &&
        (!targets || targets.some((target) => includes(name, target)));
      const selected = (result) => (!keep || keep.test(result)) && (!drop || !drop.test(result)) &&
        requested(result ? `${base}/${result}` : base);
      if (scenario.thin && !selected('')) return [];
      const exact = [...exactNames(grep), ...exactNames(sub)];
      const expected = [...new Set([...exact, ...(targets || [])])].filter((name) =>
        name.startsWith(base + '/') && requested(name));
      return [{ ...step, selected, expected }];
    });
    return steps.length ? [{ ...scenario, steps }] : [];
  });
}

const SHARED_SOURCES = ['lib.js', 'suite.js', 'thin-actions.js'];

/**
 * resultText for selectScenarios: the source that names a step's results, i.e. its case module (a thin step's
 * file) plus the shared helpers; null when the step's file is unknown.
 * @param {Record<string, string>} caseFiles case name -> module file
 */
function resultSources(caseFiles) {
  const cache = new Map();
  const read = (file) => {
    if (!cache.has(file)) cache.set(file, fs.readFileSync(file, 'utf8'));
    return cache.get(file);
  };
  return (scenario, step) => {
    const file = scenario.thin ? path.join(__dirname, 'thin', `${scenario.name}.js`) : caseFiles[step.case];
    return file ? [file, ...SHARED_SOURCES.map((name) => path.join(__dirname, name))].map(read).join('\n') : null;
  };
}

function collectResults(base, results, selected, expected = [], quarantine = committedQuarantine()) {
  const kept = results.filter((r) => r.abort || r.skipped || selected(r.name))
    .map((r) => ({ ...r, name: r.name ? `${base}/${r.name}` : base }));
  const ran = new Set(kept.filter((r) => !r.skipped).map((r) => r.name));
  const tagged = tagQuarantined(kept, quarantine);
  for (const name of expected) {
    if (!ran.has(name)) tagged.push({ name, ok: false, problems: ['the selected result did not run'] });
  }
  return tagged;
}

function rerunTargets(report) {
  // An aborting error names no check of its own: rerun its case. The regex covers reports saved before `abort`.
  const legacy = /\/(?:error|rs_sync_200s\.mkv)$/;
  const owner = (r) => (r.abort || legacy.test(r.name)
    ? r.name.split('/').slice(0, 2).join('/') : r.name.replace(/\/webgl2$/, ''));
  return [...new Set([...(report.unstarted || []), ...report.tests.filter((r) => !r.ok).map(owner)])];
}

function unstartedScenarios(selected, completed) {
  const ran = new Set(completed.map((s) => s.name));
  return selected.filter((s) => !ran.has(s.name)).map((s) => s.name);
}

module.exports = { loadQuarantine, quarantineEntry, expiredQuarantine, quarantineProblems, assertQuarantineCurrent, committedQuarantine, tagQuarantined, selectScenarios, resultSources, collectResults, rerunTargets, unstartedScenarios };
