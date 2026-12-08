'use strict';
const fs = require('fs');
const path = require('path');
const { renderGif } = require('./lib/gif');
const { ensureMedia } = require('./lib/assets');
const stills = require('./lib/stills');

const SHOT_FILES = ['scopes', 'xray', 'subtitles', 'remote'];

/** The full-window pictures the hero's quick cuts show are made once (or on `shots`). */
async function ensureShots(force) {
  if (!force && SHOT_FILES.every((n) => fs.existsSync(path.join(stills.SHOTS, n + '.jpg')))) return;
  await stills.quickShots(ensureMedia());
}

const TARGETS = {
  shots: () => ensureShots(true),
  hero: async (o) => { await ensureShots(false); await renderGif(require('./timelines/hero'), o); },
  remote: (o) => renderGif(require('./timelines/remote'), o),
  compare: (o) => renderGif(require('./timelines/compare'), o),
  everyday: () => stills.renderEveryday(ensureMedia()),
  tools: () => stills.renderProTools(ensureMedia()),
};
const DEFAULT = ['remote', 'compare', 'everyday', 'tools', 'hero'];

async function main() {
  const args = process.argv.slice(2);
  const o = { stills: args.includes('--stills') };
  const names = args.filter((a) => !a.startsWith('--'));
  const bad = names.filter((n) => !TARGETS[n]);
  if (bad.length) throw new Error(`Unknown image ${bad.join(', ')}; pick from ${Object.keys(TARGETS).join(', ')}`);
  for (const n of names.length ? names : DEFAULT) await TARGETS[n](o);
}

main().catch((e) => { console.error(e); process.exit(1); });
