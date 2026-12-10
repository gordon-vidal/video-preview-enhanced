'use strict';
// node test/run.js unit --grep web_boot_entry: apps/web/src/main.ts typechecks against media/page, media/session and
// media/platform, and imports their types only, so its bundle carries no copy of the engine, session or platform.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const esbuild = require('esbuild');
const { binScript } = require('../../tools/parallel-run');

const ROOT = path.resolve(__dirname, '..', '..');
const WEB = path.join(ROOT, 'apps', 'web');

const tsc = spawnSync(process.execPath, [binScript('@typescript/native', 'tsc', ROOT), '-p', path.join(WEB, 'tsconfig.json')],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true });
assert.equal(tsc.status, 0, `apps/web typechecks:\n${tsc.stdout}${tsc.stderr}`);

const out = esbuild.buildSync({
  entryPoints: [path.join(WEB, 'src', 'main.ts')], bundle: true, format: 'esm', target: 'es2022', write: false, metafile: true,
});
const inputs = Object.keys(out.metafile.inputs).map((f) => f.replace(/\\/g, '/'));
assert.deepEqual(inputs, ['apps/web/src/main.ts'], 'the web entry bundles only itself: core classes come from media/dist');
const code = out.outputFiles[0].text;
for (const name of ['webBootEnv', 'bootWebPage', 'WebHostChannel', 'WebClipFiles']) assert.match(code, new RegExp(name));
assert.doesNotMatch(code, /class WebPagePlatform|class BlobEngineHost/, 'no second copy of the platform classes');
finish('web boot entry: typechecks against the page seams and bundles no core code');
