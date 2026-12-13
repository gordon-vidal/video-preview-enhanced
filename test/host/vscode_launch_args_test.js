'use strict';
// Test windows stay silent (--mute-audio) unless VPE_AUDIBLE=1; the page asset check matches vsce's .vscodeignore
// reading; dependency-cruiser sees inside .svelte files and its ui/src rule is on.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const path = require('node:path');
const { quietArgs } = require('../vscode/hidden');
const { vscodeIgnoreFilter, checkVsixAssets } = require('../../tools/check-vsix-assets');
const { requireHostModule } = require('../../tools/host-js');
const { verifyTasks } = require('../../tools/verify-fast');

const ROOT = path.resolve(__dirname, '..', '..');

assert.deepEqual(quietArgs({}), ['--mute-audio']);
assert.deepEqual(quietArgs({ VPE_AUDIBLE: '0' }), ['--mute-audio']);
assert.deepEqual(quietArgs({ VPE_AUDIBLE: '1' }), []);

const ships = vscodeIgnoreFilter('# c\nmedia/ui/**\n!media/dist/**\nmedia/libav-vpe/*.mjs\ndocs\n**/*.mp4\n!media/probe/*.mkv\n**/*.mkv\nui/\n');
assert.equal(ships('media/player.css'), true);
assert.equal(ships('media/ui/a.ts'), false);
assert.equal(ships('media/dist/x.js'), true);
assert.equal(ships('media/libav-vpe/a.mjs'), false);
assert.equal(ships('media/libav-vpe/a.js'), true);
assert.equal(ships('docs/a.md'), false, 'a pattern without a wildcard also covers the folder below it');
assert.equal(ships('media/a.mp4'), false);
assert.equal(ships('media/probe/a.mkv'), true, 'a negation re-includes whatever else excluded it');
assert.equal(ships('ui/src/a.svelte'), false);

const assets = requireHostModule(ROOT, 'package-inventory').packageInventory(ROOT).files;
for (const f of ['media/player.css', 'media/dist/page-entry.js', 'media/decoder-worker.js', 'media/engine.js']) {
  assert.ok(assets.includes(f), `the page loads ${f}`);
}
assert.ok(assets.some((f) => /^media\/libav-vpe\/libav-[\d.]+-vpe\.wasm\.wasm$/.test(f)), 'the decoder WebAssembly ships');
assert.deepEqual(checkVsixAssets(ROOT), []);

const cruise = verifyTasks(ROOT, { includeUiTest: false }).find((t) => t.name === 'dependency-cruiser');
assert.ok(cruise && cruise.args.includes('ui/src'), 'dependency-cruiser cruises ui/src');
assert.ok(cruise.args.some((a) => a.endsWith('svelte-from-ui.cjs')), 'dependency-cruiser parses .svelte through ui/\'s svelte');
assert.match(require('../../config/dependency-cruiser.cjs').forbidden.map((r) => r.name).join(' '), /svelte-views-no-composition-root-or-host/);

finish('test windows are muted, page assets ship, ui/src is cruised');
