'use strict';
// node test/run.js engine --grep host_seam: what media/engine.js tells the VS Code host while it opens and plays a
// real file on WebAssembly (docs/adr/0008-engine-host-and-byte-source.md): every byte through readBlock, one 'softVideo' capability
// report and one 'playing' when the first picture shows.
const assert = require('assert');
const path = require('path');
const { open, checks, ROOT } = require('./harness');

(async () => {
  const { run, done } = checks('engine host seam: media/engine.js on WebAssembly');
  await run('vp8_2s.webm', async () => {
    const reads = [];
    const P = await open(path.join(ROOT, 'test', 'media', 'cases', 'vp8_2s.webm'), { onRead: (pos, n) => reads.push([pos, n]) });
    try {
      assert.ok(reads.length > 0 && reads[0][0] === 0, `the first read is the start of the file: ${JSON.stringify(reads)}`);
      await P.until(() => P.hostMessages.some((m) => m.type === 'playing'), 'playing', 5000);
      assert.deepStrictEqual(P.hostMessages.filter((m) => m.type !== 'decodeSpeed'),
        [{ type: 'softVideo', codec: 'vp8', depth: 8 }, { type: 'playing' }]);
    } finally { P.close(); }
  });
  await run('a player leaves its host to whoever made it', async () => {
    const P = await open(path.join(ROOT, 'test', 'media', 'cases', 'vp8_2s.webm'));
    try {
      P.player.dispose();
      const source = P.host.openBytes(P.player.meta.size);
      const read = source.read(0, 4);
      read.catch(() => {});
      assert.ok(read instanceof Promise, 'the host still opens bytes after the player that used it is gone');
      source.dispose();
    } finally { P.close(); }
  });
  await done();
})();
