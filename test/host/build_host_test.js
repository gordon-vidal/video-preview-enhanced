'use strict';
// node test/run.js unit --grep build_host: tools/build-host.js compiles src/ts to src/, removes generated files that
// lost their source, and leaves hand-written ones alone.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildHost } = require('../../tools/build-host');
const { BANNER } = require('../../tools/host-js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-build-host-'));
const write = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
const generated = () => fs.readdirSync(path.join(root, 'src')).filter((name) => name.endsWith('.js'));
try {
  write('src/ts/runner.ts', 'export const answer: number = 42;\n');
  write('src/old.js', "'use strict';\n");
  assert.deepStrictEqual(buildHost(root), []);
  assert.deepStrictEqual(generated().sort(), ['old.js', 'runner.js']);
  assert.ok(fs.readFileSync(path.join(root, 'src/runner.js'), 'utf8').startsWith(BANNER));
  assert.deepStrictEqual(buildHost(root, { check: true }), []);

  fs.renameSync(path.join(root, 'src/ts/runner.ts'), path.join(root, 'src/ts/Runner.ts'));
  assert.deepStrictEqual(buildHost(root), []);
  assert.deepStrictEqual(generated().sort(), ['Runner.js', 'old.js'],
    'a case-only rename replaces the output (case-insensitive file systems would delete the new one)');
  assert.deepStrictEqual(buildHost(root, { check: true }), []);

  fs.unlinkSync(path.join(root, 'src/ts/Runner.ts'));
  assert.deepStrictEqual(buildHost(root, { check: true }), ['src/Runner.js has no source in src/ts: run npm run build:host']);
  assert.deepStrictEqual(buildHost(root), []);
  assert.deepStrictEqual(generated(), ['old.js']);

  write('src/ts/old.ts', 'export {};\n');
  assert.match(buildHost(root)[0], /^src\/old\.js is hand-written: /);
  fs.unlinkSync(path.join(root, 'src/ts/old.ts'));

  write('src/ts/notices/spec.ts', 'export const kind: string = "tip";\n');
  assert.deepStrictEqual(buildHost(root), []);
  assert.ok(fs.readFileSync(path.join(root, 'src/notices/spec.js'), 'utf8').startsWith(BANNER), 'a folder in src/ts gets its own');
  assert.deepStrictEqual(buildHost(root, { check: true }), []);
  finish('build host: ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
