'use strict';
// node test/run.js unit --grep web_runner: npm run test:web runs every test file in test/web/, smoke.js first and
// building once, the rest with --no-build in sorted order, so a new file cannot be silently skipped.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webTests } = require('../web/run');

const WEB = path.resolve(__dirname, '..', 'web');

const onDisk = fs.readdirSync(WEB).filter((name) => name.endsWith('.js') && name !== 'run.js').sort();
const plan = webTests(WEB);
assert.deepEqual(plan.map((test) => test.file).sort(), onDisk, 'every test/web/*.js file but run.js is run');
assert.deepEqual(plan[0], { file: 'smoke.js', args: [] }, 'smoke.js runs first and builds the site');
const rest = plan.slice(1);
assert.deepEqual(rest.map((test) => test.file), rest.map((test) => test.file).sort(), 'the rest run in sorted order');
for (const test of rest) assert.deepEqual(test.args, ['--no-build'], `${test.file} reuses the build`);
assert.ok(plan.length >= 13, `test/web/ holds ${plan.length} test files`);

finish(`test:web runs ${plan.length} files, smoke.js first`);
