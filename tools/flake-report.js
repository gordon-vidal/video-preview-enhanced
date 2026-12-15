'use strict';
// node tools/flake-report.js [--dir <out dir>]... [--min-runs N] [--json] [--scenarios]
// Flake detection over saved run reports: layers 1-2 (test/out/{unit,engine}-*.json, one entry per test file)
// and layer 4 (test/vscode/out/scenarios-*.json, one entry per `scenario/case/result`). A test is flaky when
// the same clean commit has both a pass and a fail; the report also gives fail rates and quarantine candidates.
// --scenarios prints the per-check fail rates of the saved layer-4 runs instead (the nightly history report).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SCENARIO_DIR = path.join(ROOT, 'test', 'vscode', 'out');
const DEFAULT_DIRS = [path.join(ROOT, 'test', 'out'), SCENARIO_DIR];
const QUARANTINE = { minRuns: 5, minRate: 0.1 };

/** @param {string} [cwd] @returns {{ commit: string | null, branch: string | null, dirty: boolean }} */
function gitInfo(cwd = ROOT) {
  const git = (args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10000 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const status = git(['status', '--porcelain', '--untracked-files=no']);
  return { commit: git(['rev-parse', 'HEAD']), branch: git(['rev-parse', '--abbrev-ref', 'HEAD']), dirty: status === null ? true : status !== '' };
}

/**
 * @typedef {{ name: string, ok: boolean, skipped: boolean }} Outcome
 * @typedef {{ suite: string, file: string, started: string, commit: string | null, branch: string | null, dirty: boolean, outcomes: Outcome[] }} Run
 */

/** One outcome per test name: failed if any attempt failed, skipped only if every attempt was skipped. @returns {Outcome[]} */
function collapse(entries) {
  const byName = new Map();
  for (const { name, ok, skipped } of entries) {
    const prev = byName.get(name);
    if (!prev) byName.set(name, { name, ok, skipped });
    else byName.set(name, { name, ok: prev.ok && ok, skipped: prev.skipped && skipped });
  }
  return [...byName.values()];
}

/** @param {any} json @param {string} file @returns {Run | null} */
function normalize(json, file) {
  if (!json || typeof json !== 'object') return null;
  const base = { file, started: String(json.started || ''), commit: json.commit || null, branch: json.branch || null, dirty: json.commit ? Boolean(json.dirty) : true };
  if (Array.isArray(json.tests)) {
    const entries = json.tests.filter((t) => t && typeof t.name === 'string')
      .map((t) => ({ name: t.name, ok: Boolean(t.ok), skipped: Boolean(t.skipped) }));
    return { ...base, suite: `l3:${json.suite || 'legacy'}`, outcomes: collapse(entries) };
  }
  if (Array.isArray(json.results) && typeof json.layer === 'string') {
    const entries = json.results.filter((r) => r && typeof r.file === 'string')
      .map((r) => ({ name: r.file, ok: Boolean(r.ok), skipped: Boolean(r.skipped) }));
    return { ...base, suite: json.layer, outcomes: collapse(entries) };
  }
  return null;
}

/** @param {string[]} dirs @returns {Run[]} runs, oldest first */
function loadRuns(dirs) {
  const runs = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((f) => /^(?:unit|engine|scenarios)-.*\.json$/.test(f)).sort()) {
      try {
        const run = normalize(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')), path.join(dir, file));
        if (run) runs.push(run);
      } catch (error) {
        console.error(`Skipping ${file}: ${error.message}`);
      }
    }
  }
  return runs.sort((a, b) => a.started.localeCompare(b.started));
}

/**
 * Same-commit evidence needs a clean tree (a dirty run may differ from its commit); fail rates use every run.
 * @param {Run[]} runs
 * @param {{ minRuns?: number, minRate?: number }} [opts]
 */
function analyze(runs, opts = {}) {
  const minRuns = opts.minRuns ?? QUARANTINE.minRuns;
  const minRate = opts.minRate ?? QUARANTINE.minRate;
  const stats = new Map();
  for (const run of runs) {
    for (const o of run.outcomes) {
      if (o.skipped) continue;
      const key = `${run.suite}\u0000${o.name}`;
      let s = stats.get(key);
      if (!s) stats.set(key, (s = { suite: run.suite, name: o.name, total: 0, failed: 0, lastFailed: false, commits: new Map(), branches: new Set() }));
      s.total++;
      if (!o.ok) s.failed++;
      s.lastFailed = !o.ok;
      if (!o.ok && run.branch) s.branches.add(run.branch);
      if (run.commit && !run.dirty) {
        const c = s.commits.get(run.commit) || { pass: 0, fail: 0 };
        c[o.ok ? 'pass' : 'fail']++;
        s.commits.set(run.commit, c);
      }
    }
  }
  const rows = [...stats.values()].map((s) => {
    const mixedCommits = [...s.commits].filter(([, c]) => c.pass && c.fail).map(([commit]) => commit);
    const rate = s.failed / s.total;
    const mixedRuns = s.failed > 0 && s.failed < s.total;
    const flaky = mixedCommits.length > 0;
    const quarantine = (flaky && (mixedCommits.length >= 2 || s.total >= minRuns))
      || (mixedRuns && s.total >= minRuns && rate >= minRate && s.failed >= 2);
    return { suite: s.suite, name: s.name, total: s.total, failed: s.failed, rate, flaky, mixedCommits, quarantine, alwaysFails: s.failed === s.total, lastFailed: s.lastFailed };
  });
  rows.sort((a, b) => Number(b.flaky) - Number(a.flaky) || b.rate - a.rate || b.total - a.total || a.name.localeCompare(b.name));
  return { runs: runs.length, rows };
}

