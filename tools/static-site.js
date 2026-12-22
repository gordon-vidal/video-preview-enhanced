'use strict';
// Serves an assembled static site (tools/build-web.js) the way its static host does: the file's media type and the
// site's _headers rules (Cloudflare Pages syntax). Used by the review launcher's --web and the headless web tests.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

/** @param {string} file @returns {string} */
const typeOf = (file) => TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';

/**
 * Cloudflare Pages' _headers: a path pattern line, then indented `Name: value` lines.
 * @param {string} text
 * @returns {{ pattern: string, headers: Record<string, string> }[]}
 */
function parseHeaders(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: line.trim(), headers: {} });
      continue;
    }
    const m = /^\s+([^:]+):\s*(.*)$/.exec(line);
    if (m && rules.length) rules[rules.length - 1].headers[m[1].trim()] = m[2].trim();
  }
  return rules;
}

/** @param {{ pattern: string, headers: Record<string, string> }[]} rules @param {string} urlPath */
function headersFor(rules, urlPath) {
  const out = {};
  for (const r of rules) {
    const re = new RegExp(`^${r.pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    if (re.test(urlPath)) Object.assign(out, r.headers);
  }
  return out;
}

/**
 * The file a URL path names, or null outside `dir`. As on Cloudflare, /name/ is name/index.html and /name is name.html;
 * /name with only a folder behind it, which Cloudflare redirects to /name/, names no file here.
 * @param {string} dir @param {string} urlPath @returns {string | null}
 */
function fileUnder(dir, urlPath) {
  const file = path.resolve(dir, `.${urlPath.endsWith('/') ? `${urlPath}index.html` : urlPath}`);
  const rel = path.relative(dir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const isFile = (/** @type {string} */ f) => !!fs.statSync(f, { throwIfNoEntry: false })?.isFile();
  return !path.extname(file) && !isFile(file) && isFile(`${file}.html`) ? `${file}.html` : file;
}

/**
 * An http server for the site in `dir`. `hook(urlPath, send, res)` sees each path first and returns true when it
 * answered (tests use it to drop or delay files). With `loopbackOnly`, a request whose Host is not this machine's
 * loopback name is refused, so a page on another site cannot reach the server through a rebinding DNS name.
 * @param {string} dir
 * @param {{ hook?: (urlPath: string, send: () => void, res: http.ServerResponse) => boolean, loopbackOnly?: boolean, headers?: Record<string, string> }} [opts]
 */
function createSiteServer(dir, { hook, loopbackOnly = false, headers = {} } = {}) {
  const root = fs.realpathSync(dir);
  const rules = parseHeaders(fs.readFileSync(path.join(root, '_headers'), 'utf8'));
  const server = http.createServer((req, res) => {
    const refuse = (status) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(`${status}\n`); };
    if (loopbackOnly) {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      const host = String(req.headers.host || '').toLowerCase();
      if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) { refuse(403); return; }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET, HEAD'); refuse(405); return; }
    let urlPath;
    try { urlPath = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname); } catch { refuse(400); return; }
    const file = urlPath.includes('\0') ? null : fileUnder(root, urlPath);
    const send = () => {
      let real = '';
      try { real = fs.realpathSync(file || ''); } catch {}
      const rel = real ? path.relative(root, real) : '';
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.toLowerCase() === '_headers' || !fs.statSync(real).isFile()) { refuse(404); return; }
      res.writeHead(200, {
        'Content-Type': typeOf(real),
        'Content-Length': fs.statSync(real).size,
        'X-Content-Type-Options': 'nosniff',
        ...headers,
        ...headersFor(rules, urlPath),
      });
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(real).pipe(res);
    };
    if (hook && hook(urlPath, send, res)) return;
    send();
  });
  return server;
}

module.exports = { TYPES, typeOf, parseHeaders, headersFor, fileUnder, createSiteServer };
