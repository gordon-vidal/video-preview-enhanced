'use strict';
// The verdict of test/web/ab-loop.js on what a playing A–B loop drew and sounded, apart from the browser so that
// test/vitest/loop-passes.test.ts can show each fault turning it red.

const assert = require('node:assert');

/** The draws split into runs of rising frame numbers (a fall is a wrap); a repeated draw counts once. */
function runsOf(presented) {
  const runs = [];
  for (const f of presented) {
    const run = runs[runs.length - 1];
    if (!run || f.n < run[run.length - 1].n) runs.push([f]);
    else if (f.n !== run[run.length - 1].n) run.push(f);
  }
  return runs;
}

/**
 * `presented`: every picture the player drew, in order, each with the sound at that moment
 * ({ n, ms, windowMs, loudest }). `screen`: the frame numbers read off the screencast, which may miss any picture,
 * so it only says what must not show. Returns the runs it judged.
 */
function judgeLoop({ a, b, passes, presented, screen, heard }) {
  const outside = (list) => list.filter((n) => n === null || n < a || n > b);
  assert.deepStrictEqual(outside(presented.map((f) => f.n)), [], `drawn pictures outside ${a}..${b}`);
  assert.deepStrictEqual(outside(screen), [], `screen pictures outside ${a}..${b}`);
  const runs = runsOf(presented);
  // The last run is cut off by Pause; a first run that is only B is the paused picture drawn again.
  const whole = runs.slice(runs.length && runs[0][0].n === b ? 1 : 0, -1);
  assert.ok(whole.length >= passes, `${whole.length} whole passes drawn`);
  for (const [i, run] of whole.entries()) {
    assert.deepStrictEqual([run[0].n, run[run.length - 1].n], [a, b], `pass ${i + 1} runs ${run.map((f) => f.n).join(',')}`);
    const start = run[0].ms;
    const end = runs[runs.indexOf(run) + 1][0].ms;
    // An analyser window that opens before the pass still holds the previous pass's tone.
    const own = presented.filter((f) => f.ms - f.windowMs >= start && f.ms < end);
    assert.ok(own.some((f) => heard(f.loudest)), `pass ${i + 1} is silent: ${JSON.stringify(own.map((f) => f.loudest))}`);
  }
  return runs;
}

module.exports = { judgeLoop };
