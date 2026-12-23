'use strict';
// The differential replay oracle: the same scripted traces (test/engine/oracle/traces.ts) on the engine of a pinned
// commit and on the working tree's, compared event for event (docs/TESTING.md, "Differential replay oracle").
//   node test/engine/diff_oracle.js [--baseline <git ref>] [--grep <trace regex>]
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadTs } = require('../lib/load-ts');

const oracle = (name) => loadTs(path.join(__dirname, 'oracle', `${name}.ts`));

async function record({ root, clips, grep }) {
  const { TRACES } = oracle('traces');
  const recorder = new (oracle('recorder').Recorder)(root, clips);
  const records = [];
  for (const trace of TRACES.filter((t) => new RegExp(grep).test(t.name))) records.push(await recorder.record(trace));
  recorder.close();
  await require(path.join(root, 'test', 'tracks', 'driver.js')).shutdownWorkers();
  process.send(records, () => process.exit(0));
}

async function main() {
  const { values } = parseArgs({ options: { baseline: { type: 'string' }, grep: { type: 'string' } } });
  const { compareEngines, PINNED_BASELINE } = oracle('runner');
  const { make } = require('../media/make_cases_media');
  const { vfrB, dense } = require('../media/make_heavy_media').makeStepping();
  const same = await compareEngines({
    repo: path.resolve(__dirname, '..', '..'), entry: __filename,
    baseline: values.baseline || process.env.VPE_ORACLE_BASELINE || PINNED_BASELINE, grep: values.grep ?? '',
    clips: { h264: make('s_h264.mp4'), vp8: make('vp8_2s.webm'), vfrB, dense },
  });
  process.exitCode = same ? 0 : 1;
}

const fail = (error) => { console.error(error); process.exit(1); };
if (process.argv.includes('--record')) process.once('message', (job) => record(job).catch(fail));
else main().catch(fail);
