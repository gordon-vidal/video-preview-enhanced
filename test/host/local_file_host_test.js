'use strict';
// node test/run.js unit --grep local_file_host: apps/web/src/local-file-host.ts keeps a picked file under its clip id
// and sends its session state only once the page is ready; a second file replaces the first and drops its Blob.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const esbuild = require('esbuild');

const WEB = path.resolve(__dirname, '..', '..', 'apps', 'web', 'src');
const out = esbuild.buildSync({
  stdin: { contents: "export { LocalFileHost } from './local-file-host'; export { WebClipFiles } from './main';", resolveDir: WEB, loader: 'ts' },
  bundle: true, format: 'cjs', platform: 'node', target: 'es2022', write: false,
});
const mod = new Module('local-file-host');
mod._compile(out.outputFiles[0].text, path.join(WEB, 'local-file-host.bundle.js'));
const { LocalFileHost, WebClipFiles } = mod.exports;

function setup() {
  const files = new WebClipFiles();
  const host = new LocalFileHost(files);
  const sent = [];
  host.connect((m) => sent.push(m));
  return { files, host, sent };
}
const file = (name, size = 4) => new File([new Uint8Array(size)], name);
const clipIds = (m) => m.clips.map((c) => c.clipId);

{
  const { files, host, sent } = setup();
  const a = file('a.mp4', 7);
  host.open(a);
  assert.deepEqual(sent, [], 'a file opened before ready sends nothing');
  assert.equal(files.fileOf('local-1'), a, 'its Blob is already readable by clip id');
  host.pageReady();
  assert.equal(sent.length, 1, 'ready sends the waiting file');
  assert.equal(sent[0].type, 'sessionState');
  assert.deepEqual(sent[0].order, ['local-1']);
  assert.deepEqual(sent[0].clips, [{ clipId: 'local-1', label: 'a.mp4', name: 'a.mp4', size: 7, kind: 'file', sourceKind: 'file' }]);
}

{
  const { host, sent } = setup();
  host.pageReady();
  assert.deepEqual(sent, [], 'ready with no file sends nothing');
}

{
  const { files, host, sent } = setup();
  host.pageReady();
  const a = file('a.mp4');
  host.open(a);
  assert.equal(sent.length, 1, 'a file opened after ready is sent at once');
  assert.deepEqual(clipIds(sent[0]), ['local-1']);
  const b = file('b.mp4');
  let previousOnSend = null;
  host.connect((m) => { previousOnSend = files.fileOf('local-1'); sent.push(m); });
  host.open(b);
  assert.equal(previousOnSend, a, 'the previous Blob is still readable while the new state is applied');
  assert.equal(sent.length, 2);
  assert.deepEqual(clipIds(sent[1]), ['local-2'], 'the second file replaces the first in the state');
  assert.deepEqual(sent[1].order, ['local-2']);
  assert.equal(files.fileOf('local-2'), b);
  assert.throws(() => files.fileOf('local-1'), /no file for clip local-1/, 'the previous WebClipFiles entry is removed after the new state');
}

{
  const { files, host, sent } = setup();
  host.open(file('a.mp4'));
  host.open(file('b.mp4'));
  assert.throws(() => files.fileOf('local-1'), /no file for clip local-1/, 'a file replaced before ready is dropped too');
  host.pageReady();
  assert.equal(sent.length, 1);
  assert.deepEqual(clipIds(sent[0]), ['local-2'], 'ready sends only the latest file');
}

finish('local file host: pre-ready open waits for ready, post-ready open sends at once, replacing drops the previous Blob');
