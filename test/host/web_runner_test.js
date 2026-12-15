'use strict';
// node test/run.js unit --grep web_runner: npm run test:web runs every test file in test/web/, smoke.js first and
// building once, the rest with --no-build in sorted order, so a new file cannot be silently skipped.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { webTests, main } = require('../web/run');

const WEB = path.resolve(__dirname, '..', 'web');

const onDisk = fs.readdirSync(WEB).filter((name) => name.endsWith('.js') && name !== 'run.js').sort();
const plan = webTests(WEB);
assert.deepEqual(plan.map((test) => test.file).sort(), onDisk, 'every test/web/*.js file but run.js is run');
assert.deepEqual(plan[0], { file: 'smoke.js', args: [] }, 'smoke.js runs first and builds the site');
const rest = plan.slice(1);
assert.deepEqual(rest.map((test) => test.file), rest.map((test) => test.file).sort(), 'the rest run in sorted order');
for (const test of rest) assert.deepEqual(test.args, ['--no-build'], `${test.file} reuses the build`);
assert.ok(plan.length >= 13, `test/web/ holds ${plan.length} test files`);

// Exercise main() against real child scripts in a temp fixture directory: argument passing, pass exit 0, and fail-fast exit 1.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-runner-'));
try {
  const log = path.join(tmp, 'runs.log');
  const recorder = (exitCode = 0) =>
    `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([require('node:path').basename(__filename), process.argv.slice(2)]) + '\\n'); process.exit(${exitCode});\n`;
  fs.writeFileSync(path.join(tmp, 'smoke.js'), recorder(0));
  fs.writeFileSync(path.join(tmp, 'a.js'), recorder(0));
  fs.writeFileSync(path.join(tmp, 'b.js'), recorder(0));
  const out1 = [];
  const err1 = [];
  assert.equal(main({ dir: tmp, out: (s) => out1.push(s), err: (s) => err1.push(s) }), 0, 'all-pass returns 0');
  assert.deepEqual(
    fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    [['smoke.js', []], ['a.js', ['--no-build']], ['b.js', ['--no-build']]],
    'real child scripts receive expected order and --no-build args',
  );
  assert.equal(err1.join(''), '');
  assert.match(out1.join(''), /all 3 files passed/);

  fs.unlinkSync(log);
  fs.writeFileSync(path.join(tmp, 'a.js'), recorder(3));
  const out2 = [];
  const err2 = [];
  assert.equal(main({ dir: tmp, out: (s) => out2.push(s), err: (s) => err2.push(s) }), 1, 'failing child returns 1');
  assert.deepEqual(
    fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    [['smoke.js', []], ['a.js', ['--no-build']]],
    'stops after a.js and never runs b.js',
  );
  assert.match(err2.join(''), /a\.js failed \(exit 3,.*1 not run/);

  const err3 = [];
  assert.equal(main({ dir: tmp, run: () => ({ status: null, signal: 'SIGKILL' }), out() {}, err: (s) => err3.push(s) }), 1, 'signal-killed child returns 1');
  assert.match(err3.join(''), /smoke\.js failed \(signal SIGKILL,.*2 not run/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}

finish(`test:web runs ${plan.length} files, smoke.js first, fail-fast verified`);
