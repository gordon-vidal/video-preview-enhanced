'use strict';
// node test/run.js unit --grep build_host: tools/build-host.js bundles the host into dist/extension.js from the
// src/ts sources, writes a git-ignored per-module copy of each src/ts module to src/ (listed in src/.gitignore),
// removes copies that lost their source, and leaves hand-written ones alone.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildHost } = require('../../tools/build-host');
const { BANNER } = require('../../tools/host-js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-build-host-'));
const file = (name) => path.join(root, name);
const write = (name, text) => {
  fs.mkdirSync(path.dirname(file(name)), { recursive: true });
  fs.writeFileSync(file(name), text);
};
const text = (name) => fs.readFileSync(file(name), 'utf8');
const generated = () => fs.readdirSync(file('src')).filter((name) => name.endsWith('.js'));
const fresh = (name) => {
  for (const key of Object.keys(require.cache)) if (key.startsWith(root)) delete require.cache[key];
  return require(file(name));
};

async function main() {
  write('media/dist/wire-core.js', 'module.exports = { wire: "built" };\n');
  write('src/old.js', "'use strict';\nexports.old = 'hand-written';\n");
  write('src/extension.js', "'use strict';\nconst { answer } = require('./runner');\nconst { wire } = require('../media/dist/wire-core');\n"
    + "exports.activate = () => `${answer} ${wire}`;\n");
  write('src/ts/runner.ts', 'export const answer: number = 42;\n');
  assert.deepStrictEqual(await buildHost(root), []);
  assert.deepStrictEqual(generated().sort(), ['extension.js', 'old.js', 'runner.js']);
  assert.ok(text('src/runner.js').startsWith(BANNER));
  assert.ok(text('dist/extension.js').startsWith(BANNER));
  assert.strictEqual(text('src/.gitignore').split('\n').slice(1).join('\n'), '/runner.js\n');
  assert.deepStrictEqual(await buildHost(root, { check: true }), []);

  fs.unlinkSync(file('src/runner.js'));
  assert.strictEqual(fresh('dist/extension.js').activate(), '42 built',
    'the bundle takes src/ts sources, not their copies, and loads the shipped webview bundles');
  assert.deepStrictEqual(await buildHost(root, { check: true }), ['src/runner.js is missing: run npm run build:host']);
  write('src/ts/runner.ts', 'export const answer: number = 43;\n');
  assert.deepStrictEqual(await buildHost(root, { check: true }), [
    'src/runner.js is missing: run npm run build:host', 'dist/extension.js is out of date: run npm run build:host',
  ]);
  assert.deepStrictEqual(await buildHost(root), []);

  fs.renameSync(file('src/ts/runner.ts'), file('src/ts/Runner.ts'));
  write('src/extension.js', "'use strict';\nexports.activate = () => require('./Runner').answer;\n");
  assert.deepStrictEqual(await buildHost(root), []);
  assert.deepStrictEqual(generated().sort(), ['Runner.js', 'extension.js', 'old.js'],
    'a case-only rename replaces the output (case-insensitive file systems would delete the new one)');
  assert.deepStrictEqual(await buildHost(root, { check: true }), []);

  fs.unlinkSync(file('src/ts/Runner.ts'));
  write('src/extension.js', "'use strict';\nexports.activate = () => 0;\n");
  assert.deepStrictEqual(await buildHost(root, { check: true }), [
    'src/Runner.js has no source in src/ts: run npm run build:host', 'dist/extension.js is out of date: run npm run build:host',
    'src/.gitignore is out of date: run npm run build:host',
  ]);
  assert.deepStrictEqual(await buildHost(root), []);
  assert.deepStrictEqual(generated().sort(), ['extension.js', 'old.js']);

  write('src/ts/old.ts', 'export {};\n');
  assert.match((await buildHost(root))[0], /^src\/old\.js is hand-written: /);
  fs.unlinkSync(file('src/ts/old.ts'));

  write('src/ts/runner.ts', 'export const answer: number = 42;\n');
  write('src/ts/notices/spec.ts', "import { answer } from '../runner';\nimport { old } from '../../old';\n"
    + 'export const kind: string = `tip ${answer} ${old}`;\n');
  assert.deepStrictEqual(await buildHost(root), []);
  assert.ok(text('src/notices/spec.js').startsWith(BANNER), 'a folder in src/ts gets its own');
  assert.match(text('src/notices/spec.js'), /require\("\.\.\/runner"\)/, 'other host modules stay shared requires');
  assert.match(text('src/notices/spec.js'), /require\("\.\.\/old"\)/, 'hand-written imports point at the copy\'s neighbour');
  assert.strictEqual(fresh('src/notices/spec.js').kind, 'tip 42 hand-written');
  assert.strictEqual(text('src/.gitignore').split('\n').slice(1).join('\n'), '/notices/spec.js\n/runner.js\n');
  assert.deepStrictEqual(await buildHost(root, { check: true }), []);
  finish('build host: ok');
}

main().finally(() => fs.rmSync(root, { recursive: true, force: true })).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
