'use strict';

const { runBuildCore } = require('./build-core');

/** One entry per media/<dir>/ bundle; `session` also writes the wire schemas the host reads (src/ and tools/check-host-wire.js run in Node). */
const TARGETS = {
  playback: [{ name: 'playback', globalName: 'VpePlayback' }],
  session: [
    { name: 'session', globalName: 'VpeSession' },
    { name: 'wire', globalName: 'VpeWire', tsconfig: 'config/tsconfig.session.json', script: 'build:session' },
  ],
  platform: [{ name: 'platform', globalName: 'VpePlatform' }],
  engine: [{ name: 'engine', globalName: 'VpeEngine' }],
  page: [{ name: 'page', globalName: 'VpeUnified', rel: 'media/dist/page-entry.js' }],
};

const target = process.argv[2];
if (!Object.hasOwn(TARGETS, target)) {
  console.error(`usage: node tools/build.js <${Object.keys(TARGETS).join('|')}> [--check]`);
  process.exitCode = 1;
} else {
  runBuildCore(TARGETS[target]);
}
