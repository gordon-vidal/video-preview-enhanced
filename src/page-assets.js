// @ts-check
'use strict';
const fs = require('fs');
const path = require('path');

// checkJs: start
/** Small helper scripts up to this size are inlined on remote hosts: each webview resource is an SSH round trip. */
const INLINE_SCRIPT_MAX_BYTES = 16 * 1024;
/** @type {Map<string, string>} */
const mediaCache = new Map();

/** @param {string} css */
function escapeStyle(css) {
  return String(css).replace(/<\/style/gi, '<\\/style');
}

/** @param {string} js */
function escapeScript(js) {
  return String(js).replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

/**
 * @param {string} mediaDir
 * @param {string} file
 * @returns {string | null}
 */
function readMediaAsset(mediaDir, file) {
  if (!mediaDir || !file) return null;
  const full = path.join(mediaDir, file);
  const cached = mediaCache.get(full);
  if (cached !== undefined) return cached;
  try {
    const text = fs.readFileSync(full, 'utf8');
    mediaCache.set(full, text);
    return text;
  } catch {
    return null;
  }
}

/**
 * @param {string} mediaDir
 * @param {{ cssFiles?: string[], scriptFiles?: string[], inlineScripts?: boolean }} o
 * @returns {{ inlineCss: string[], inlineScripts: Record<string, string> }}
 */
function inlineAssetsFor(mediaDir, { cssFiles = [], scriptFiles = [], inlineScripts = false } = {}) {
  /** @type {string[]} */
  const inlineCss = [];
  let cssOk = cssFiles.length > 0;
  for (const f of cssFiles) {
    const text = readMediaAsset(mediaDir, f);
    if (text === null) { cssOk = false; break; }
    inlineCss.push(text);
  }
  /** @type {Record<string, string>} */
  const scripts = {};
  if (inlineScripts && mediaDir) {
    for (const f of scriptFiles) {
      const text = readMediaAsset(mediaDir, f);
      if (text !== null && text.length <= INLINE_SCRIPT_MAX_BYTES) scripts[f] = text;
    }
  }
  return { inlineCss: cssOk ? inlineCss : [], inlineScripts: scripts };
}

/**
 * @param {{ uri: (...p: string[]) => string, nonce: string, cssFiles: string[], scriptFiles: string[],
 *   inlineCss?: string[], inlineScripts?: Record<string, string> }} p
 */
function assetTags({ uri, nonce, cssFiles, scriptFiles, inlineCss, inlineScripts }) {
  const styles = Array.isArray(inlineCss) && inlineCss.length
    ? inlineCss.map((css) => `<style nonce="${nonce}">${escapeStyle(css)}</style>`).join('\n')
    : cssFiles.map((f) => `<link rel="stylesheet" href="${uri(f)}">`).join('\n');
  const inlined = inlineScripts || {};
  const scripts = scriptFiles.map((s) => (Object.prototype.hasOwnProperty.call(inlined, s)
    ? `<script nonce="${nonce}" data-src="${s}">${escapeScript(inlined[s])}</script>`
    : `<script nonce="${nonce}" src="${uri(s)}"></script>`)).join('\n');
  return { styles, scripts };
}

/** @param {{ framePort?: number, transport: string, debug: boolean }} p */
function frameSourcesOf({ framePort, transport, debug }) {
  const loopback = framePort ? `127.0.0.1:${framePort}` : '';
  if (!loopback) return [];
  return [
    ...((debug || transport === 'http') ? [`http://${loopback}`] : []),
    // 'http' too: a Compare that grows to a large grid moves its new tiles to WebSockets.
    ...((debug || transport === 'ws' || transport === 'http') ? [`ws://${loopback}`] : []),
  ];
}

/** @param {unknown} v */
const jsonForScript = (v) => String(JSON.stringify(v)).replace(/</g, '\\u003c');

/**
 * The head script that starts downloading the decoder's files before any other script runs: the first decoder takes
 * `self.vpeEarly` (media/decoder-boot.js), the page aborts it if none does (media/page/EarlyFetch.ts).
 * @param {string[]} urls
 * @param {string} [nonce]
 * @param {'low' | 'high'} [priority] a web page passes 'low' so its own scripts and styles load first
 */
function earlyFetchScript(urls, nonce, priority) {
  const attr = nonce ? ` nonce="${nonce}"` : '';
  const opts = priority ? `{priority:${jsonForScript(priority)},signal:controller.signal}` : '{signal:controller.signal}';
  return `<script${attr}>{const controller=new AbortController(), responses={};self.vpeEarly={controller,responses};for(const u of ${jsonForScript(urls)})responses[u]=fetch(u,${opts}).catch(()=>null);}</script>`;
}
// checkJs: end

module.exports = {
  assetTags, earlyFetchScript, jsonForScript, inlineAssetsFor, frameSourcesOf, escapeStyle, escapeScript, readMediaAsset, INLINE_SCRIPT_MAX_BYTES,
};
