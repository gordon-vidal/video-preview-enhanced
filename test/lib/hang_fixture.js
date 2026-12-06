'use strict';
// Fixture for test/host/run_limits_test.js: prints a line, then hangs (or stays silent / exits at once / exits 0 with a
// case still pending, as a file whose awaited promise never settles does).
const { finish } = require('./finish');

const mode = process.argv[2];
if (mode !== 'silent') console.log('first line');
if (mode === 'ok') finish('hang fixture: ok');
else if (mode === 'early') (async () => { await new Promise(() => {}); finish('hang fixture: never printed'); })();
else setInterval(() => {}, 1000);
