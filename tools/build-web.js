#!/usr/bin/env node
'use strict';
// Assembles the static web site in apps/web/dist/: the landing page at / (no script at all) and the player at
// /frame-by-frame-player, with sitemap.xml and robots.txt. The player is built from the package inventory the VSIX check also reads
// (src/package-inventory.js: the page document's assets, the decoder and its workers, the required notices), the
// extension's own page document (src/unified-html.js) and the web start script. The web policy lives here: URLs
// from the site root (/media/...), so a page works at any path, and no editor host behind the page. Nothing here ships in the VSIX.
//   npm ci && npm --prefix ui ci && npm run build && node tools/build-web.js

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { requireHostModule } = require('./host-js');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'apps', 'web', 'dist');
const MARKETPLACE = 'https://marketplace.visualstudio.com/items?itemName=gordon-vidal.video-preview-enhanced';
const SITE = 'https://vekplayer.com';
const LANDING = '/';
const PLAYER = '/frame-by-frame-player';
/** The pictures of the player, on the landing page and for links to the site, taken by tools/shoot-web-preview.js. */
const PREVIEWS = ['player-preview.webp', 'player-preview-narrow.webp', 'og-preview.jpg'];
/**
 * Destinations only, the same in every player state: no file action, file name or setting, no link to a page not built yet.
 * @param {string} route the page it stands on
 */
const siteHeader = (route) => {
  /** @param {string} to */
  const link = (to) => `href="${to}"${to === route ? ' aria-current="page"' : ''}`;
  return `<header class="vpe-site"><a class="vpe-site-brand" ${link(LANDING)}><img class="vpe-site-mark" src="/mark.svg" alt="" width="32" height="32"><span class="vpe-site-name">VEK Player</span></a>
<nav aria-label="Site"><a ${link(PLAYER)}>Frame by frame</a><a href="${MARKETPLACE}" target="_blank" rel="noopener">VS Code</a></nav></header>
`;
};

const REPOSITORY = 'https://github.com/gordon-vidal/video-preview-enhanced';
// One search each: / is the brand and playing local files (privacy, formats, VS Code); the player's page is stepping.
const LANDING_TITLE = 'VEK Player: play local video files in your browser';
const LANDING_DESCRIPTION = 'Open MP4, MOV, MKV, WebM and AVI files in your browser and play them without uploading. HEVC, AV1 and ProRes too. Free, open source, no account.';
const TITLE = 'Frame-by-frame video player online, forward and backward | VEK Player';
const DESCRIPTION = 'Step through a video one frame at a time, forward and backward, exact with variable frame rates. Loop a range, go to a frame number and save a frame as PNG.';
const WEBSITE_ID = `${SITE}/#website`;
const APP_ID = `${SITE}/#app`;
const LICENSE = `${REPOSITORY}/blob/main/LICENSE`;
const AUTHOR = { '@type': 'Person', '@id': 'https://gordonvidal.dev/#person', name: 'Gordon Vidal', url: 'https://gordonvidal.dev/' };
const WEBSITE = { '@type': 'WebSite', '@id': WEBSITE_ID, name: 'VEK Player', url: `${SITE}/`, description: LANDING_DESCRIPTION, inLanguage: 'en' };
const APP = {
  '@type': 'WebApplication',
  '@id': APP_ID,
  name: 'VEK Player',
  url: `${SITE}/`,
  description: LANDING_DESCRIPTION,
  applicationCategory: 'MultimediaApplication',
  operatingSystem: 'Any',
  browserRequirements: 'Requires JavaScript, WebAssembly and WebGL. Uses WebCodecs where available.',
  isAccessibleForFree: true,
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  license: LICENSE,
  author: { '@id': AUTHOR['@id'] },
  featureList: [
    'Local playback of MP4, MOV, MKV, WebM and AVI without upload',
    'Frame-by-frame stepping, forward and backward',
    'A–B loop',
    'Save a frame as PNG at the video’s resolution',
  ],
};
// The web app and the extension's source share an author and nothing else: no isRelatedTo and no sameAs between them.
const CODE = {
  '@type': 'SoftwareSourceCode',
  '@id': `${REPOSITORY}#code`,
  name: 'Video Preview Enhanced',
  codeRepository: REPOSITORY,
  programmingLanguage: 'TypeScript',
  license: LICENSE,
  author: { '@id': AUTHOR['@id'] },
};
const PLAYER_PAGE = {
  '@type': 'WebPage', '@id': `${SITE}${PLAYER}`, url: `${SITE}${PLAYER}`, name: TITLE, description: DESCRIPTION, inLanguage: 'en',
  isPartOf: { '@id': WEBSITE_ID }, about: { '@id': APP_ID },
};

/**
 * The FAQ's structured data, read from the questions the page shows, so the two cannot differ.
 * @param {string} body
 */
function faqOf(body) {
  const items = [...body.matchAll(/<details[^>]*><summary>([^<]+)<\/summary><p>([^<]+)<\/p><\/details>/g)];
  if (!items.length || items.length !== body.split('<details').length - 1) {
    throw new Error('player.html: every FAQ entry must be <details><summary>plain text</summary><p>plain text</p></details>');
  }
  return {
    '@type': 'FAQPage',
    mainEntity: items.map(([, name, text]) => ({ '@type': 'Question', name, acceptedAnswer: { '@type': 'Answer', text } })),
  };
}

