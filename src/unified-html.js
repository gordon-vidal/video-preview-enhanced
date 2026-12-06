// @ts-check
'use strict';
const { assetTags, frameSourcesOf } = require('./page-assets');
const { barHtml, playFlashHtml, unmutePillHtml } = require('../media/dist/bar-html');
const { folderRailHtml } = require('./folder-rail-html');

// checkJs: start
/**
 * @typedef {object} UnifiedHtmlInput
 * @property {string} cspSource
 * @property {(...p: string[]) => string} uri
 * @property {string} base
 * @property {string} loader
 * @property {string} nonce
 * @property {unknown} cfg
 * @property {boolean} [sequence]
 * @property {number} [framePort]
 * @property {string} [transport]
 * @property {boolean} [debug]
 * @property {boolean} [canCompare]
 * @property {boolean} [folder]
 * @property {string} [bodyClass]
 * @property {string} [entryScript]
 * @property {boolean} [svelteUi]  the Svelte 5 player (ui/, ADR 0010) over the page
 * @property {string[]} [inlineCss]
 * @property {Record<string, string>} [inlineScripts]
 */

const UNIFIED_CSS = ['tokens-vscode.css', 'player.css', 'compare.css', 'folder-rail.css'];

// Load order matters: each script reads globals the ones before it define.
const UNIFIED_SCRIPTS = [
  'membudget.js', 'timestretch.js', 'pool.js', 'framestream.js', 'hdr.js', 'dist/platform-core.js', 'dist/engine-core.js',
  'dist/playback-core.js', 'thumbs.js', 'gl-renderer.js', 'codec-utils.js', 'decoder-boot.js', 'engine.js', 'picture.js', 'inspect.js',
  'scopes.js', 'exactframe.js', 'xray.js', 'modes.js',
  'range-drag.js', 'timefmt.js', 'abloop.js', 'autoplay.js',
  'debug-probe.js', 'frame-player.js',
  // Before the UI bundle: its Signals reuse the session's runtime (tools/signals-shared.mjs).
  'dist/session-core.js',
  'dist/webview-ui.js',
  'compare-grid.js', 'compare-compositor.js', 'compare-metrics.js',
  'compare-debug.js',
  'ui-primitives.js', 'player-state.js', 'player-ui-input.js',
  'player-ui.js',
  'player-subs.js', 'player-tool-hosts.js', 'player-probe.js',
  'player-engine-adapter.js',
];

const ENTRY_SCRIPT = 'dist/page-entry.js';

const SVELTE_CSS = ['dist/vpe-ui.css', 'svelte-host.css'];
const SVELTE_SCRIPT = 'dist/vpe-ui.js';

/**
 * The page's stylesheets and scripts, `entry` last.
 * @param {{ svelteUi?: boolean, entry?: string }} [o]
 */
function unifiedAssets({ svelteUi = false, entry } = {}) {
  const cssFiles = svelteUi ? [...UNIFIED_CSS, ...SVELTE_CSS] : UNIFIED_CSS;
  const scripts = svelteUi ? [...UNIFIED_SCRIPTS, SVELTE_SCRIPT] : UNIFIED_SCRIPTS;
  return { cssFiles, scriptFiles: entry ? [...scripts, entry] : scripts };
}

/** @param {unknown} v */
const jsonForScript = (v) => String(JSON.stringify(v)).replace(/</g, '\\u003c');

/** @param {UnifiedHtmlInput} p */
function unifiedHtml(p) {
  const { cspSource, uri, base, nonce } = p;
  const csp = [
    "default-src 'none'",
    `img-src ${cspSource} blob: data:`,
    `media-src ${cspSource} blob: data:`,
    `style-src 'nonce-${nonce}' ${cspSource}`,
    // The decoder worker is created from a blob and imports libav.js and its WebAssembly.
    `script-src 'nonce-${nonce}' ${cspSource} blob: 'wasm-unsafe-eval'`,
    'worker-src blob:',
    ['connect-src', cspSource, 'blob:',
      ...frameSourcesOf({ framePort: p.framePort, transport: p.transport || 'message', debug: !!p.debug })].join(' '),
  ].join('; ');
  // Early decoder fetch: engine.js takes self.vpeEarly; image sequences have no decoder.
  const stem = `${base}/${p.loader}`.replace(/\.js$/, '');
  const early = p.sequence ? [] : [uri('decoder-worker.js'), `${base}/${p.loader}`, `${stem}.wasm.js`, `${stem}.wasm.wasm`];
  const earlyJs = early.length ? `<script nonce="${nonce}">{const controller=new AbortController(), responses={};self.vpeEarly={controller,responses};for(const u of ${jsonForScript(early)})responses[u]=fetch(u,{signal:controller.signal}).catch(()=>null);}</script>\n` : '';
  const { cssFiles, scriptFiles } = unifiedAssets({ svelteUi: !!p.svelteUi, entry: p.entryScript });
  const { styles, scripts } = assetTags({
    uri, nonce, cssFiles, scriptFiles, inlineCss: p.inlineCss, inlineScripts: p.inlineScripts,
  });
  const classes = [p.bodyClass ? String(p.bodyClass).replace(/[^\w -]/g, '') : '', p.svelteUi ? 'vpe-svelte' : ''].filter(Boolean);
  const bodyClass = classes.length ? ` class="${classes.join(' ')}"` : '';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp};">
<meta name="viewport" content="width=device-width, initial-scale=1">
${earlyJs}${styles}
</head><body${bodyClass}>
<script type="application/json" id="cfg">${jsonForScript(p.cfg)}</script>
<div id="main">
<div id="stage" class="fit">
  <canvas id="canvas" hidden role="img" aria-label="Video"></canvas>
  <div id="cells"></div>
  <div id="subs" hidden></div>
  <div id="overlay"><div id="message">Opening…</div><div id="hint"></div><button id="action" class="vpe-btn vpe-btn-main" aria-label="Overlay action" hidden></button></div>
  <div id="dropHint" hidden aria-hidden="true">Drop to compare</div>
  ${playFlashHtml}
  ${unmutePillHtml}
  <div id="toast" hidden aria-hidden="true"></div>
  <div id="notice" hidden>
    <span id="noticeText"></span>
    <button id="noticeAction" class="vpe-btn vpe-btn-main" aria-label="Notice action"></button>
    <button id="noticeSettings" class="vpe-btn noticeSecondary" aria-label="Notice settings" hidden></button>
    <button id="noticeHide" class="vpe-btn noticeSecondary" aria-label="Hide this notice" hidden></button>
    <button id="noticeClose" class="vpe-close" title="Dismiss" aria-label="Dismiss">×</button>
  </div>
  <div id="capCallout" class="vpe-pop callout" role="dialog" hidden></div>
</div>
${p.folder ? folderRailHtml() : ''}
</div>
${barHtml({ canCompare: p.canCompare !== false, folder: !!p.folder })}
<div id="panel" class="panel" role="dialog" aria-label="Player settings" hidden></div>
<div id="sheet" hidden></div>
<div id="ctxmenu" class="ctxmenu" role="menu" aria-label="Player menu" tabindex="-1" hidden></div>
<div id="menu" role="menu" aria-label="Video actions" hidden></div>
<div id="live" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
${p.svelteUi ? '<div id="vpe-svelte"></div>\n' : ''}${scripts}
</body></html>`;
}
// checkJs: end

module.exports = { unifiedHtml, unifiedAssets, UNIFIED_CSS, UNIFIED_SCRIPTS, ENTRY_SCRIPT };
