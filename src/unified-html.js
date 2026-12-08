// @ts-check
'use strict';
const { assetTags, frameSourcesOf } = require('./page-assets');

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
 * @property {string} [bodyClass]
 * @property {string} [entryScript]
 * @property {string[]} [inlineCss]
 * @property {Record<string, string>} [inlineScripts]
 */

const UNIFIED_CSS = ['tokens-vscode.css', 'player.css', 'compare.css', 'folder-rail.css', 'dist/vpe-ui.css'];

// Load order matters: each script reads globals the ones before it define.
const UNIFIED_SCRIPTS = [
  'membudget.js', 'timestretch.js', 'pool.js', 'hdr.js', 'dist/platform-core.js', 'dist/engine-core.js',
  'dist/playback-core.js', 'thumbs.js', 'gl-renderer.js', 'codec-utils.js', 'decoder-boot.js', 'engine.js', 'picture.js', 'inspect.js',
  'scopes.js', 'exactframe.js', 'xray.js', 'modes.js',
  'range-drag.js', 'timefmt.js', 'abloop.js', 'autoplay.js',
  'frame-player.js',
  // Before the UI bundle: its Signals reuse the session's runtime (tools/signals-shared.mjs).
  'dist/session-core.js',
  'dist/webview-ui.js',
  'compare-grid.js', 'compare-compositor.js', 'compare-metrics.js',
  'player-ui-input.js',
  'player-subs.js', 'player-tool-hosts.js',
  'player-engine-adapter.js',
  // The Svelte 5 player (ui/, ADR 0010): the page's only view.
  'dist/vpe-ui.js',
];

// The test probes (about 1,700 lines), only with cfg.debug: each goes after the script it needs.
const DEBUG_SCRIPTS = { 'autoplay.js': 'debug-probe.js', 'compare-metrics.js': 'compare-debug.js', 'player-tool-hosts.js': 'player-probe.js' };

const ENTRY_SCRIPT = 'dist/page-entry.js';

/**
 * The page's stylesheets and scripts, `entry` last; the test probes only with `debug`.
 * @param {{ entry?: string, debug?: boolean }} [o]
 */
function unifiedAssets({ entry, debug } = {}) {
  const base = debug ? UNIFIED_SCRIPTS.flatMap((f) => (DEBUG_SCRIPTS[f] ? [f, DEBUG_SCRIPTS[f]] : [f])) : UNIFIED_SCRIPTS;
  return { cssFiles: UNIFIED_CSS, scriptFiles: entry ? [...base, entry] : base };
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
  const { cssFiles, scriptFiles } = unifiedAssets({ entry: p.entryScript, debug: !!p.debug });
  const { styles, scripts } = assetTags({
    uri, nonce, cssFiles, scriptFiles, inlineCss: p.inlineCss, inlineScripts: p.inlineScripts,
  });
  const classes = [p.bodyClass ? String(p.bodyClass).replace(/[^\w -]/g, '') : '', 'vpe-svelte'].filter(Boolean);
  const bodyClass = ` class="${classes.join(' ')}"`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp};">
<meta name="viewport" content="width=device-width, initial-scale=1">
${earlyJs}${styles}
</head><body${bodyClass}>
<script type="application/json" id="cfg">${jsonForScript(p.cfg)}</script>
<div id="vpe-svelte"></div>
<div id="subs" hidden></div>
${scripts}
</body></html>`;
}
// checkJs: end

module.exports = { unifiedHtml, unifiedAssets, UNIFIED_CSS, UNIFIED_SCRIPTS, DEBUG_SCRIPTS, ENTRY_SCRIPT };
