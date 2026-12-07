'use strict';
// node test/run.js unit --grep journeys_cli: the command line of the Layer 4 journeys (test/vscode/journeys/run.js):
// --list, the UI modes, fail-closed selection (an empty --grep or zero journeys exits 1), and that no journey drives
// the player through the debug probe's internal verbs (a journey acts like a user: visible controls and real keys).
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = path.join(__dirname, '..', 'vscode', 'journeys');
const RUN = path.join(DIR, 'run.js');
const { parseArgs, select } = require(path.join(DIR, 'cli.js'));
const { JOURNEYS } = require(path.join(DIR, 'journeys.js'));

const run = (...args) => spawnSync(process.execPath, [RUN, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20000 });

// ---- the eight journeys ------------------------------------------------------------------
assert.deepEqual(JOURNEYS.map((j) => j.name), ['open-and-play', 'step-and-seek', 'speed-and-volume', 'settings-panel',
  'subtitles-panel', 'compare-multiview', 'folder-rail', 'inspect-and-fullscreen']);
for (const j of JOURNEYS) assert.ok(j.uis.length && j.uis.every((u) => ['legacy', 'svelte'].includes(u)), `${j.name} uis`);
for (const j of JOURNEYS) assert.deepEqual(j.uis, ['legacy', 'svelte'], `${j.name} runs against both UIs`);

// ---- parsing -----------------------------------------------------------------------------
assert.deepEqual(parseArgs([]).ui, ['legacy'], 'default is the classic UI');
assert.deepEqual(parseArgs(['--ui', 'legacy']).ui, ['legacy']);
assert.deepEqual(parseArgs(['--ui', 'svelte']).ui, ['svelte']);
assert.deepEqual(parseArgs(['--ui', 'both']).ui, ['legacy', 'svelte']);
assert.match(parseArgs(['--ui', 'react']).error, /--ui must be one of legacy\|svelte\|both/);
assert.match(parseArgs(['--ui']).error, /--ui must be one of/);
assert.match(parseArgs(['--grep', '']).error, /non-empty/);
assert.match(parseArgs(['--grep']).error, /non-empty/);
assert.match(parseArgs(['--grep', '(']).error, /not a regex/);
assert.match(parseArgs(['--json']).error, /file path/);
assert.match(parseArgs(['--bogus']).error, /unknown option/);
assert.equal(parseArgs(['--grep', 'play', '--json', 'out.json', '--list']).json, 'out.json');
assert.ok(parseArgs(['--list']).list);

// ---- selection ---------------------------------------------------------------------------
assert.equal(select(JOURNEYS, null, 'legacy').length, 8, 'the classic UI runs all eight');
assert.equal(select(JOURNEYS, null, 'svelte').length, 8, 'the Svelte UI runs all eight');
assert.deepEqual(select(JOURNEYS, /^open-and-play$/, 'legacy').map((j) => j.name), ['open-and-play']);
assert.equal(select(JOURNEYS, /^no-such-journey$/, 'legacy').length, 0);

// ---- the process: --list, and failing closed ---------------------------------------------
let r = run('--list');
assert.equal(r.status, 0, r.stderr);
assert.equal(r.stdout.trim().split(/\r?\n/).length, 8);
assert.match(r.stdout, /^legacy\s+open-and-play$/m);
r = run('--list', '--ui', 'both');
assert.equal(r.status, 0, r.stderr);
assert.match(r.stdout, /^svelte\s+step-and-seek$/m);
assert.ok(r.stdout.trim().split(/\r?\n/).length > 8, 'both lists each mode');
r = run('--list', '--ui', 'svelte', '--grep', 'folder-rail');
assert.equal(r.status, 0, 'the Svelte UI runs folder-rail');
assert.match(r.stdout, /^svelte\s+folder-rail$/m);
r = run('--list', '--ui', 'svelte', '--grep', 'no-such-journey');
assert.equal(r.status, 1, 'a journey the UI mode does not run selects zero');
r = run('--grep', '');
assert.equal(r.status, 1, 'an empty --grep exits 1');
assert.match(r.stderr, /non-empty/);
r = run('--grep', 'no-such-journey');
assert.equal(r.status, 1, 'zero selected journeys exit 1 (and start nothing)');
assert.match(r.stderr, /zero checks/);
r = run('--ui', 'nonsense');
assert.equal(r.status, 1);
assert.match(r.stderr, /--ui must be one of/);

// ---- no internal driving verbs -----------------------------------------------------------
const BANNED = /\bP\.(play|seek|step|rate|panel|tool)\(/;
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.js'));
assert.ok(files.includes('journeys.js') && files.includes('run.js'));
for (const f of files) {
  const text = fs.readFileSync(path.join(DIR, f), 'utf8');
  text.split(/\r?\n/).forEach((line, i) => assert.ok(!BANNED.test(line), `${f}:${i + 1} drives the player with an internal probe verb: ${line.trim()}`));
  assert.ok(!/action:\s*'(play|seek|step|rate|panel|tool|pause)'/.test(text), `${f} sends a driving debug action`);
}

finish('journeys_cli_test: ok');
process.exit(0);
