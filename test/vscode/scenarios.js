#!/usr/bin/env node
'use strict';
// Layer 4 (docs/TESTING.md): user scenarios in real VS Code on hidden desktops, correctness only.
//
// See test/vscode/README.md for the command-line options and selection rules.
//
// A scenario (test/vscode/scenario_list.js) is one VS Code instance that runs several cases from
// test/vscode/cases one after another: before each, the test hook (src/debug-cmd.js, VPE_LOG only) sets
// that case's settings and environment, clears the stored state (as a fresh profile) and closes all
// editors. Results are named <scenario>/<case>/<result>.
//
// --parallel N   instances at once (default 1; see docs/TESTING.md for the measured result), each with
//                its own profile and hidden desktop
// --changed-files the files changed (from test/run.js --changed): scenarios by test/vscode/scenario_map.js,
//                each printed with the reason it was picked; --explain prints that and runs nothing
// A run ends with where the time went: launch / reset / exec / shutdown / retries (test/vscode/timing.js; also in the JSON),
// then the 10 slowest cases (total, open-to-first-picture and harness-wait seconds); the JSON has `cases` and `clips`.
//
// An instance whose pages get no WebGL2 is broken, not failing: it is named, its logs kept in out/nogl-*,
// and the scenario runs once more in a fresh instance (the results say so). A page error ends a wait at once.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const H = require('./hidden');
const lib = require('./lib');
const T = require('./timing');
const { formatFailureDump } = require('./diagnostics');
const { selectScenarios, resultSources, collectResults, committedQuarantine, rerunTargets, unstartedScenarios } = require('./selection');
const { readHistory, rates, printReport } = require('../../tools/l3-flakes');
const loadmon = require('../loadmon');
const { BUDGETS, DEFAULT: DEFAULT_BUDGET } = require('./budgets');
const TIMEOUT_RE = /TIMEOUT after|did not finish within/;

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const thin = flag('--thin') || flag('--serve');
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const { sleep, fwd } = H;

/** Every case module's cases by name. */
const extensionSettings = Object.assign({}, ...[].concat(require('../../package.json').contributes.configuration)
  .map((entry) => entry.properties));
const resetKeys = [...Object.keys(extensionSettings), 'files.associations'];
const thinDefaults = {
  'workbench.editorAssociations': {
    '*.mp4': 'videoPreviewEnhanced.playerOptional', '*.webm': 'videoPreviewEnhanced.playerOptional',
  },
};

const caseFiles = {};
function loadCases() {
  const dir = path.join(__dirname, 'cases');
  const all = {};
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js')).sort()) {
    for (const c of [].concat(require(path.join(dir, f)))) { all[c.name] = c; caseFiles[c.name] = path.join(dir, f); }
  }
  return all;
}

let hookSeq = 0;
/** Sends a hook line with an id and waits for "debug done <id>". */
async function hook(vs, obj, timeout = 10000) { // a hook answers in well under 1 s
  const id = `h${++hookSeq}`;
  const from = vs.mark();
  vs.send({ ...obj, id });
  const line = await vs.waitLog(new RegExp(`debug done ${id} `), { from, timeout, what: `hook ${Object.keys(obj)[0]}` });
  if (/failed/.test(line)) throw new Error(line);
  return line;
}

/**
 * Runs one scenario in one instance; returns its results and timing (test/vscode/timing.js). `carry` is what a
 * failed first instance cost (start time of the whole scenario, retry time so far): the returned `ms` is the
 * scenario's total wall time, the failed attempt and the wait before the retry counted as retryMs.
 */
