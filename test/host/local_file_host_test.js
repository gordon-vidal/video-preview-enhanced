'use strict';
// node test/run.js unit --grep local_file_host: apps/web/src/local-file-host.ts keeps a picked file under its clip id
// and shows it through the session state once the page is ready. A later file replaces it through the session state
// too (one tile at frame 0, paused, capture off, even with Compare capture on) while the previous file stays held until the new clip's decoder shows a picture; if
// it cannot play, the previous clip comes back at its reported place and the file action says so. The file bar learns
// the name of each file the session shows, the rollback's included, and nothing for a file sent before ready. Each
// file goes out with its track header's rotation once that is read; a later pick before then drops it unsent.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const esbuild = require('esbuild');

const WEB = path.resolve(__dirname, '..', '..', 'apps', 'web', 'src');
const out = esbuild.buildSync({
  stdin: { contents: "export { LocalFileHost, readFileRotation } from './local-file-host'; export { WebClipFiles } from './main';", resolveDir: WEB, loader: 'ts' },
  bundle: true, format: 'cjs', platform: 'node', target: 'es2022', write: false,
});
const mod = new Module('local-file-host');
mod._compile(out.outputFiles[0].text, path.join(WEB, 'local-file-host.bundle.js'));
const { LocalFileHost, WebClipFiles, readFileRotation } = mod.exports;

/** Answers each file's rotation at once (its `turn` property, else 0), or holds it in `pending` when `hold` is set. */
function rotations({ hold = false } = {}) {
  const pending = [];
  const read = (f, done) => (hold ? pending.push({ f, done }) : done(f.turn || 0));
  return { read, pending };
}

function setup({ ready = false, reader = rotations() } = {}) {
  const files = new WebClipFiles();
  const added = [];
  const add = files.add.bind(files);
  files.add = (id, blob) => { added.push(id); add(id, blob); };
  const statuses = [];
  const shows = [];
  const host = new LocalFileHost(files, { onStatus: (text) => statuses.push(text), onShow: (name) => shows.push(name) }, reader.read);
  const sent = [];
  host.connect((m) => sent.push(m));
  if (ready) host.pageReady();
  const has = (id) => { try { files.fileOf(id); return true; } catch { return false; } };
  return { files, host, sent, added, statuses, shows, has };
}
const file = (name, size = 4, turn = 0) => Object.assign(new File([new Uint8Array(size)], name), { turn });
const clipIds = (m) => m.clips.map((c) => c.clipId);
const playing = { type: 'playing' };
const cannotPlay = { type: 'cannotPlay', message: 'This file could not be opened.' };
const replaceOf = (id, name, size = 4, rotation = 0) => ({
  type: 'sessionState',
  clips: [{ clipId: id, label: name, name, size, kind: 'file', rotation }],
  order: [id],
  capture: false,
  maxVideos: 1,
  sourceKind: 'file',
});

/** Ready, file A shown (its decoder reported a picture), then a `pos` at `t` (none when null). */
function withShownA(t = 1 / 3) {
  const s = setup({ ready: true });
  s.host.open(file('a.mp4'));
  const [idA] = s.added;
  s.host.onEngineReport(idA, playing);
  if (t !== null) s.host.onPageMessage({ type: 'pos', clipId: idA, t, d: 4 });
  s.sent.length = 0;
  return { ...s, idA };
}

