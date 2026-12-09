'use strict';
// node test/run.js unit --grep vsix_hygiene: the web app (apps/, web-only dependencies and analytics) and the host's
// TypeScript sources never ship in the VSIX, and the extension stays a workspace root with no runtime dependencies.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { vscodeIgnoreFilter, neverShipProblems, checkVsixAssets } = require('../../tools/check-vsix-assets');

const ROOT = path.resolve(__dirname, '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-vsix-hygiene-'));
const write = (file) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), 'x\n');
};
try {
  write('apps/web/src/main.ts');
  write('apps/web/public/_headers');
  write('apps/web/node_modules/analytics/index.js');
  write('src/ts/viewer/viewer.ts');

  const bare = neverShipProblems(vscodeIgnoreFilter('ui/**\n'), root).join('\n');
  for (const f of ['apps/web/src/main.ts', 'apps/web/public/_headers', 'apps/web/src/analytics/index.ts', 'src/ts/viewer/viewer.ts', 'src/ts/extension.ts']) {
    assert.ok(bare.split('\n').some((line) => line.startsWith(`${f}: ships in the VSIX`)), `${f} is caught without its exclusion`);
  }
  assert.doesNotMatch(bare, /node_modules/, 'a dependency folder is not walked');

  assert.deepEqual(neverShipProblems(vscodeIgnoreFilter('apps/**\nsrc/**\n'), root), [], 'apps/** and src/** exclude them');
  assert.deepEqual(neverShipProblems(vscodeIgnoreFilter('apps/**\nsrc/ts/**\n'), root), []);
  assert.equal(neverShipProblems(vscodeIgnoreFilter('apps/**\nsrc/**\n!src/ts/**\n'), root).length, 2, 'a re-include is caught');

  assert.deepEqual(checkVsixAssets(ROOT), [], 'the repo .vscodeignore keeps apps/ and src/ts/ out');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.workspaces, ['apps/web'], 'the extension is the workspace root and apps/web its only workspace');
  assert.equal(pkg.dependencies, undefined, 'no runtime dependencies: the host ships bundled and vsce packages with --no-dependencies, which would drop them');
  const web = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'web', 'package.json'), 'utf8'));
  assert.equal(web.private, true, 'the web app is never published to npm');
  finish('vsix hygiene: apps/ and src/ts/ never ship, the extension has no runtime dependencies');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