async function runScenario(sc, ctx, attempt = 1, carry = { t0: Date.now(), retryMs: 0 }) {
  const { code, ff, cases } = ctx;
  const t0 = Date.now();
  const clock = T.phaseClock();
  let clockClosed = false; // a step still running after the budget ended the scenario must not charge a phase
  const phase = (p) => { if (!clockClosed) clock.to(p); };
  phase('launchMs');
  const noFf = H.noFfmpegEnv();
  const served = sc.thin && flag('--serve') && attempt === 1;
  const server = served ? require('./serve') : null;
  if (!served && flag('--serve')) await require('./serve').stop();
  const vs = server ? await server.acquire(code) : new H.HiddenCode({ code, keep: flag('--keep'), tag: 'vpe3', trustedInput: sc.thin && sc.steps.some((step) => ['audio-clock', 'keybinding'].includes(step.case)), env: { ...noFf, ...(sc.env || {}) }, settings: sc.settings });
  // Log waits are timed per case (vs.meter, set below) by wrapping the instance's method; the class stays as it is.
  const rawWaitLog = vs.waitLog.bind(vs);
  vs.waitLog = (re, o) => {
    const m = vs.meter;
    if (!m) return rawWaitLog(re, o);
    const t = Date.now();
    return rawWaitLog(re, o).finally(() => m.wait(Date.now() - t));
  };
  const results = [];
  const caseRecs = []; // per-case timing records (T.caseMeter)
  let meter = null;
  // The scenario's time budget (test/vscode/budgets.js): past it the scenario is ended and reported as TIMEOUT.
  const scale = Number(process.env.VPE_BUDGET_SCALE || process.env.VPE_TIME_SCALE || (process.env.CI ? 3 : 1));
  const budget = Math.round((sc.thin ? 120000 + sc.steps.length * 70000 : BUDGETS[sc.name] || DEFAULT_BUDGET) * scale);
  let expired = false;
  let where = 'starting VS Code';
  let curCase = { from: 0, dumped: false }; // the running case's first log line; its failure dump is printed once
  let budgetTimer;
  const budgetP = new Promise((_, rej) => { budgetTimer = setTimeout(() => rej(Object.assign(new Error('budget'), { budget: true })), budget); });
  budgetP.catch(() => {}); // handled by the race below
  const add = (r) => {
    if (expired) return; // a step still running after the budget ended the scenario
    if (!r.ok && (r.problems || []).some((p) => TIMEOUT_RE.test(p))) r.timeout = true;
    results.push(r);
    console.log(`${r.quarantinedFailure ? 'quar' : r.ok ? (r.skipped ? 'skip' : 'ok  ') : r.timeout ? 'TIMEOUT' : 'FAIL'} ${r.name}${r.skipped ? `: ${r.skipped}` : ''}${r.problems && r.problems.length ? `: ${r.problems.join('; ')}` : ''}`);
    if (!r.ok && !r.skipped) dumpFailure(r);
  };
  // A failed check explains itself (test/vscode/diagnostics.js): the first one of a case gets the page state and log, the others their expected/actual values.
  const dumpFailure = (r, waiting = null) => {
    const mismatches = r.mismatches || [];
    if (curCase.dumped && !mismatches.length && !waiting) return;
    const context = !curCase.dumped || !!waiting;
    curCase.dumped = true;
    vs.mark();
    r.diagnostic = formatFailureDump({ name: r.name, problems: r.problems, mismatches, lines: vs.lines, from: curCase.from, waiting, context });
    console.log(r.diagnostic);
  };
  let noGl = false;
  let interrupted;
  const continuations = [];
  let applied = {};
  let envApplied = {};
  try {
    await Promise.race([budgetP, (async () => {
    if (!served) {
      await vs.start();
      await vs.waitLog(/activated: module load/, { timeout: 45000, what: 'the extension activating' });
    }
    phase('resetMs');
    for (const step of sc.steps) {
      if (expired) break;
      where = `${sc.name}/${step.case}`;
      phase('resetMs');
      const c = cases[step.caseId || step.case];
      const base = `${sc.name}/${step.case}`;
      const ts = Date.now();
      curCase = { from: vs.mark(), dumped: false };
      try {
        if (!c) throw new Error(`no case named ${step.case}`);
        const useFf = step.ffmpeg !== undefined ? step.ffmpeg : !!c.ffmpeg;
        if (useFf && !ff) {
          const skipped = [{ ok: true, skipped: 'no ffmpeg', problems: [] }];
          for (const result of collectResults(base, skipped, () => true, step.expected)) add(result);
          continue;
        }
        if (sc.thin) {
          await hook(vs, { resetState: { full: true, closeEditors: true, settingsKeys: [...new Set([...resetKeys, ...Object.keys(applied)])] } });
          applied = {};
        } else {
          vs.send({ command: 'workbench.action.closeAllEditors' });
          await sleep(500);
        }
        // Settings: the case's and the step's; what the last step set and this one doesn't goes back to the default.
        const want = { ...(sc.thin ? thinDefaults : {}), ...(c.settings || {}), ...(step.settings || {}), 'videoPreviewEnhanced.ffmpegPath': useFf ? fwd(ff) : null };
        const diff = {};
        for (const k of Object.keys(applied)) if (!(k in want)) diff[k] = null;
        for (const [k, v] of Object.entries(want)) if (JSON.stringify(applied[k]) !== JSON.stringify(v)) diff[k] = v;
        if (Object.keys(diff).length) await hook(vs, { settings: diff });
        applied = Object.fromEntries(Object.entries(want).filter(([, v]) => v !== null));
        const env = { ...noFf, ...(useFf ? { PATH: process.env.PATH } : {}), ...(c.env || {}), ...(step.env || {}) };
        const envDiff = {};
        for (const k of Object.keys(envApplied)) if (!(k in env)) envDiff[k] = null;
        for (const [k, v] of Object.entries(env)) if (envApplied[k] !== v) envDiff[k] = v;
        if (Object.keys(envDiff).length) await hook(vs, { env: envDiff });
        envApplied = env;
        if (!sc.thin) {
          if (step.keepState !== true) await hook(vs, { resetState: true });
          await sleep(300);
        }
        const keep = step.only && new RegExp(step.only);
        const drop = step.skip && new RegExp(step.skip);
        const selected = step.selected || ((n) => (!keep || keep.test(n)) && (!drop || !drop.test(n)));
        // Per-case timing (test/vscode/timing.js): the case's own run, not the reset above; no effect on its results.
        meter = T.caseMeter();
        vs.meter = meter;
        const m = meter;
        const timedSleep = async (ms) => { const t = Date.now(); try { await sleep(ms); } finally { m.sleep(Date.now() - t); } };
        const openClip = (v, file) => { m.clipStart(file); return H.openClip(v, file); };
        const closeClip = async (v) => { m.clipEnd(); return H.closeClip(v); };
        const fixtureHook = async (obj) => {
          Object.assign(applied, obj.settings);
          Object.assign(envApplied, obj.env);
          return hook(vs, obj);
        };
        const h = { MEDIA: H.MEDIA, sleep: timedSleep, fwd, esc: lib.esc, openClip, closeClip, playClip: ctx.playClip, seconds: ctx.perf ? 5 : 2, quick: !ctx.perf, ffmpeg: ff, hook: fixtureHook, scenario: ctx.perf ? undefined : sc.name };
        const gl = brokenGl(vs);
        phase('execMs');
        const run = lib.withSelection(selected, () => c.run(vs, h));
        const stepBudget = sc.thin ? 60000 * scale : step.timeout || 15 * 60e3;
        const rs = await withTimeout(Promise.race([run, gl.promise]), stepBudget, `${base} did not finish`).finally(gl.stop);
        if (sc.thin && vs.lines.some((line) => H.NO_WEBGL.test(line))) throw new Error('WebGL2 is not available');
        for (const result of collectResults(base, rs, selected, step.expected)) {
          add({ ...result, ...(attempt > 1 ? { retried: 'the first instance had no WebGL2 (GPU process)' } : {}) });
        }
      } catch (e) {
        if (sc.thin && (TIMEOUT_RE.test(e.message) || vs.lines.some((line) => H.NO_WEBGL.test(line)))) {
          interrupted = step;
        }
        const failed = collectResults(base, [{ ok: false, abort: true, problems: [e.message || String(e)] }],
          () => true, step.expected);
        if (sc.thin && interrupted && vs.lines.some((line) => H.NO_WEBGL.test(line)) && attempt === 1) {
          console.log(`retry ${base}: hidden instance lost WebGL2`);
          results.push(...failed);
        } else for (const result of failed) add(result);
      } finally {
        phase('resetMs');
        if (meter) { vs.meter = null; caseRecs.push(meter.finish(base, { attempts: attempt })); meter = null; }
      }
      if (vs.lines.some((l) => H.NO_WEBGL.test(l))) { noGl = true; break; }
      if (interrupted) break;
      console.log(`  ${base}: ${((Date.now() - ts) / 1000).toFixed(0)} s`);
    }
    })()]);
  } catch (e) {
    if (e && e.budget) {
      const waiting = vs.waitingFor();
      const left = sc.steps.map((s) => s.case).slice(Math.max(0, sc.steps.findIndex((s) => `${sc.name}/${s.case}` === where)));
      const r = { name: sc.name, ok: false, timeout: true, problems: [`TIMEOUT after ${Math.round((Date.now() - t0) / 1000)} s (budget ${Math.round(budget / 1000)} s) in ${where}; ${waiting ? `waiting for ${waiting}` : 'not in a wait (a step doing work or a stuck page)'}; not finished: ${left.join(', ')}`] };
      expired = true;
      results.push(r);
      console.log(`TIMEOUT ${r.name}: ${r.problems[0]}`);
      dumpFailure(r, waiting || 'nothing (a step doing work or a stuck page)');
    } else add({ name: sc.name, ok: false, problems: [e && e.message || String(e)] });
  } finally {
    clearTimeout(budgetTimer);
    expired = true;
    if (meter) { vs.meter = null; caseRecs.push(meter.finish(where, { attempts: attempt })); meter = null; } // the budget ended a case
    phase('shutdownMs');
    if (noGl) H.saveGpuLogs(vs, sc.name, attempt);
    if (served) {
      if (!noGl && !interrupted) {
        try {
          const settingsKeys = [...new Set([...resetKeys, ...Object.keys(applied)])];
          await hook(vs, { resetState: { full: true, closeEditors: true, settingsKeys } });
          await hook(vs, { env: { ...Object.fromEntries(Object.keys(envApplied).map((k) => [k, null])), ...noFf } });
        } catch { interrupted ??= sc.steps.at(-1); }
      }
      await vs.kill();
      if (noGl || interrupted) await server.stop();
    } else await vs.stop();
    phase(null);
    clockClosed = true;
  }
  if (sc.thin && interrupted) {
    const index = sc.steps.indexOf(interrupted);
    const retry = noGl && attempt === 1;
    const remaining = sc.steps.slice(index + 1);
    if (retry) {
      const recovered = await runScenario({ ...sc, steps: [interrupted] }, ctx, 2);
      results.splice(-1, 1, ...recovered.results);
      caseRecs.push(...recovered.cases);
      continuations.push(recovered);
    }
    if (remaining.length) {
      const rest = await runScenario({ ...sc, steps: remaining }, ctx);
      results.push(...rest.results);
      caseRecs.push(...rest.cases);
      continuations.push(rest);
    }
  } else if (noGl) {
    if (attempt === 1) {
      console.log(`${sc.name}: this VS Code instance got no WebGL2 (GPU process): a broken instance, not a failed test; once more in a fresh one`);
      await sleep(10000);
      return runScenario(sc, ctx, 2, { t0: carry.t0, retryMs: carry.retryMs + (Date.now() - t0) });
    }
    results.push({ name: `${sc.name}/webgl2`, ok: false, problems: ['two instances in a row had no WebGL2 (GPU process): logs in test/vscode/out/nogl-*'] });
  }
  const attempts = Math.max(attempt, ...continuations.map((s) => s.attempts));
  for (const record of continuations) {
    for (const phase of Object.keys(clock.phases)) clock.phases[phase] += record[phase];
  }
  return {
    name: sc.name, attempts, noGl: noGl || continuations.some((s) => s.noGl), results, cases: caseRecs,
    ...T.scenarioTiming({ wallMs: Date.now() - carry.t0, phases: clock.phases, attempts, retryMs: carry.retryMs }),
  };
}