/** @param {{ route: string, title: string, description: string, graph: object[], css: string[] }} page */
const headOf = ({ route, title, description, graph, css }) => `<title>${title}</title>
<meta name="description" content="${description}">
<meta name="theme-color" content="#0d1117">
<link rel="canonical" href="${SITE}${route}">
<link rel="icon" type="image/svg+xml" href="/mark.svg">
<meta property="og:type" content="website">
<meta property="og:site_name" content="VEK Player">
<meta property="og:url" content="${SITE}${route}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="${SITE}/og-preview.jpg">
<meta property="og:image:type" content="image/jpeg">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="VEK Player paused on one frame of the film Tears of Steel, (CC) Blender Foundation, CC BY 3.0">
<meta name="twitter:card" content="summary_large_image">
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c')}</script>
${css.map((f) => `<link rel="stylesheet" href="/${f}">`).join('\n')}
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
 * A page's body from apps/web/src, with the footer both pages share put in.
 * @param {string} root
 * @param {string} file
 */
function bodyOf(root, file) {
  /** @param {string} f */
  const read = (f) => fs.readFileSync(path.join(root, 'apps', 'web', 'src', f), 'utf8');
  return read(file)
    .replace('{{FOOTER}}\n', () => read('footer.html'))
    .replaceAll('{{MARKETPLACE}}', MARKETPLACE).replaceAll('{{REPOSITORY}}', REPOSITORY).replaceAll('{{PLAYER}}', PLAYER);
}

/**
 * The landing page: text, pictures and links, no script, so its policy allows none.
 * @param {string} root
 * @returns {string}
 */
function landingHtml(root) {
  const graph = [WEBSITE, APP, CODE, AUTHOR];
  return `<!DOCTYPE html>
<html lang="en" class="vpe-theme-web-dark"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none';">
<meta name="viewport" content="width=device-width, initial-scale=1">
${headOf({ route: LANDING, title: LANDING_TITLE, description: LANDING_DESCRIPTION, graph, css: ['tokens-web.css', 'site.css', 'landing.css'] })}
<body class="vpe-web vpe-landing">
${siteHeader(LANDING)}${bodyOf(root, 'landing.html')}</body></html>
`;
}

/**
 * The player's document: the extension's own builder with site-root URLs, the web's engine config and theme, the site
 * header, the page (apps/web/src/player.html) around the player, the site's stylesheet, then the start script.
 * @param {string} root
 * @param {string} loader
 * @returns {string}
 */
function playerHtml(root, loader) {
  const { ENTRY_SCRIPT, unifiedHtml } = requireHostModule(root, 'unified-html');
  const { decoderUrls, LIBAV_DIR } = requireHostModule(root, 'decoder-assets');
  /** @param {string} f */
  const media = (f) => `/media/${f}`;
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
  const body = bodyOf(root, 'player.html');
  const styled = replaceOnce(themed, '</head>', headOf({ route: PLAYER, title: TITLE, description: DESCRIPTION, graph: [PLAYER_PAGE, faqOf(body)], css: ['site.css'] }));
  const headed = replaceOnce(styled, '<div id="vpe-svelte"></div>', `${siteHeader(PLAYER)}${body}`);
  return replaceOnce(headed, '</body>', '<script src="/main.js"></script>\n</body>');
}

const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${[LANDING, PLAYER].map((route) => `<url><loc>${SITE}${route}</loc></url>`).join('\n')}
</urlset>
`;
const ROBOTS = `User-agent: *
Allow: /

Sitemap: ${SITE}/sitemap.xml
`;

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
  for (const f of ['site.css', 'landing.css']) fs.copyFileSync(path.join(root, 'apps', 'web', 'src', f), path.join(out, f));
  for (const f of PREVIEWS) fs.copyFileSync(path.join(root, 'apps', 'web', 'src', f), path.join(out, f));
  fs.copyFileSync(path.join(root, 'media', 'icon.svg'), path.join(out, 'mark.svg'));
  // The landing page loads no player stylesheet, so it takes the theme's tokens on their own.
  fs.copyFileSync(path.join(root, 'ui', 'src', 'styles', 'tokens-web.css'), path.join(out, 'tokens-web.css'));
  const player = playerHtml(root, loader);
  /** @type {Record<string, string>} */
  const written = {
    'index.html': landingHtml(root),
    // Trap: both files. Cloudflare answers /name from name.html and /name/ from name/index.html; with the folder alone
    // /name, the canonical address, is a 307 to /name/.
    [`${PLAYER.slice(1)}.html`]: player,
    [`${PLAYER.slice(1)}/index.html`]: player,
    'sitemap.xml': SITEMAP,
    'robots.txt': ROBOTS,
  };
  for (const [f, text] of Object.entries(written)) {
    fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
    fs.writeFileSync(path.join(out, f), text);
  }
  await require('esbuild').build({
    entryPoints: [path.join(root, 'apps', 'web', 'src', 'start.ts')],
    outfile: path.join(out, 'main.js'),
    bundle: true,
    format: 'iife',
    target: 'es2022',
    logLevel: 'warning',
  });
  return [...files, ...Object.keys(written), '_headers', 'landing.css', 'main.js', 'mark.svg', 'site.css', 'tokens-web.css', ...PREVIEWS];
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

module.exports = { buildWeb, OUT, SITE, PLAYER };
