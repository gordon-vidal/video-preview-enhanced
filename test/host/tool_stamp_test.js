'use strict';
// node test/run.js unit --grep tool_stamp: src/tool-stamp.js, the stamp that keeps a checked ffmpeg's version cached until
// the binary changes, with an injected disk: size and times of the file and its folder, and for a snap's command (a link
// to /usr/bin/snap, which a refresh leaves alone) the snap's current revision.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileStamp, nodeStampFs } = require('../../src/tool-stamp');

function disk({ stats = {}, links = {} } = {}) {
  return {
    async stat(p) { const s = stats[links[p] || p]; if (!s) throw new Error('ENOENT'); return s; },
    async lstat(p) { const s = stats[p]; if (!s) throw new Error('ENOENT'); return s; },
    async readlink(p) { if (!links[p]) throw new Error('EINVAL'); return links[p]; },
  };
}
const st = (size, mtimeMs) => ({ size, mtimeMs });

(async () => {
  const plain = disk({ stats: { '/usr/bin/ffmpeg': st(10, 1000.4), '/usr/bin': st(0, 2000) } });
  assert.strictEqual(await fileStamp('/usr/bin/ffmpeg', plain), '10:1000:2000');
  assert.strictEqual(await fileStamp('/nowhere/ffmpeg', plain), null);

  const snap = (rev) => disk({
    stats: { '/snap/bin/ffmpeg': st(13, 500), '/snap/bin/ffmpeg.ffprobe': st(13, 500), '/snap/bin': st(0, 600), '/usr/bin/snap': st(9, 700) },
    links: { '/snap/bin/ffmpeg': '/usr/bin/snap', '/snap/bin/ffmpeg.ffprobe': '/usr/bin/snap', '/snap/ffmpeg/current': rev },
  });
  const before = await fileStamp('/snap/bin/ffmpeg', snap('1286'));
  const after = await fileStamp('/snap/bin/ffmpeg', snap('1301'));
  assert.ok(before && after);
  assert.notStrictEqual(before, after, 'a snap refresh changes the stamp, although /usr/bin/snap did not change');
  assert.match(after, /1301/);
  assert.match(await fileStamp('/snap/bin/ffmpeg.ffprobe', snap('1301')), /1301/, 'ffprobe: the same snap');
  assert.strictEqual(await fileStamp('/snap/bin/ffmpeg', disk({ stats: { '/snap/bin/ffmpeg': st(13, 500) } })), null, 'no revision: no stamp');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-stamp-'));
  try {
    const f = path.join(tmp, 'ffmpeg');
    fs.writeFileSync(f, 'abc');
    assert.match(await fileStamp(f, nodeStampFs), /^3:\d+:\d+$/);
    assert.match(await fileStamp(f), /^3:\d+:\d+$/, 'the real disk by default');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  finish('tool stamp: ok');
})().catch((e) => { console.error(e); process.exit(1); });
