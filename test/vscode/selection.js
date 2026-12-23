'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { mightMatch, exactNames, isUnder } = require('./pattern');

/** Narrows the list to what --grep / --sub / a rerun can select; `resultText(scenario, step)` is the source that names a step's results. */
function selectScenarios(list, grep, sub, failed, resultText) {
  const includes = isUnder;
  const names = list.flatMap((s) => [s.name, ...s.steps.map((t) => t.case)]);
  const known = (text, fold) => names.some((n) => (fold ? n.toLowerCase() : n).includes(text));
  return list.flatMap((scenario) => {
    const steps = scenario.steps.flatMap((step) => {
      const base = `${scenario.name}/${step.case}`;
      const targets = failed && failed.filter((name) => includes(base, name) || includes(name, base));
      if (targets && !targets.length) return [];
      const all = !grep || grep.test(scenario.name) || grep.test(base);
      const context = { known, resultText: resultText ? resultText(scenario, step) : null };
      if ((!all && !mightMatch(base, grep, context)) || !mightMatch(base, sub, context)) return [];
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

/** resultText for selectScenarios: a step's case module (thin file) plus the shared helpers; null when unknown. @param {Record<string, string>} caseFiles case name -> module file */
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

function collectResults(base, results, selected, expected = []) {
  const kept = results.filter((r) => r.abort || r.skipped || selected(r.name))
    .map((r) => ({ ...r, name: r.name ? `${base}/${r.name}` : base }));
  const ran = new Set(kept.filter((r) => !r.skipped).map((r) => r.name));
  for (const name of expected) {
    if (!ran.has(name)) kept.push({ name, ok: false, problems: ['the selected result did not run'] });
  }
  return kept;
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

module.exports = { selectScenarios, resultSources, collectResults, rerunTargets, unstartedScenarios };