/** Rejects as soon as this instance logs "no WebGL2": a broken instance ends the step now, not after each wait's timeout. */
function brokenGl(vs) {
  let timer;
  const promise = new Promise((_, rej) => {
    timer = setInterval(() => {
      vs.mark();
      const l = vs.lines.find((x) => H.NO_WEBGL.test(x));
      if (l) rej(new Error(`no WebGL2 in this VS Code instance: ${l.replace(/^.*?webview: /, '')}`));
    }, 300);
  });
  promise.catch(() => {});
  return { promise, stop: () => clearInterval(timer) };
}

function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p.finally(() => clearTimeout(t)), new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} within ${ms / 60000} min`)), ms); })]);
}

async function main() {
  if (flag('--serve-stop')) {
    await require('./serve').stop();
    return 0;
  }
  if (flag('--serve') && Number(opt('--parallel', process.env.VPE_PARALLEL || 1)) !== 1) {
    throw new Error('--serve requires one instance');
  }
  committedQuarantine();
  const legacy = require('./scenario_list');
  const cases = !thin || flag('--release') ? loadCases() : {};
  const list = thin ? require('./thin-list').load(cases) : legacy;
  if (thin && flag('--release')) list.push(legacy.find((s) => s.name === 'file-icons'));
  const grep = opt('--grep') ? new RegExp(opt('--grep')) : null;
  const sub = opt('--sub') ? new RegExp(opt('--sub')) : null;
  const history = readHistory(H.OUT);
  const nightly = flag('--nightly');
  if (nightly && (grep || sub || flag('--rerun-failed') || flag('--smoke') || opt('--changed-files'))) {
    throw new Error('--nightly runs all layer-4 checks; remove selection options');
  }
  let failedNames;
  if (flag('--rerun-failed')) {
    const previous = history.find((run) => thin === (run.suite === 'thin'));
    if (!previous) throw new Error('No saved run for the selected layer-4 suite');
    failedNames = rerunTargets(previous);
  }
  let todo = selectScenarios(list, grep, sub, failedNames, resultSources(caseFiles));
  if ((grep || sub) && !todo.length) {
    console.error(`layer vscode: ${grep ? `--grep ${grep.source}` : ''}${grep && sub ? ' with ' : ''}${sub ? `--sub ${sub.source}` : ''} matches no scenario or case; refusing to report success for zero checks`);
    return 1;
  }
  const wantSmoke = flag('--smoke');
  const changedArg = opt('--changed-files');
  if (wantSmoke || changedArg) {
    const map = require('./scenario_map');
    const keep = new Set();
    let wholeLayer = false;
    if (wantSmoke) {
      const sp = map.smokeScenarios({ list });
      for (const l of map.explainSmoke(sp, list)) console.log(l);
      for (const n of sp.names) keep.add(n);
    }
    if (changedArg) {
      const changedList = JSON.parse(changedArg);
      const pick = map.scenariosFor(changedList);
      for (const l of map.explain(pick, list)) console.log(l); // advisory: why each scenario is in
      if (pick.unsure.length) wholeLayer = true;
      else for (const n of pick.names) keep.add(n);
    }
    if (!wholeLayer) todo = todo.filter((s) => keep.has(s.name));
    if (!todo.length && (grep || sub)) {
      console.error(`layer vscode: ${wantSmoke ? '--smoke' : '--changed'} and the explicit selector (${grep ? `--grep ${grep.source}` : ''}${grep && sub ? ' ' : ''}${sub ? `--sub ${sub.source}` : ''}) select no scenario; refusing to report success for zero checks`);
      return 1;
    }
    if (!todo.length) {
      const code = !wantSmoke && changedArg && JSON.parse(changedArg).some((f) => /^(src|media|ui)\//.test(f));
      if (code) {
        console.error('layer vscode: code under src/, media/ or ui/ changed but no scenario covers it; refusing to report success (map it in test/vscode/scenario_map.js)');
        return 1;
      }
      console.log('layer vscode: no scenario covers the changed files');
      return 0;
    }
    if (flag('--explain')) return 0;
  }
  if (flag('--list')) { for (const s of todo) console.log(`${s.name.padEnd(22)} ${s.steps.map((x) => x.case).join(', ')}`); return 0; }
  if (!todo.length) { console.error('layer vscode: no checks selected'); return 1; }
  if (process.platform !== 'win32') { console.error('layer 4 runs on Windows only (hidden desktops)'); return 2; }
  const code = H.findCode();
  const ff = H.findFfmpeg();
  const parallel = nightly ? 1 : Number(opt('--parallel', process.env.VPE_PARALLEL || 1));
  if (!Number.isSafeInteger(parallel) || parallel < 1) throw new Error('--parallel must be a positive integer');
  const { playClip } = require('./suite');
  const ctx = { code, ff, cases, playClip };
  fs.mkdirSync(H.OUT, { recursive: true });
  // Longest first by the last run, so a long one doesn't start last.
  const last = lastTimes();
  todo.sort((a, b) => (last[b.name] || 120000) - (last[a.name] || 120000));
  const t0 = Date.now();
  console.log(`layer vscode: ${todo.length} scenarios, ${parallel} instance${parallel > 1 ? 's' : ''} at a time`);
  const out = [];
  let next = 0;
  let refusal;
  let loadBefore;
  await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, async (_, w) => {
    if (w) await sleep(w * 4000); // staggered starts
    while (!refusal && next < todo.length) {
      const sc = todo[next++];
      const load = await scenarioLoad(sc.name);
      if (load.error) { refusal = load.error; break; }
      if (refusal) break;
      loadBefore ??= load.load;
      console.log(`--- ${sc.name} (${sc.steps.map((x) => x.case).join(', ')})`);
      const r = await runScenario(sc, ctx);
      console.log(`--- ${sc.name}: ${r.results.filter((x) => !x.ok).length} failed of ${r.results.length}, ${(r.ms / 1000).toFixed(0)} s${r.attempts > 1 ? ' (second instance: the first had no WebGL2)' : ''}`);
      out.push(r);
    }
  }));
  const all = out.flatMap((s) => s.results);
  const failed = all.filter((r) => !r.ok && !r.quarantinedFailure);
  const quarantined = all.filter((r) => r.quarantinedFailure);
  const caseTimings = out.flatMap((s) => s.cases || []);
  const ffVersion = ff && spawnSync(ff, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const res = {
    suite: thin ? 'thin' : 'legacy', wallMs: Date.now() - t0,
    started: new Date(t0).toISOString(), seconds: Math.round((Date.now() - t0) / 1000), parallel, code: code.exe, host: os.hostname(), cpus: os.cpus().length,
    ffmpegVersion: (ffVersion && ffVersion.stdout || '').split(/\r?\n/, 1)[0] || null,
    loadBefore: loadBefore ?? null, refusal, unstarted: unstartedScenarios(todo, out),
    noWebGl: out.filter((s) => s.attempts > 1 || s.noGl).map((s) => s.name),
    phases: T.summarize(out).total,
    scenarios: out.map((s) => ({ name: s.name, ms: s.ms, attempts: s.attempts, ...pickTiming(s), failed: s.results.filter((x) => !x.ok).length, timeouts: s.results.filter((x) => x.timeout).length, results: s.results.length })),
    cases: caseTimings, // per case: ms, openMs, waitMs, sleepMs, retries, clips
    clips: T.clipTotals(caseTimings), // per clip file over all cases
    tests: all,
  };
  const recent = rates([res, ...history], 10);
  for (const r of failed) {
    const count = recent.get(r.name);
    if (count.failed >= 2) r.flaky = `flaky (${count.failed}/${count.total} recent runs)`;
  }
  const file = opt('--json') || path.join(H.OUT, `scenarios-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(res, null, 1));
  console.log('\nscenario               s    results  failed');
  for (const s of res.scenarios.sort((a, b) => b.ms - a.ms)) console.log(`${s.name.padEnd(22)} ${String(Math.round(s.ms / 1000)).padStart(4)}  ${String(s.results).padStart(7)}  ${s.failed || ''}${s.attempts > 1 ? '  (no WebGL2 in the first instance)' : ''}`);
  console.log(`
${T.summaryLine(out, Date.now() - t0)}`);
  for (const l of T.topLines(caseTimings, 10)) console.log(l);
  for (const r of failed) console.log(`${r.timeout ? 'TIMEOUT' : 'FAIL'} ${r.name}${r.flaky ? ` [${r.flaky}]` : ''}: ${(r.problems || []).join('; ')}`);
  for (const r of quarantined) console.log(`FAIL [quarantined: ${r.quarantined}] ${r.name}: ${(r.problems || []).join('; ')}`);
  const hung = failed.filter((r) => r.timeout);
  console.log(`\nlayer vscode: ${all.length - failed.length - quarantined.length} passed, ${failed.length} failed${hung.length ? ` (${hung.length} TIMEOUT)` : ''}${quarantined.length ? `, ${quarantined.length} quarantined failures (not gating)` : ''} of ${all.length} in ${out.length} scenarios, ${res.seconds} s wall, ${parallel} at a time${res.noWebGl.length ? `; instances without WebGL2: ${res.noWebGl.join(', ')}` : ''}; ${file}`);
  if (nightly) printReport([res, ...history]);
  if (refusal) console.error(refusal);
  if (!all.some((r) => r && !r.skipped) && !refusal) { console.error('layer vscode: no check ran (every result skipped or none produced); refusing to report success for zero checks'); return 1; }
  return failed.length || refusal ? 1 : 0;
}

