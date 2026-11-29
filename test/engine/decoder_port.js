'use strict';
// node test/run.js engine --grep decoder_port: the DecoderPort contract (test/lib/decoder_port_contract.js) on
// media/engine.js decoding a real file with the WebAssembly decoder (test/engine/harness.js), on the wall clock.
const path = require('path');
const { open, checks, sleep, ROOT } = require('./harness');
const { runDecoderPortContract } = require('../lib/decoder_port_contract');

const CLIPS = ['vp8_2s.webm', 's_h264.mp4'];

(async () => {
  const { run, done } = checks('DecoderPort contract: media/engine.js on WebAssembly');
  for (const name of CLIPS) {
    await run(name, () => runDecoderPortContract(`engine ${name}`, async (initialize) => {
      const P = await open(path.join(ROOT, 'test', 'media', 'cases', name), { onCreate: initialize });
      return {
        port: P.player,
        async until(cond, what, ms = 10000) {
          if (!(await P.until(cond, what, ms))) throw new Error(`${what}: not after ${ms} ms`);
        },
        wait: sleep,
        close: P.close,
      };
    }));
  }
  await done();
})();
