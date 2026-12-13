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
  const added = [];
  const add = files.add.bind(files);
  files.add = (id, blob) => { added.push(id); add(id, blob); };
  const host = new LocalFileHost(files);
  const sent = [];
  host.connect((m) => sent.push(m));
  return { files, host, sent, added };
}
const file = (name, size = 4) => new File([new Uint8Array(size)], name);
const clipIds = (m) => m.clips.map((c) => c.clipId);

{
  const { files, host, sent, added } = setup();
  const a = file('a.mp4', 7);
  host.open(a);
  assert.deepEqual(sent, [], 'a file opened before ready sends nothing');
  assert.equal(added.length, 1);
  const [id] = added;
  assert.equal(files.fileOf(id), a, 'its Blob is already readable by clip id');
  host.pageReady();
  assert.equal(sent.length, 1, 'ready sends the waiting file');
  assert.deepEqual(sent[0], {
    type: 'sessionState',
    clips: [{ clipId: id, label: 'a.mp4', name: 'a.mp4', size: 7, kind: 'file' }],
    order: [id],
    capture: false,
    maxVideos: 1,
    sourceKind: 'file',
  });
}

{
  const { host, sent } = setup();
  host.pageReady();
  assert.deepEqual(sent, [], 'ready with no file sends nothing');
}

{
  const { files, host, sent, added } = setup();
  host.pageReady();
  const a = file('a.mp4');
  host.open(a);
  assert.equal(sent.length, 1, 'a file opened after ready is sent at once');
  const [idA] = added;
  assert.deepEqual(clipIds(sent[0]), [idA]);
  const b = file('b.mp4');
  let previousOnSend = null;
  host.connect((m) => { previousOnSend = files.fileOf(idA); sent.push(m); });
  host.open(b);
  const idB = added[1];
  assert.notEqual(idB, idA, 'the second file gets its own clip id');
  assert.equal(previousOnSend, a, 'the previous Blob is still readable while the new state is applied');
  assert.equal(sent.length, 2);
  assert.deepEqual(clipIds(sent[1]), [idB], 'the second file replaces the first in the state');
  assert.deepEqual(sent[1].order, [idB]);
  assert.equal(files.fileOf(idB), b);
  assert.throws(() => files.fileOf(idA), /no file for clip/, 'the previous WebClipFiles entry is removed after the new state');
}

{
  const { files, host, sent, added } = setup();
  host.open(file('a.mp4'));
  host.open(file('b.mp4'));
  assert.throws(() => files.fileOf(added[0]), /no file for clip/, 'a file replaced before ready is dropped too');
  host.pageReady();
  assert.equal(sent.length, 1);
  assert.deepEqual(clipIds(sent[0]), [added[1]], 'ready sends only the latest file');
}

{
  // A reload is a new host: the page saved its place under the old load's clip id, which must not name the new file.
  const first = setup();
  const second = setup();
  first.host.open(file('same.mp4', 9));
  second.host.open(file('same.mp4', 9));
  const ids = [...first.added, ...second.added];
  assert.equal(new Set(ids).size, 2, `each load numbers its clips apart: ${ids.join(', ')}`);
  for (const id of ids) assert.doesNotMatch(id, /same|mp4/, `the clip id carries no part of the file name: ${id}`);
}

finish('local file host: pre-ready open waits for ready, post-ready open sends at once, replacing drops the previous Blob, ids differ across loads');
