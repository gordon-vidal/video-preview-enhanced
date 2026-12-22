'use strict';
// node test/run.js unit --grep web_build: the static web app's assembly (tools/build-web.js) from the package inventory
// (src/package-inventory.js) the VSIX check (tools/check-vsix-assets.js) reads too: the sibling workers and required
// notices are staged, no test video enters the site, the site never ships in the VSIX, and a missing file fails the
// build by name. Builds into scratch folders, never apps/web/dist.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { vscodeIgnoreFilter, neverShipProblems } = require('../../tools/check-vsix-assets');
const { walk } = require('../../tools/host-js');
const { packageInventory } = require('../../src/package-inventory');
const { scratchDir, removeScratchDir } = require('../lib/scratch_dir');

const ROOT = path.resolve(__dirname, '..', '..');
const VIDEO = /\.(mp4|mkv|mov|avi|webm|wmv|mxf|m2ts|y4m|ts|mts|mpg|mpeg|zip)$/i;
const REQUIRED = [
  'media/decoder-worker.js', 'media/thumbs-worker.js', 'media/xray-worker.js',
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'media/libav-vpe/LICENSE-NOTE.md', 'media/libav-vpe/LICENSE-full.txt', 'media/libav-vpe/vpe-fragments.json',
];
const filesUnder = (dir) => walk(dir, () => true).map((f) => path.relative(dir, f).replace(/\\/g, '/')).sort();

(async () => {
  const inv = packageInventory(ROOT);
  for (const f of REQUIRED) assert.ok(inv.files.includes(f), `the inventory lists ${f}`);
  assert.ok(inv.page.includes('media/dist/page-entry.js') && inv.page.includes('media/player.css'), 'the page document\'s assets');
  assert.deepEqual(inv.files, [...new Set(inv.files)].sort(), 'once each, sorted');

  const scratch = scratchDir('vpe-web-build');
  try {
    const out = path.join(scratch, 'site');
    const reported = await buildWeb(ROOT, out);
    const staged = filesUnder(out);
    assert.deepEqual(staged, [...reported].sort(), 'buildWeb reports exactly what it staged');
    for (const f of [...REQUIRED, 'index.html', 'frame-by-frame-player.html', 'frame-by-frame-player/index.html', 'main.js', 'site.css', 'landing.css', 'tokens-web.css', 'sitemap.xml', 'robots.txt', '_headers']) assert.ok(staged.includes(f), `the site has ${f}`);
    assert.deepEqual(staged.filter((f) => VIDEO.test(f) || f.startsWith('test/')), [], 'no test media in the site');
    for (const f of inv.files) assert.ok(fs.readFileSync(path.join(out, f)).equals(fs.readFileSync(path.join(ROOT, f))), `${f} copied as is`);
    // Cloudflare serves /name from name.html and /name/ from name/index.html, each without a redirect.
    const html = fs.readFileSync(path.join(out, 'frame-by-frame-player.html'), 'utf8');
    assert.equal(fs.readFileSync(path.join(out, 'frame-by-frame-player', 'index.html'), 'utf8'), html, 'one player page at both addresses');
    assert.ok(fs.readFileSync(path.join(out, 'mark.svg')).equals(fs.readFileSync(path.join(ROOT, 'media', 'icon.svg'))), 'the mark is the extension\'s icon');
    const landing = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    for (const [name, page] of [['the landing page', landing], ['the player', html]]) {
      assert.doesNotMatch(page, /\{\{/, `${name}: a placeholder is left`);
      const relative = [...page.matchAll(/ (?:src|href)="([^"]*)"/g)].map((m) => m[1]).filter((u) => !/^(\/|https:\/\/|#)/.test(u));
      assert.deepEqual(relative, [], `${name}: a URL that depends on the page's own path`);
    }
    const early = JSON.parse(/for\(const u of (\[[^\]]*\])\)/.exec(html)[1]);
    assert.deepEqual(early, ['/media/decoder-worker.js', ...[inv.loader, inv.loader.replace(/\.js$/, '.wasm.js'), inv.loader.replace(/\.js$/, '.wasm.wasm')].map((f) => `/media/libav-vpe/${f}`)]);
    const cfg = JSON.parse(/<script type="application\/json" id="cfg">([^]*?)<\/script>/.exec(html)[1]);
    assert.equal(cfg.engine.workerUrl, '/media/decoder-worker.js');
    assert.equal(cfg.engine.remote, false);
    assert.ok(html.indexOf('<script src="/main.js"></script>') > html.indexOf('dist/page-entry.js'), 'the start script after the page entry');
    assert.ok(html.indexOf('<header class="vpe-site">') < html.indexOf('<div id="vpe-svelte">'), 'the site header above the player');
    assert.ok(html.indexOf('href="/site.css"') > html.indexOf('dist/vpe-ui.css'), 'the site stylesheet after the page\'s');

    // The VSIX never carries the site: every staged path under apps/web/dist is ignored, and the never-ship check
    // walks a built apps/web/dist (it skips dist/ folders elsewhere).
    const ships = vscodeIgnoreFilter(fs.readFileSync(path.join(ROOT, '.vscodeignore'), 'utf8'));
    assert.deepEqual(staged.map((f) => `apps/web/dist/${f}`).filter(ships), []);
    const fake = path.join(scratch, 'fake');
    fs.mkdirSync(path.join(fake, 'apps', 'web', 'dist', 'media'), { recursive: true });
    fs.writeFileSync(path.join(fake, 'apps', 'web', 'dist', 'media', 'engine.js'), '');
    const leaky = neverShipProblems((f) => f.startsWith('apps/web/dist/'), fake);
    assert.ok(leaky.some((p) => p.startsWith('apps/web/dist/media/engine.js: ships')), leaky.join('\n'));

    // A missing file fails the build by name and leaves no half-built site behind it.
    const copy = path.join(scratch, 'repo');
    for (const f of [...inv.files, ...['decoder-assets', 'page-assets', 'unified-html', 'package-inventory'].map((m) => `src/${m}.js`),
      'apps/web/public/_headers', 'media/platform/mp4-rotation.ts', 'ui/src/styles/tokens-web.css', 'media/icon.svg', ...fs.readdirSync(path.join(ROOT, 'apps', 'web', 'src')).map((f) => `apps/web/src/${f}`)]) {
      fs.mkdirSync(path.dirname(path.join(copy, f)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, f), path.join(copy, f));
    }
    const copyOut = path.join(copy, 'apps', 'web', 'dist');
    await buildWeb(copy, copyOut);
    for (const gone of ['media/xray-worker.js', 'media/libav-vpe/LICENSE-NOTE.md', 'THIRD_PARTY_NOTICES.md']) {
      const saved = fs.readFileSync(path.join(copy, gone));
      fs.rmSync(path.join(copy, gone));
      await assert.rejects(buildWeb(copy, copyOut), (e) => e.message.includes(`missing (media/dist/ comes from npm run build): ${gone}`), gone);
      assert.ok(fs.existsSync(path.join(copyOut, 'index.html')), 'the previous site stays until the inputs are complete');
      fs.writeFileSync(path.join(copy, gone), saved);
    }
    fs.rmSync(path.join(copy, 'src', 'package-inventory.js'));
    await assert.rejects(buildWeb(copy, copyOut), /src\/package-inventory\.js is generated from src\/ts\/package-inventory\.ts: run `npm run build:host`/);
  } finally {
    removeScratchDir(scratch);
  }
  finish('web_build_test: the site has the workers, notices and no test media, never ships in the VSIX, and names a missing file');
})().catch((e) => { console.error(e); process.exitCode = 1; });
