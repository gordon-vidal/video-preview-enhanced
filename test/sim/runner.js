'use strict';
const { finish } = require('../lib/finish');
// The simulator's test runner: ok / FAIL / KNOWN per test (docs/TESTING.md "Known issues (quarantined)").

/**
 * @param {string} suite
 * @param {Record<string, { reason: string, matches: (e: Error) => boolean }>} known current-code bugs: the named test
 *   reports KNOWN while its failure matches, and fails when it passes (remove the entry then) or fails differently.
 */
function createRunner(suite, known = {}) {
  const T0 = Date.now();
  let passed = 0;
  let failed = 0;
  let knownHits = 0;
  const test = (name, fn) => {
    const issue = known[name];
    const t1 = Date.now();
    try {
      fn();
      if (process.env.VPE_SIM_TIMES) console.log(`${Date.now() - t1} ms  ${name}`);
      if (issue) { failed++; console.log(`FAIL ${name}: passes now, remove the known issue "${issue.reason}"`); return; }
      passed++;
    } catch (e) {
      if (issue && issue.matches(e)) { knownHits++; console.log(`KNOWN ${name}: ${issue.reason}`); return; }
      failed++;
      console.log(`FAIL ${name}: ${e && e.stack || e}`);
    }
  };
  const done = () => {
    finish(`${suite}: ${passed} passed, ${failed} failed${knownHits ? `, ${knownHits} known issues` : ''} (${Date.now() - T0} ms)`);
    process.exit(failed ? 1 : 0);
  };
  return { test, done };
}

module.exports = { createRunner };