/** @param {ReturnType<typeof analyze>} report @returns {string} */
function format(report) {
  const out = [`# Flake report (${report.runs} saved runs)`, ''];
  const flaky = report.rows.filter((r) => r.flaky);
  const broken = report.rows.filter((r) => r.alwaysFails && r.total >= 2 && !r.flaky);
  const noisy = report.rows.filter((r) => !r.flaky && !r.alwaysFails && r.failed > 0);
  const line = (r) => `- ${r.failed}/${r.total} (${(100 * r.rate).toFixed(1)}%) \`${r.name}\` [${r.suite}]${r.flaky ? `, mixed on ${r.mixedCommits.length} commit${r.mixedCommits.length > 1 ? 's' : ''}` : ''}${r.quarantine ? ' **quarantine candidate**' : ''}`;
  out.push(`## Flaky: pass and fail on the same clean commit (${flaky.length})`, ...(flaky.length ? flaky.map(line) : ['none']), '');
  out.push(`## Intermittent across commits (${noisy.length})`, ...(noisy.length ? noisy.map(line) : ['none']), '');
  out.push(`## Failing every run, not flaky (${broken.length})`, ...(broken.length ? broken.map(line) : ['none']), '');
  const q = report.rows.filter((r) => r.quarantine);
  out.push(`Quarantine candidates: ${q.length ? q.map((r) => `\`${r.name}\``).join(', ') : 'none'}`);
  return out.join('\n');
}

/** @param {string} dir @returns {{ tests: any[] }[]} saved layer-4 runs, newest first */
function readHistory(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((file) => /^scenarios-.*\.json$/.test(file)).sort().reverse().flatMap((file) => {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      return Array.isArray(run.tests) ? [run] : [];
    } catch (error) {
      console.error(`Skipping ${file}: ${error.message}`);
      return [];
    }
  });
}

function rates(history, limit = Infinity) {
  const counts = new Map();
  for (const { tests } of history) {
    const ran = new Map();
    for (const test of tests) {
      if (!test.skipped) ran.set(test.name, !test.ok || ran.get(test.name));
    }
    for (const [name, failed] of ran) {
      if (!counts.has(name)) counts.set(name, { failed: 0, total: 0 });
      const count = counts.get(name);
      if (count.total >= limit) continue;
      count.total++;
      if (failed) count.failed++;
    }
  }
  return counts;
}

/**
 * The label for a check that failed now, from its outcomes in `history` (newest run first, this run included): failing every
 * recent run or the last three in a row is a regression; failures mixed with passes are flaky; one failure is neither.
 * @returns {string | null}
 */
function failLabel(history, name, limit = 10) {
  const failedRuns = [];
  for (const { tests } of history) {
    if (failedRuns.length >= limit) break;
    const mine = tests.filter((test) => test.name === name && !test.skipped);
    if (mine.length) failedRuns.push(mine.some((test) => !test.ok));
  }
  let streak = 0;
  while (streak < failedRuns.length && failedRuns[streak]) streak++;
  const failed = failedRuns.filter(Boolean).length;
  if (streak >= 2 && (streak === failedRuns.length || streak >= 3)) return `regression (failed the last ${streak} of ${failedRuns.length} recent runs)`;
  if (failed >= 2) return `flaky (${failed}/${failedRuns.length} recent runs)`;
  return null;
}

function printReport(history) {
  const rows = [...rates(history)].sort(([a, x], [b, y]) =>
    y.failed / y.total - x.failed / x.total || y.total - x.total || a.localeCompare(b));
  console.log(`Layer 3 fail rates over ${history.length} saved runs`);
  for (const [name, { failed, total }] of rows) {
    console.log(`${failed}/${total} (${(100 * failed / total).toFixed(1)}%) ${name}`);
  }
}

/** @param {string[]} argv */
function main(argv) {
  const dirs = [];
  let minRuns;
  let json = false;
  let scenarios = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') dirs.push(path.resolve(argv[++i]));
    else if (argv[i] === '--min-runs') minRuns = Number(argv[++i]);
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '--scenarios') scenarios = true;
    else { console.error(`unknown argument ${argv[i]}`); return 2; }
  }
  if (scenarios) {
    printReport((dirs.length ? dirs : [SCENARIO_DIR]).flatMap(readHistory));
    return 0;
  }
  const report = analyze(loadRuns(dirs.length ? dirs : DEFAULT_DIRS), { minRuns });
  console.log(json ? JSON.stringify(report, null, 1) : format(report));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { gitInfo, normalize, loadRuns, analyze, format, readHistory, failLabel, printReport };
