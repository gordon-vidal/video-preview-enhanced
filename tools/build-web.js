#!/usr/bin/env node
'use strict';
// Assembles the static web app in apps/web/dist/: the page the extension renders (src/unified-html.js, driven by
// media/page-manifest.json), the decoder workers, the WebAssembly decoder and its licences, and the web start script.
// Nothing here ships in the VSIX, and no test media or web-only dependency enters the extension.
//   npm run build && node tools/build-web.js

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pageAssets } = require('./check-vsix-assets');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'apps', 'web');
const OUT = path.join(WEB, 'dist');
const LOADER = /^libav-[\d.]+-vpe\.js$/;
// media/engine.js and media/xray.js derive these from the decoder worker's URL; they are not in the page's HTML.
const SIBLING_WORKERS = ['media/thumbs-worker.js', 'media/xray-worker.js'];
// The LGPL decoder's notice, full licence and build definition, as in the VSIX (.vscodeignore).
const LICENCES = [
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'media/libav-vpe/LICENSE-NOTE.md',
  'media/libav-vpe/LICENSE-full.txt',
  'media/libav-vpe/vpe-fragments.json',
];
const TEST_MEDIA = /\.(mp4|mkv|mov|avi|webm|wmv|mxf|m2ts|y4m|ts|mts|mpg|mpeg|zip)$/i;

/** @param {string} [root] @returns {string} the decoder loader's file name in media/libav-vpe */
function loaderOf(root = ROOT) {
  const loader = fs.readdirSync(path.join(root, 'media', 'libav-vpe')).find((n) => LOADER.test(n));
  if (!loader) throw new Error('no libav-<version>-vpe.js in media/libav-vpe');
  return loader;
}

/**
 * The engine config the web host hands the page, as src/ts/activation/engine-config.ts does for a webview: same keys,
 * URLs relative to the site root.
 * @param {string} loader
 */
function webEngineCfg(loader) {
  return {
    workerUrl: 'media/decoder-worker.js',
    xrayWorkerUrl: 'media/xray-worker.js',
    libavBase: 'media/libav-vpe',
    loader: `media/libav-vpe/${loader}`,
    variant: 'vpe',
    remote: false,
    debug: false,
    wcFailed: [],
    mem: null,
  };
}

/**
 * The site's files copied from the repository, repo-relative and served at the same path under the site root.
 * @param {string} [root]
 * @returns {string[]}
 */
function siteFiles(root = ROOT) {
  return [...new Set([...pageAssets(root), ...SIBLING_WORKERS, ...LICENCES])].sort();
}

/**
 * The page's document: the extension's own builder with the web's URLs and engine config, then the web start script.
 * @param {string} [root]
 * @returns {string}
 */
function indexHtml(root = ROOT) {
  const html = require(path.join(root, 'src', 'unified-html.js'));
  const loader = loaderOf(root);
  const page = html.unifiedHtml({
    cspSource: "'self'",
    uri: (...p) => `media/${p.join('/')}`,
    base: 'media/libav-vpe',
    loader,
    nonce: crypto.randomBytes(16).toString('base64'),
    cfg: { engine: webEngineCfg(loader), clips: [] },
    entryScript: html.ENTRY_SCRIPT,
  });
  const end = page.lastIndexOf('</body>');
  if (end < 0) throw new Error('unifiedHtml returned no </body>');
  return `${page.slice(0, end)}<script src="main.js"></script>\n${page.slice(end)}`;
}

/** @param {string} [root] @returns {Promise<string[]>} the site's files, relative to apps/web/dist */
async function buildWeb(root = ROOT) {
  const out = path.join(root, 'apps', 'web', 'dist');
  const files = siteFiles(root);
  const missing = files.filter((f) => !fs.existsSync(path.join(root, f)));
  if (missing.length) throw new Error(`missing (run npm run build first): ${missing.join(', ')}`);
  const media = files.filter((f) => TEST_MEDIA.test(f));
  if (media.length) throw new Error(`video files never enter the site: ${media.join(', ')}`);
  fs.rmSync(out, { recursive: true, force: true });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
    fs.copyFileSync(path.join(root, f), path.join(out, f));
  }
  fs.copyFileSync(path.join(root, 'apps', 'web', 'public', '_headers'), path.join(out, '_headers'));
  fs.writeFileSync(path.join(out, 'index.html'), indexHtml(root));
  const esbuild = require('esbuild');
  await esbuild.build({
    entryPoints: [path.join(root, 'apps', 'web', 'src', 'start.ts')],
    outfile: path.join(out, 'main.js'),
    bundle: true,
    format: 'iife',
    target: 'es2022',
    logLevel: 'warning',
  });
  return [...files, '_headers', 'index.html', 'main.js'];
}

if (require.main === module) {
  buildWeb().then(
    (files) => console.log(`build-web: ${files.length} files in ${path.relative(ROOT, OUT)}`),
    (e) => {
      console.error(`build-web: ${e && e.message ? e.message : e}`);
      process.exitCode = 1;
    },
  );
}

module.exports = { buildWeb, siteFiles, webEngineCfg, OUT, WEB };
