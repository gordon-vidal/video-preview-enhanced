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
const MARKETPLACE = 'https://marketplace.visualstudio.com/items?itemName=gordon-vidal.video-preview-enhanced';
// The V is the player's playhead and the E three ruler ticks; src/mark.svg is the same V on its own.
const WORDMARK = '<svg class="vpe-site-mark" viewBox="0 0 50 18" aria-hidden="true"><path class="is-signal" d="M0 1h4.2L8 10.2 11.8 1H16L8 17z"/><path d="M20 1h11v3H20zM20 7.5h11v3H20zM20 14h11v3H20zM35 1h3.2v6.4L44.6 1H49l-7.2 7.6L49.6 17h-4.4l-7-7.6V17H35z"/></svg>';
// Destinations only, the same in every player state: no file action, file name or setting, no link to a page not built yet.
const SITE_HEADER = `<header class="vpe-site"><span class="vpe-site-brand">${WORDMARK}<span class="vpe-sr">VEK </span>Player</span>
<nav aria-label="Site"><a href="./" aria-current="page">Frame by frame</a><a href="${MARKETPLACE}" target="_blank" rel="noopener">VS Code</a></nav></header>
`;

const REPOSITORY = 'https://github.com/gordon-vidal/video-preview-enhanced';
const TITLE = 'Frame-by-Frame Video Player Online, No Upload | VEK Player';
const DESCRIPTION = 'Step through MP4, MOV, MKV and HEVC video frame by frame, forward or backwards, in your browser. Loop a range and save frames as PNG. Nothing is uploaded.';
// No canonical, og:url or og:image: they need the site's public address, which is not settled.
const APP = {
  '@type': 'WebApplication',
  name: 'VEK Player',
  description: DESCRIPTION,
  applicationCategory: 'MultimediaApplication',
  operatingSystem: 'Any',
  browserRequirements: 'Requires JavaScript, WebAssembly and WebGL. Uses WebCodecs where available.',
  isAccessibleForFree: true,
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  license: `${REPOSITORY}/blob/main/LICENSE`,
  featureList: [
    'Frame-by-frame stepping, forward and backwards',
    'Variable-frame-rate stepping by the pictures in the file',
    'Local playback of MP4, MOV, MKV, WebM and AVI without upload',
    'Zoomable frame ruler',
    'A–B loop',
    'Save a frame as PNG at the video’s resolution',
  ],
};

/**
 * The FAQ's structured data, read from the questions the page shows, so the two cannot differ.
 * @param {string} home
 */
function faqOf(home) {
  const items = [...home.matchAll(/<details[^>]*><summary>([^<]+)<\/summary><p>([^<]+)<\/p><\/details>/g)];
  if (!items.length || items.length !== home.split('<details').length - 1) {
    throw new Error('home.html: every FAQ entry must be <details><summary>plain text</summary><p>plain text</p></details>');
  }
  return {
    '@type': 'FAQPage',
    mainEntity: items.map(([, name, text]) => ({ '@type': 'Question', name, acceptedAnswer: { '@type': 'Answer', text } })),
  };
}

/** @param {string} home */
const headOf = (home) => `<title>${TITLE}</title>
<meta name="description" content="${DESCRIPTION}">
<meta name="theme-color" content="#0d0e11">
<link rel="icon" type="image/svg+xml" href="mark.svg">
<meta property="og:type" content="website">
<meta property="og:site_name" content="VEK Player">
<meta property="og:title" content="${TITLE}">
<meta property="og:description" content="${DESCRIPTION}">
<meta name="twitter:card" content="summary">
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': [APP, faqOf(home)] }).replace(/</g, '\\u003c')}</script>
<link rel="stylesheet" href="site.css">
</head>`;

/**
 * @param {string} page
 * @param {string} find
 * @param {string} replace
 * @returns {string}
 */
function replaceOnce(page, find, replace) {
  const at = page.indexOf(find);
  if (at < 0 || page.indexOf(find, at + 1) >= 0) throw new Error(`unifiedHtml must contain ${find} exactly once`);
  return page.slice(0, at) + replace + page.slice(at + find.length);
}

/**
 * The page's document: the extension's own builder with site-root URLs, the web's engine config and theme, the site
 * header, the home page (apps/web/src/home.html) around the player, the site's stylesheet, then the start script.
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
    bodyClass: 'vpe-web',
  });
  // On <html>: player.css derives its :root tokens from --vpe-fg there, so the theme must be set where they resolve.
  const themed = replaceOnce(page, '<html lang="en">', '<html lang="en" class="vpe-theme-web-dark">');
  const home = fs.readFileSync(path.join(root, 'apps', 'web', 'src', 'home.html'), 'utf8')
    .replaceAll('{{MARKETPLACE}}', MARKETPLACE).replaceAll('{{REPOSITORY}}', REPOSITORY);
  const styled = replaceOnce(themed, '</head>', headOf(home));
  const headed = replaceOnce(styled, '<div id="vpe-svelte"></div>', `${SITE_HEADER}${home}`);
  return replaceOnce(headed, '</body>', '<script src="main.js"></script>\n</body>');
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
  for (const f of ['site.css', 'mark.svg']) fs.copyFileSync(path.join(root, 'apps', 'web', 'src', f), path.join(out, f));
  fs.writeFileSync(path.join(out, 'index.html'), indexHtml(root, loader));
  await require('esbuild').build({
    entryPoints: [path.join(root, 'apps', 'web', 'src', 'start.ts')],
    outfile: path.join(out, 'main.js'),
    bundle: true,
    format: 'iife',
    target: 'es2022',
    logLevel: 'warning',
  });
  return [...files, '_headers', 'index.html', 'main.js', 'mark.svg', 'site.css'];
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
