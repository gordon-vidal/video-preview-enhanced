'use strict';
// node test/run.js unit --grep build_host: tools/build-host.js bundles the host into dist/extension.js from the
// src/ts sources, writes a git-ignored per-module copy of each src/ts module to src/ (listed in src/.gitignore),
// removes copies that lost their source, and leaves hand-written ones alone; a copy's exports stay live bindings that
// strict-mode test stubs can replace. Then the real dist/extension.js over the mock vscode: it activates, opens a
// video whose page boots, and deactivates.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const { buildHost } = require('../../tools/build-host');
const { BANNER } = require('../../tools/host-js');
const { load } = require('./mock_vscode');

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

  write('src/ts/live.ts', 'export let port = 0;\nexport function start(): void { port = 8080; }\n'
    + 'export function stop(): void { port = 0; }\nexport async function detect(): Promise<string> { return \'real\'; }\n');
  write('src/ts/caller.ts', "import { detect, port } from './live';\nexport const ask = (): Promise<string> => detect();\n"
    + 'export const seen = (): number => port;\n');
  assert.deepStrictEqual(await buildHost(root), []);
  const live = fresh('src/live.js');
  const caller = require(file('src/caller.js'));
  assert.strictEqual(live.port, 0);
  live.start();
  assert.deepStrictEqual([live.port, caller.seen()], [8080, 8080], 'a copy\'s exports stay live bindings');
  live.stop();
  assert.strictEqual(live.port, 0);
  const real = live.detect;
  live.detect = async () => 'stub';
  assert.strictEqual(await caller.ask(), 'stub', 'a strict-mode stub of a copy\'s export reaches the copies that import it');
  assert.strictEqual(await live.detect(), 'stub');
  live.detect = real;
  assert.strictEqual(await caller.ask(), 'real', 'putting the original back restores it');
  live.port = 1;
  assert.strictEqual(live.port, 1);
  live.port = 0;
  live.start();
  assert.strictEqual(live.port, 8080, 'restoring the live value resumes the live binding');
  assert.strictEqual(live.__esModule, true);
  assert.deepStrictEqual(Object.keys(live).sort(), ['detect', 'port', 'start', 'stop']);
  assert.ok(!text('dist/extension.js').includes('__vpeStubbable'), 'the shipped bundle keeps esbuild\'s getter-only exports');
}

async function tsEntry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-build-host-ts-'));
  const put = (name, body) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  };
  const out = () => fs.readFileSync(path.join(dir, 'dist', 'extension.js'), 'utf8');
  try {
    put('src/ts/extension.ts', "import { answer } from './runner';\nexport const activate = (): string => `ts ${answer}`;\n");
    put('src/ts/runner.ts', 'export const answer: number = 42;\n');
    assert.deepStrictEqual(await buildHost(dir), []);
    assert.ok(out().includes('ts '), 'a clean checkout with src/ts/extension.ts and no src/extension.js bundles the TS entry');
    assert.deepStrictEqual(await buildHost(dir, { check: true }), []);

    put('src/extension.js', "'use strict';\nexports.activate = () => 'stale';\n");
    assert.deepStrictEqual(await buildHost(dir), [
      'src/extension.js is hand-written: delete it (and its line in tools/legacy-js-allowlist.json) to port it to TypeScript',
    ], 'a stale hand-written src/extension.js is reported, never silently kept');
    assert.ok(out().includes('ts ') && !out().includes('stale'), 'the bundle still comes from src/ts/extension.ts');
    assert.ok(fs.readFileSync(path.join(dir, 'src', 'extension.js'), 'utf8').includes('stale'), 'the stale file is left alone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** mock_vscode's load() with the built bundle in place of src/extension.js. */
function loadBundle(bundle) {
  const source = require.resolve('../../src/extension.js');
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    const file = resolve.call(this, request, ...rest);
    return file === source ? bundle : file;
  };
  try { return load(); } finally { Module._resolveFilename = resolve; }
}

async function smokeBundle() {
  const bundle = path.join(__dirname, '..', '..', 'dist', 'extension.js');
  assert.ok(fs.existsSync(bundle), 'dist/extension.js is built (npm run build:host)');
  const m = loadBundle(bundle);
  try {
    assert.strictEqual(require.cache[bundle] && require.cache[bundle].exports, m.ext, 'the bundle is what activated');
    assert.strictEqual(typeof m.ext.activate, 'function');
    assert.strictEqual(typeof m.ext.deactivate, 'function');
    assert.ok(m.context.subscriptions.length > 0, 'activate registered its commands and providers');
    assert.ok(m.vscode._providers['videoPreviewEnhanced.player'], 'the custom editor is registered');
    const h = m.open(path.join(__dirname, '..', 'media', 'h264_8_1080p.mp4'));
    await h.shown;
    await h.send({ type: 'ready' });
    await h.until((posted) => posted.some((x) => x.type === 'sessionState'));
    h.panel.dispose();
  } finally {
    m.dispose();
    await m.ext.deactivate();
  }
}

main().then(tsEntry).finally(() => fs.rmSync(root, { recursive: true, force: true })).then(smokeBundle).then(() => finish('build host: ok'), (err) => {
  console.error(err);
  process.exitCode = 1;
});