async function scenarioLoad(name) {
  const started = Date.now();
  let sample = await loadmon.sample(1);
  if (flag('--force') || sample.load <= loadmon.NOISY) return sample;
  console.log(`${name}: waiting for CPU load to drop below ${loadmon.NOISY}% (${sample.load}% now)`);
  while (sample.load > loadmon.NOISY && Date.now() - started < 300000) {
    await sleep(1000);
    sample = await loadmon.sample(1);
  }
  if (sample.load <= loadmon.NOISY) return sample;
  const top = loadmon.topProcesses().map(({ name, pct }) => `${name} (${pct}% of one core)`).join(', ');
  return { ...sample, error: `${name}: CPU load still ${sample.load}% after 5 min; busiest: ${top || 'unavailable'}. Use --force to override.` };
}

/** The phase timings of a scenario record, for the JSON. */
function pickTiming(s) {
  const { launchMs, resetMs, execMs, shutdownMs, retries, retryMs, otherMs } = s;
  return { launchMs, resetMs, execMs, shutdownMs, retries, retryMs, otherMs };
}

function lastTimes() {
  try {
    const f = fs.readdirSync(H.OUT).filter((x) => /^scenarios-.*\.json$/.test(x)).sort().pop();
    return Object.fromEntries(JSON.parse(fs.readFileSync(path.join(H.OUT, f), 'utf8')).scenarios.map((s) => [s.name, s.ms]));
  } catch { return {}; }
}

if (require.main === module) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
module.exports = { runScenario, loadCases };
