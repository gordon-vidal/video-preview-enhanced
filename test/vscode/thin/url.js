'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../lib');
const server = require('../../urlserver');
const { check, advance } = require('../thin-actions');

module.exports = [
  ...[['mp4-proxy', 'src.mp4', false], ['hls-native', 'master.m3u8', true]].map(([name, file, native]) =>
    check(name, null, async (_, vs, h) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-thin-url-'));
      let srv;
      try {
        assert.ok(server.makeStreams(dir, h.ffmpeg));
        srv = await server.start(dir);
        const player = new lib.Player(vs, h, path.join(dir, file));
        vs.send({ openUrl: `${srv.base}/media/${file}` });
        await lib.waitOpen(player);
        await player.waitFirstFrame();
        const state = await advance(player);
        assert.equal(state.playback?.decision === 'native', native);
        assert.ok(srv.hits.some((hit) => hit.path === `/media/${file}` && hit.method === 'GET'));
        if (!native) assert.ok(srv.hits.some((hit) => hit.path === '/media/src.mp4' && hit.range.startsWith('bytes=')));
      } finally {
        await srv?.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, { ffmpeg: native })),
];
