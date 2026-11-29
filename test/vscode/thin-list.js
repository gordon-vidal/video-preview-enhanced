'use strict';
const fs = require('node:fs');
const path = require('node:path');
const lib = require('./lib');

function load(cases) {
  const dir = path.join(__dirname, 'thin');
  return fs.readdirSync(dir).filter((file) => file.endsWith('.js')).sort().map((file) => {
    const name = path.basename(file, '.js');
    const checks = require(path.join(dir, file));
    return {
      name,
      thin: true,
      steps: checks.map(({ name: check, ffmpeg, env, settings, fixture, run }) => {
        const id = `${name}/${check}`;
        cases[id] = {
          ffmpeg, env,
          settings: { 'videoPreviewEnhanced.autoplay': false, ...settings },
          async run(vs, h) {
            const player = await lib.fixture(vs, h, fixture);
            await run(player, vs, h);
            return [{ ok: true, problems: [] }];
          },
        };
        return { case: check, caseId: id };
      }),
    };
  });
}

module.exports = { load };
