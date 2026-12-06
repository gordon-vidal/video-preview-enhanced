'use strict';
const path = require('path');
const { ensureAssets, ROOT } = require('./mockup/assets');
const { renderGif } = require('./mockup/gif');
const { renderEveryday, renderProTools } = require('./mockup/stills');

const OUT = path.join(ROOT, 'media', 'marketing');

const sidebar = (root, dirs, files) => '<div class="h">EXPLORER</div><div class="sec">&#x2304; ' + root + '</div>' +
  dirs.map((d) => '<div class="it">&#x203A; ' + d + '</div>').join('') +
  files.map((f) => '<div class="it" data-f="' + f + '"><span class="d"></span>' + f + '</div>').join('');
const REMOTE_SIDE = sidebar('RENDER-BOX [SSH: RENDER-BOX]', ['dailies', 'plates'],
  ['tears_of_steel_4k.mov', 'tos_4k_prores.mov', 'tos_grade_v3.mxf', 'tos_proxy_1080p.mp4']);
const HERO_SIDE = sidebar('TEARS-OF-STEEL', ['grades'], ['tears_of_steel.mkv', 'tos_150k.mp4', 'tos_grade_b.mov', 'tos_take2.mxf']);

const TARGETS = {
  hero: (a, o) => renderGif({ ...a, ...o, name: 'hero', timeline: 'hero-timeline.js', out: path.join(OUT, 'hero.gif'), side: HERO_SIDE }),
  remote: (a, o) => renderGif({ ...a, ...o, name: 'remote-ssh', timeline: 'remote-timeline.js', out: path.join(OUT, 'remote-ssh.gif'), side: REMOTE_SIDE }),
  compare: (a, o) => renderGif({ ...a, ...o, name: 'compare', timeline: 'compare-timeline.js', out: path.join(OUT, 'compare.gif') }),
  everyday: (a) => renderEveryday({ ...a, out: path.join(OUT, 'everyday.jpg') }),
  tools: (a) => renderProTools({ ...a, out: path.join(OUT, 'pro-tools.jpg') }),
};

async function main() {
  const args = process.argv.slice(2);
  const stills = args.includes('--stills');
  const names = args.filter((a) => !a.startsWith('--'));
  const bad = names.filter((n) => !TARGETS[n]);
  if (bad.length) throw new Error(`Unknown image ${bad.join(', ')}; pick from ${Object.keys(TARGETS).join(', ')}`);
  const assets = ensureAssets();
  for (const n of names.length ? names : Object.keys(TARGETS)) await TARGETS[n](assets, { stills });
}

main().catch((e) => { console.error(e); process.exit(1); });
