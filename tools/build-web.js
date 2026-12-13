#!/usr/bin/env node
'use strict';
// Assembles the static web app in apps/web/dist/ from the package inventory the VSIX check also reads
// (src/package-inventory.js: the page document's assets, the decoder and its workers, the required notices), the
// extension's own page document (src/unified-html.js) and the web start script. The web policy lives here: URLs
// relative to the site root and no editor host behind the page. Nothing here ships in the VSIX.
//   npm ci && npm --prefix ui ci && npm run build && node tools/build-web.js

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { requireHostModule } = require('./host-js');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'apps', 'web', 'dist');

/**
 * The page's document: the extension's own builder with site-root URLs and the web's engine config, then the start script.
 * @param {string} root
 * @param {string} loader
 * @returns {string}
 */
function indexHtml(root, loader) {
  const { ENTRY_SCRIPT, unifiedHtml } = requireHostModule(root, 'unified-html');
  const { decoderUrls, LIBAV_DIR } = requireHostModule(root, 'decoder-assets');
  /** @param {string} f */
  const media = (f) => `media/${f}`;
  const base = media(LIBAV_DIR);
  const engine = { ...decoderUrls({ media, base, loader }), remote: false, debug: false, wcFailed: [], mem: null };
  const page = unifiedHtml({
    cspSource: "'self'",
    uri: (/** @type {string[]} */ ...p) => media(p.join('/')),
    base,
    loader,
    nonce: crypto.randomBytes(16).toString('base64'),
    cfg: { engine, clips: [] },
    entryScript: ENTRY_SCRIPT,
  });
  const end = page.lastIndexOf('</body>');
  if (end < 0) throw new Error('unifiedHtml returned no </body>');
  return `${page.slice(0, end)}<script src="main.js"></script>\n${page.slice(end)}`;
}

/**
 * @param {string} [root] the repository
 * @param {string} [out] the site folder, emptied first
 * @returns {Promise<string[]>} the site's files, relative to `out`
 */
async function buildWeb(root = ROOT, out = path.join(root, 'apps', 'web', 'dist')) {
  const { loader, files } = requireHostModule(root, 'package-inventory').packageInventory(root);
  const missing = files.filter((/** @type {string} */ f) => !fs.existsSync(path.join(root, f)));
  if (missing.length) throw new Error(`missing (media/dist/ comes from npm run build): ${missing.join(', ')}`);
  fs.rmSync(out, { recursive: true, force: true });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
    fs.copyFileSync(path.join(root, f), path.join(out, f));
  }
  fs.copyFileSync(path.join(root, 'apps', 'web', 'public', '_headers'), path.join(out, '_headers'));
  fs.writeFileSync(path.join(out, 'index.html'), indexHtml(root, loader));
  await require('esbuild').build({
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

module.exports = { buildWeb, OUT };
