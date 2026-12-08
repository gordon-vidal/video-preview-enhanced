'use strict';

const { runBuildCore } = require('./build-core');

runBuildCore({ name: 'session', globalName: 'VpeSession' });
// The wire schemas the session decodes with, for src/ and tools/check-host-wire.js (Node) to read with.
runBuildCore({ name: 'wire', globalName: 'VpeWire', tsconfig: 'config/tsconfig.session.json', script: 'build:session' });