{
  const { files, host, sent, added, shows } = setup();
  const a = file('a.mp4', 7);
  host.open(a);
  assert.deepEqual(sent, [], 'a file opened before ready sends nothing');
  assert.deepEqual(shows, [], 'and names no file to the bar');
  assert.equal(added.length, 1);
  const [id] = added;
  assert.equal(files.fileOf(id), a, 'its Blob is already readable by clip id');
  host.pageReady();
  assert.equal(sent.length, 1, 'ready sends the waiting file');
  assert.deepEqual(shows, ['a.mp4'], 'the bar names the file the session now shows');
  assert.deepEqual(sent[0], {
    type: 'sessionState',
    clips: [{ clipId: id, label: 'a.mp4', name: 'a.mp4', size: 7, kind: 'file', rotation: 0 }],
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
  const { host, sent, added } = setup({ ready: true });
  host.open(file('a.mp4'));
  assert.equal(sent.length, 1, 'a first file opened after ready is sent at once');
  assert.equal(sent[0].type, 'sessionState', 'the first file is the session state');
  assert.deepEqual(clipIds(sent[0]), [added[0]]);
}

{
  // Replacement: the whole session state again, so a Compare capture the user toggled never makes it a second tile.
  const { host, sent, added, has, idA } = withShownA();
  host.open(file('b.mp4', 9));
  const idB = added[1];
  assert.notEqual(idB, idA, 'the second file gets its own clip id');
  assert.deepEqual(sent, [replaceOf(idB, 'b.mp4', 9)], 'a replacement is the session state of the new file alone');
  assert.ok(has(idA), 'the previous Blob is held until the new clip shows a picture');
  assert.ok(has(idB));
  host.onEngineReport(idB, playing);
  assert.equal(has(idA), false, 'the new clip showed a picture: the previous Blob is released');
  assert.ok(has(idB));
  assert.equal(sent.length, 1, 'confirmation sends nothing to the page');
}

{
  // Failed replacement: the previous clip comes back, then returns to its reported place once it shows a picture.
  const { host, sent, added, has, statuses, shows, idA } = withShownA(10 / 30);
  host.open(file('broken.mp4'));
  const idB = added[1];
  host.onPageMessage({ type: 'pos', clipId: idB, t: 0, d: 0.1 });
  host.onEngineReport(idB, cannotPlay);
  assert.deepEqual(sent.slice(1), [replaceOf(idA, 'a.mp4')], 'the previous clip is opened again in place of the failed one');
  assert.equal(has(idB), false, 'the failed file is released');
  assert.ok(has(idA), 'the previous file is kept');
  assert.deepEqual(statuses.slice(-1), ['“broken.mp4”: This file could not be opened. Still showing “a.mp4”.'], 'the file action says what happened');
  assert.deepEqual(shows, ['a.mp4', 'broken.mp4', 'a.mp4'], 'the bar names the failed pick, then the clip back on screen');
  host.onEngineReport(idA, playing);
  assert.deepEqual(sent.slice(2), [{ type: 'goto', clipId: idA, t: 10 / 30 }], 'the previous clip returns to its place once it shows a picture');
  host.onEngineReport(idA, playing);
  assert.equal(sent.length, 3, 'the place is restored once');
  host.onEngineReport(idB, playing);
  host.onEngineReport(idB, cannotPlay);
  assert.equal(sent.length, 3, 'late reports of the failed clip change nothing');
}

{
  // A previous clip at its start needs no goto.
  const { host, sent, added, idA } = withShownA(null);
  host.open(file('broken.mp4'));
  host.onEngineReport(added[1], cannotPlay);
  host.onEngineReport(idA, playing);
  assert.deepEqual(sent.map((m) => m.type), ['sessionState', 'sessionState'], 'no position reported: no goto');
}

{
  // A failure after the new clip showed a picture is the page's to show: the previous file is long gone.
  const { host, sent, added, has, statuses, idA } = withShownA();
  host.open(file('b.mp4'));
  const idB = added[1];
  host.onEngineReport(idB, playing);
  host.onEngineReport(idB, cannotPlay);
  assert.equal(sent.length, 1);
  assert.ok(has(idB));
  assert.equal(has(idA), false);
  assert.equal(statuses.filter(Boolean).length, 0, 'no status for a clip that already played');
}

{
  // Rapid double replacement: B is dropped when C is picked, A stays held until C settles.
  const { host, sent, added, has, idA } = withShownA(0.5);
  host.open(file('b.mp4'));
  const idB = added[1];
  host.open(file('c.mp4'));
  const idC = added[2];
  assert.deepEqual(sent, [replaceOf(idB, 'b.mp4'), replaceOf(idC, 'c.mp4')], 'C replaces B the same way');
  assert.equal(has(idB), false, 'the unsettled B is released when C is picked');
  assert.ok(has(idA), 'A is still held: nothing has shown a picture since');
  host.onEngineReport(idB, playing);
  assert.ok(has(idA), 'a late picture of B confirms nothing');
  host.onEngineReport(idB, cannotPlay);
  assert.equal(sent.length, 2, 'a late failure of B restores nothing');
  host.onEngineReport(idC, cannotPlay);
  assert.deepEqual(sent[2], replaceOf(idA, 'a.mp4'), 'C failing brings back A, the last clip that played');
  host.onEngineReport(idA, playing);
  assert.deepEqual(sent[3], { type: 'goto', clipId: idA, t: 0.5 });
}

{
  // Rapid double replacement where C plays: A and B are both gone.
  const { host, added, has, idA } = withShownA();
  host.open(file('b.mp4'));
  host.open(file('c.mp4'));
  host.onEngineReport(added[2], playing);
  assert.deepEqual([has(idA), has(added[1]), has(added[2])], [false, false, true]);
}

{
  // A -> B -> C, C plays, then every late report of A and B: nothing is sent, named, said or held again.
  const { host, sent, added, has, statuses, shows, idA } = withShownA(0.5);
  host.open(file('b.mp4'));
  host.open(file('c.mp4'));
  const [, idB, idC] = added;
  host.onEngineReport(idC, playing);
  const before = { sent: sent.length, statuses: [...statuses], shows: [...shows] };
  for (const id of [idA, idB]) {
    host.onEngineReport(id, cannotPlay);
    host.onEngineReport(id, playing);
    host.onPageMessage({ type: 'pos', clipId: id, t: 3, d: 4 });
  }
  assert.deepEqual({ sent: sent.length, statuses, shows }, before, 'late reports of A and B change nothing');
  assert.deepEqual([has(idA), has(idB), has(idC)], [false, false, true], 'only C is held');
  host.onEngineReport(idC, cannotPlay);
  assert.equal(sent.length, before.sent, 'C failing after its picture is the page\'s to show: no rollback to A');
}

{
  // A pick while A is coming back: A stays held for the new file, and its stale place is not applied over it.
  const { host, sent, added, has, idA } = withShownA(1);
  host.open(file('b.mp4'));
  host.onEngineReport(added[1], cannotPlay);
  host.open(file('c.mp4'));
  const idC = added[2];
  assert.deepEqual(sent[2], replaceOf(idC, 'c.mp4'));
  host.onEngineReport(idA, playing);
  assert.equal(sent.length, 3, 'no goto for A once C was picked');
  assert.ok(has(idA));
  host.onEngineReport(idC, playing);
  assert.equal(has(idA), false);
}

{
  // A file that fails with nothing before it: the page shows its own message, the file stays.
  const { host, sent, added, has, statuses } = setup({ ready: true });
  host.open(file('broken.mp4'));
  host.onEngineReport(added[0], cannotPlay);
  assert.equal(sent.length, 1);
  assert.ok(has(added[0]));
  assert.deepEqual(statuses.filter(Boolean), []);
}

{
  // The status line clears on the next pick.
  const { host, added, statuses } = withShownA();
  host.open(file('broken.mp4'));
  host.onEngineReport(added[1], cannotPlay);
  host.open(file('c.mp4'));
  assert.equal(statuses[statuses.length - 1], '', 'a new pick clears the failure status');
}

{
  // The position comes from the shown clip's own pos reports only.
  const { host, sent, added, idA } = withShownA(2);
  host.onPageMessage({ type: 'pos', clipId: 'other', t: 3, d: 4 });
  host.onPageMessage({ type: 'pos', clipId: idA, t: Number.NaN, d: 4 });
  host.onPageMessage({ type: 'pos', clipId: idA, t: -1, d: 4 });
  host.onPageMessage({ type: 'pos', clipId: idA, t: Number.POSITIVE_INFINITY, d: 4 });
  host.open(file('broken.mp4'));
  host.onEngineReport(added[1], cannotPlay);
  host.onEngineReport(idA, playing);
  assert.deepEqual(sent[sent.length - 1], { type: 'goto', clipId: idA, t: 2 });
}

{
  // Two broken files in a row: A's restart at frame 0 reports pos 0 before its goto, which must not lose A's place.
  const { host, sent, added, idA } = withShownA(2);
  host.open(file('broken1.mp4'));
  host.onEngineReport(added[1], cannotPlay);
  host.onPageMessage({ type: 'pos', clipId: idA, t: 0, d: 4 });
  host.open(file('broken2.mp4'));
  host.onEngineReport(added[2], cannotPlay);
  host.onEngineReport(idA, playing);
  assert.deepEqual(sent[sent.length - 1], { type: 'goto', clipId: idA, t: 2 }, 'A comes back at 2 s, not at 0');
}

{
  // The page's other messages are never forwarded, logged or answered: the host keeps a number from pos and nothing else.
  const { host, sent } = withShownA();
  const logged = [];
  const saved = {};
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    saved[k] = console[k];
    console[k] = (...a) => logged.push(a.join(' '));
  }
  try {
    for (const m of [
      { type: 'log', msg: 'secret-name.mp4 opened' },
      { type: 'tiles', tiles: ['x'], current: 'x' },
      { type: 'readBlock', clipId: 'x', pos: 0, len: 10 },
      { type: 'pref', key: 'k', value: 'secret-name.mp4' },
      null,
      'secret-name.mp4',
    ]) host.onPageMessage(m);
  } finally {
    Object.assign(console, saved);
  }
  assert.deepEqual(sent, [], 'no page message is answered or echoed');
  assert.deepEqual(logged, [], 'no page message is logged');
}

{
  // The player's Fullscreen button and F ask the host: unanswered, the control does nothing.
  const { host, sent } = withShownA();
  host.onPageMessage({ type: 'fullscreen' });
  host.onPageMessage({ type: 'fullscreen' });
  assert.deepEqual(sent, [{ type: 'fullscreen', active: true }, { type: 'fullscreen', active: false }], 'each ask turns it on, then off');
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

{
  const { files, host, sent, added } = setup();
  host.open(file('a.mp4'));
  host.open(file('b.mp4'));
  assert.throws(() => files.fileOf(added[0]), /no file for clip/, 'a file replaced before ready is dropped');
  host.pageReady();
  assert.equal(sent.length, 1);
  assert.deepEqual(clipIds(sent[0]), [added[1]], 'ready sends only the latest file, as the session state');
}

{
  // Rotation: each file carries its own, and a rollback brings A back with A's.
  const { host, sent, added } = setup({ ready: true });
  host.open(file('a.mp4', 4, 90));
  const idA = added[0];
  host.onEngineReport(idA, playing);
  host.open(file('b.mp4', 4, 0));
  host.onEngineReport(added[1], cannotPlay);
  assert.deepEqual(sent, [replaceOf(idA, 'a.mp4', 4, 90), replaceOf(added[1], 'b.mp4'), replaceOf(idA, 'a.mp4', 4, 90)]);
}

{
  // A turned file replaced before its rotation is read: only the replacement is held and shown, unturned.
  const reader = rotations({ hold: true });
  const { host, sent, added, statuses } = setup({ ready: true, reader });
  host.open(file('turned.mp4', 4, 90));
  host.open(file('plain.mp4', 5, 0));
  assert.deepEqual([sent, added, statuses], [[], [], []], 'nothing is held, shown or said before a rotation is read');
  const [turned, plain] = reader.pending;
  plain.done(0);
  turned.done(90);
  assert.equal(added.length, 1, 'the superseded file is never held');
  assert.deepEqual(sent, [replaceOf(added[0], 'plain.mp4', 5)], 'only the replacement, with its own rotation');
}

(async () => {
  // The real reader: a moov after a large mdat is found by header reads; slices stay far below the file size.
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(8 + body.length), Buffer.from(type, 'latin1'), body]); };
  const matrix = Buffer.alloc(36);
  [0, 0x10000, 0, -0x10000, 0, 0, 0, 0, 0x40000000].forEach((v, i) => matrix.writeInt32BE(v, i * 4));
  const hdlr = box('hdlr', Buffer.alloc(8), Buffer.from('vide'), Buffer.alloc(12));
  const moov = box('moov', box('trak', box('tkhd', Buffer.alloc(40), matrix, Buffer.alloc(8)), box('mdia', hdlr)));
  const bytes = Buffer.concat([box('ftyp', Buffer.from('isom'), Buffer.alloc(4)), box('mdat', Buffer.alloc(4 << 20)), moov]);
  const ask = async (name, data) => {
    const f = new File([data], name);
    let sliced = 0;
    const slice = f.slice.bind(f);
    f.slice = (a, b) => { sliced += Math.min(b, f.size) - a; return slice(a, b); };
    const degrees = await new Promise((done) => readFileRotation(f, done));
    return { degrees, sliced };
  };
  const late = await ask('late.mp4', bytes);
  assert.equal(late.degrees, 90, 'the moov at the end is read');
  assert.ok(late.sliced < 4096, `header reads only: ${late.sliced} bytes of ${bytes.length}`);
  assert.deepEqual(await ask('late.webm', bytes), { degrees: 0, sliced: 0 }, 'not an MP4 family name: nothing is read');
  assert.equal((await ask('cut.mp4', bytes.subarray(0, bytes.length - 20))).degrees, 0, 'a cut moov is 0');
  assert.equal((await ask('text.mp4', Buffer.from('not an mp4 at all'))).degrees, 0);
  finish('local file host: first open and every replacement are the session state of one file with its own rotation, the previous Blob is held until a picture and restored at its place on failure, rapid picks settle on the last');
})();
