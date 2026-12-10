#!/usr/bin/env node
'use strict';
// Every file the webview page (src/unified-html.js) loads must exist and survive .vscodeignore, so the packaged
// VSIX is never missing a script, stylesheet or the decoder, and that the web app (apps/, with its web-only
// dependencies and analytics) and the host's TypeScript sources never ship. Offline: no vsce, no network.
//   node tools/check-vsix-assets.js

const fs = require('node:fs');
const path = require('node:path');
const { globToRegExp } = require('./policy-classify');
const { walk } = require('./host-js');

const ROOT = path.join(__dirname, '..');
const LOADER = /^libav-[\d.]+-vpe\.js$/;
/** Trees that must never ship; the probe stands in for files not written yet. */
const NEVER_SHIPS = [
  { dir: 'apps', probe: 'apps/web/src/analytics/index.ts', why: 'the web app is not part of the extension' },
  { dir: 'src/ts', probe: 'src/ts/extension.ts', why: 'the host ships as dist/extension.js only' },
];
const SKIP = new Set(['node_modules', 'dist']);

/**
 * vsce's .vscodeignore reading: comments and blanks dropped, a pattern without a wildcard in its last segment also
 * covers everything below it, and a `!` pattern re-includes what any other pattern excluded.
 * @param {string} text
 * @returns {(file: string) => boolean} true when the file ships
 */
function vscodeIgnoreFilter(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const expand = (p) => (/(^|\/)[^/]*\*[^/]*$/.test(p) ? [p] : [p, /\/$/.test(p) ? `${p}**` : `${p}/**`]);
  const ignore = lines.filter((l) => !l.startsWith('!')).flatMap(expand).map(globToRegExp);
  const negate = lines.filter((l) => l.startsWith('!')).map((l) => l.slice(1)).flatMap(expand).map(globToRegExp);
  return (file) => !ignore.some((re) => re.test(file)) || negate.some((re) => re.test(file));
}

/**
 * The repo-relative files the page loads: every `uri()` the HTML builder calls, the page entry and the decoder files.
 * @param {string} [root]
 * @returns {string[]}
 */
function pageAssets(root = ROOT) {
  const html = require(path.join(root, 'src', 'unified-html.js'));
  const libav = path.join(root, 'media', 'libav-vpe');
  const loader = fs.readdirSync(libav).find((n) => LOADER.test(n));
  if (!loader) throw new Error('no libav-<version>-vpe.js in media/libav-vpe');
  const seen = new Set();
  const base = 'vpe-base';
  html.unifiedHtml({
    cspSource: 'vpe-csp', base, loader, nonce: 'n', cfg: {}, entryScript: html.ENTRY_SCRIPT,
    uri: (...p) => { seen.add(`media/${p.join('/')}`); return `vpe-media/${p.join('/')}`; },
  });
  const stem = loader.replace(/\.js$/, '');
  for (const f of [loader, `${stem}.wasm.js`, `${stem}.wasm.wasm`]) seen.add(`media/libav-vpe/${f}`);
  return [...seen];
}

/**
 * @param {(file: string) => boolean} ships @param {string} [root]
 * @returns {string[]} problems: a never-ship tree whose probe, or any file of it on disk, survives .vscodeignore
 */
function neverShipProblems(ships, root = ROOT) {
  return NEVER_SHIPS.flatMap(({ dir, probe, why }) => {
    const base = path.join(root, dir);
    const files = fs.existsSync(base)
      ? walk(base, () => true, (sub) => SKIP.has(path.basename(sub))).map((f) => path.relative(root, f).replace(/\\/g, '/'))
      : [];
    return [probe, ...files].filter(ships).map((f) => `${f}: ships in the VSIX, add ${dir}/** to .vscodeignore (${why})`);
  });
}

/** @param {string} [root] @returns {string[]} problems */
function checkVsixAssets(root = ROOT) {
  const ships = vscodeIgnoreFilter(fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8'));
  const problems = neverShipProblems(ships, root);
  for (const f of pageAssets(root)) {
    // media/dist/ is build output: the build-* --check tasks own its presence.
    if (!f.startsWith('media/dist/') && !fs.existsSync(path.join(root, f))) problems.push(`${f}: missing`);
    if (!ships(f)) problems.push(`${f}: excluded by .vscodeignore, the packaged page would not load it`);
  }
  return problems;
}

if (require.main === module) {
  const problems = checkVsixAssets();
  for (const p of problems) console.error(`check-vsix-assets: ${p}`);
  if (!problems.length) console.log(`check-vsix-assets: ${pageAssets().length} page assets ship`);
  process.exitCode = problems.length ? 1 : 0;
}

module.exports = { vscodeIgnoreFilter, pageAssets, neverShipProblems, checkVsixAssets };
