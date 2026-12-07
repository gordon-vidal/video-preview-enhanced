'use strict';
// The webview digital twin's host side: the real src/extension.js (activated over test/host/mock_vscode.js) resolves
// real custom-editor panels whose webview is a page served here to a real browser. Host -> page goes over Server-Sent
// Events, page -> host over POST, both in order. Zero dependencies; binds 127.0.0.1 on an OS-assigned port.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { load } = require('../host/mock_vscode');

const ROOT = path.resolve(__dirname, '..', '..');
const VIEW_TYPE = 'videoPreviewEnhanced.player';

// The extension reads VPE_UI each time it renders a page (reloads too): servers alive together share one UI.
const uiHold = { ui: null, count: 0, saved: undefined };
function holdUi(ui) {
  if (uiHold.count && uiHold.ui !== ui) throw new Error(`twin: a ${uiHold.ui} server is running; ${ui} needs its own phase`);
  if (!uiHold.count) { uiHold.saved = process.env.VPE_UI; uiHold.ui = ui; if (ui === 'legacy') process.env.VPE_UI = 'legacy'; else delete process.env.VPE_UI; }
  uiHold.count++;
}
function releaseUi() {
  if (--uiHold.count > 0) return;
  uiHold.ui = null;
  if (uiHold.saved === undefined) delete process.env.VPE_UI; else process.env.VPE_UI = uiHold.saved;
}

const TYPES = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.vtt': 'text/vtt', '.srt': 'text/plain', '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
};

/** Typed arrays and ArrayBuffers cross the wire as base64, as VS Code's postMessage carries them as binary. */
function encodeBinary(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Buffer.isBuffer(v)) v = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return { __twinBin: 'ArrayBuffer', b64: Buffer.from(v).toString('base64') };
  if (ArrayBuffer.isView(v)) {
    return { __twinBin: v.constructor.name, b64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') };
  }
  if (Array.isArray(v)) return v.map(encodeBinary);
  const out = {};
  for (const [k, x] of Object.entries(v)) if (x !== undefined && typeof x !== 'function') out[k] = encodeBinary(x);
  return out;
}

function decodeBinary(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decodeBinary);
  if (typeof v.__twinBin === 'string' && typeof v.b64 === 'string') {
    const b = Buffer.from(v.b64, 'base64');
    const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    if (v.__twinBin === 'ArrayBuffer') return ab;
    const C = globalThis[v.__twinBin];
    return typeof C === 'function' ? new C(ab) : new Uint8Array(ab);
  }
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = decodeBinary(x);
  return out;
}

/** The page half of the bridge: VS Code's acquireVsCodeApi, once per page, as in a real webview. */
function bridgeScript(panelId, version, state) {
  const json = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
  return `(() => {
  const PANEL = ${json(panelId)}, VERSION = ${version};
  let state = ${json(state === undefined ? null : state)};
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const enc = (v) => {
    if (v === null || typeof v !== 'object') return typeof v === 'function' ? undefined : v;
    if (v instanceof ArrayBuffer) return { __twinBin: 'ArrayBuffer', b64: b64(new Uint8Array(v)) };
    if (ArrayBuffer.isView(v)) return { __twinBin: v.constructor.name, b64: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    if (Array.isArray(v)) return v.map(enc);
    const o = {}; for (const k of Object.keys(v)) { const x = enc(v[k]); if (x !== undefined) o[k] = x; } return o;
  };
  const dec = (v) => {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(dec);
    if (typeof v.__twinBin === 'string') {
      const s = atob(v.b64), u8 = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
      if (v.__twinBin === 'ArrayBuffer') return u8.buffer;
      const C = self[v.__twinBin]; return typeof C === 'function' ? new C(u8.buffer) : u8;
    }
    const o = {}; for (const k of Object.keys(v)) o[k] = dec(v[k]); return o;
  };
  const queue = []; let sending = false;
  const flush = async () => {
    if (sending) return; sending = true;
    try {
      while (queue.length) {
        const batch = queue.splice(0);
        await fetch('/twin/msg?panel=' + PANEL + '&v=' + VERSION, { method: 'POST', body: JSON.stringify(batch) }).catch(() => {});
      }
    } finally { sending = false; }
  };
  let acquired = false;
  self.acquireVsCodeApi = () => {
    if (acquired) throw new Error('An instance of the VS Code API has already been acquired');
    acquired = true;
    return Object.freeze({
      postMessage(m) { queue.push({ m: enc(m) }); flush(); },
      getState() { return state; },
      setState(s) { state = s; queue.push({ state: enc(s) }); flush(); return s; },
    });
  };
  const es = new EventSource('/twin/events?panel=' + PANEL + '&v=' + VERSION);
  self.__twinEvents = es;
  es.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m && m.__twinReload) { es.close(); location.reload(); return; }
    self.dispatchEvent(new MessageEvent('message', { data: dec(m) }));
  };
})();`;
}

/** One webview panel: the object src/ sees (as VS Code's WebviewPanel) and its page's wire. */
class TwinPanel {
  constructor(server, id) {
    this.server = server;
    this.id = id;
    this.version = 0;
    this.html = '';
    this.state = null;
    this.sse = null;
    this.pending = [];
    this.received = [];
    this.posted = [];
    this.hostErrors = [];
    this.onMessage = null;
    this.disposeFns = [];
    this.viewStateFns = [];
    this.disposed = false;
    const self = this;
    this.vscodePanel = {
      visible: true, active: true, viewColumn: 1, title: '', iconPath: undefined,
      webview: {
        options: null,
        cspSource: server.origin,
        get html() { return self.html; },
        set html(v) { self.setHtml(String(v)); },
        asWebviewUri: (u) => ({ scheme: 'http', authority: server.host, path: u.path, toString: () => server.uriFor(u.fsPath) }),
        postMessage: (m) => { self.post(m); return Promise.resolve(!self.disposed); },
        onDidReceiveMessage: (fn) => { self.onMessage = fn; return { dispose: () => { if (self.onMessage === fn) self.onMessage = null; } }; },
      },
      onDidDispose: (fn) => { self.disposeFns.push(fn); return { dispose: () => { self.disposeFns = self.disposeFns.filter((f) => f !== fn); } }; },
      onDidChangeViewState: (fn) => { self.viewStateFns.push(fn); return { dispose() {} }; },
      reveal() {},
      dispose: () => self.dispose(),
    };
  }

  hostError(text) {
    this.hostErrors.push(text);
    this.server.hostErrors.push(`${this.id}: ${text}`);
  }

  get url() { return `${this.server.origin}/panel/${this.id}`; }

  setHtml(html) {
    this.html = html;
    this.version++;
    this.pending = [];
    // A new document replaces the page: the open one reloads into it, as VS Code swaps the webview's content.
    if (this.sse) { this.write(this.sse, { __twinReload: true }); this.sse.end(); this.sse = null; }
  }

  post(m) {
    if (this.disposed) return;
    this.posted.push(m);
    const data = encodeBinary(m);
    if (this.sse) this.write(this.sse, data); else this.pending.push(data);
  }

  write(res, data) { res.write(`data: ${JSON.stringify(data)}\n\n`); }

  attach(res, version) {
    if (version !== this.version || this.disposed) { res.writeHead(409).end(); return; }
    if (this.sse) this.sse.end();
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': open\n\n');
    this.sse = res;
    res.on('close', () => { if (this.sse === res) this.sse = null; });
    const q = this.pending;
    this.pending = [];
    for (const d of q) this.write(res, d);
  }

  receive(batch, version) {
    if (version !== this.version || this.disposed) return;
    for (const item of batch) {
      if (Object.prototype.hasOwnProperty.call(item, 'state')) { this.state = decodeBinary(item.state); continue; }
      const m = decodeBinary(item.m);
      this.received.push(m);
      if (!this.onMessage) continue;
      try {
        const r = this.onMessage(m);
        if (r && typeof r.then === 'function') r.then(undefined, (e) => this.hostError(`${m && m.type}: ${e && e.stack || e}`));
      } catch (e) { this.hostError(`${m && m.type}: ${e && e.stack || e}`); }
    }
  }

  page() {
    const html = this.html;
    if (!html) return null;
    const nonce = (/'nonce-([^']+)'/.exec(html) || [])[1] || '';
    const tag = `<script nonce="${nonce}">${bridgeScript(this.id, this.version, this.state)}</script>\n`;
    // After the CSP meta: the bridge is held to the page's own policy.
    const at = html.indexOf('<meta name="viewport"');
    return at < 0 ? html.replace('</head>', `${tag}</head>`) : html.slice(0, at) + tag + html.slice(at);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.sse) { this.sse.end(); this.sse = null; }
    const fns = this.disposeFns;
    this.disposeFns = [];
    for (const fn of fns) { try { fn(); } catch (e) { this.hostError(`dispose: ${e && e.stack || e}`); } }
    this.server.panels.delete(this.id);
  }
}

/**
 * Settings the extension writes stay written, as in VS Code: a later get or inspect reads them and change listeners
 * hear of them, so a flow that saves and restores settings (theater fullscreen) runs end to end.
 * @param {any} vscode
 * @param {Record<string, unknown>} settings
 */
function persistConfiguration(vscode, settings) {
  const listeners = new Set();
  const base = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = (sec) => {
    const cfg = base(sec);
    const full = (k) => (sec ? `${sec}.${k}` : k);
    return {
      ...cfg,
      update: async (k, v, target) => {
        await cfg.update(k, v, target);
        const key = full(k);
        if (v === undefined || v === null) delete settings[key];
        else settings[key] = v;
        const event = { affectsConfiguration: (s) => key === s || key.startsWith(`${s}.`) || s.startsWith(`${key}.`) };
        for (const l of [...listeners]) l(event);
      },
    };
  };
  vscode.workspace.onDidChangeConfiguration = (l) => {
    listeners.add(l);
    return { dispose() { listeners.delete(l); } };
  };
}

class TwinServer {
  /**
   * @param {{ settings?: Record<string, unknown>, ui?: 'svelte' | 'legacy' }} [o]  one UI per server (process-wide VPE_UI)
   */
  static async start(o = {}) {
    const s = new TwinServer(o);
    await s.listen();
    return s;
  }

  constructor({ settings = {}, ui = 'svelte' } = {}) {
    if (ui !== 'svelte' && ui !== 'legacy') throw new Error(`twin: unknown ui ${ui}`);
    this.ui = ui;
    // No "Open Together" bursts: specs open their own panels concurrently and must never be grouped into one Compare.
    this.settings = { 'videoPreviewEnhanced.compare.openTogether': false, ...settings };
    this.opening = Promise.resolve();
    this.panels = new Map();
    this.allowed = new Set();
    this.seq = 0;
    this.logLines = [];
    this.hostErrors = [];
    this.http = http.createServer((req, res) => this.route(req, res).catch((e) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(e && e.stack || e));
    }));
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.http.once('error', reject);
      // Chromium refuses its restricted ports (up to 10080: IRC 6667, SIP 5060...) with ERR_UNSAFE_PORT.
      const bind = (tries) => this.http.listen(0, '127.0.0.1', () => {
        const { port } = this.http.address();
        if (port <= 10080 && tries > 0) { this.http.close(() => bind(tries - 1)); return; }
        this.host = `127.0.0.1:${port}`;
        this.origin = `http://${this.host}`;
        holdUi(this.ui);
        this.holdsUi = true;
        const lines = this.logLines;
        this.ext = load({
          settings: this.settings,
          setup: (vscode) => {
            vscode.window.createOutputChannel = () => ({ appendLine(l) { lines.push(String(l)); }, append(l) { lines.push(String(l)); }, show() {}, dispose() {} });
            persistConfiguration(vscode, this.settings);
          },
        });
        resolve();
      });
      bind(20);
    });
  }

  /** The URL a webview would see for a local file (VS Code's asWebviewUri). */
  uriFor(fsPath) {
    const abs = path.resolve(fsPath);
    const rel = path.relative(ROOT, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return `${this.origin}/ext/${rel.split(path.sep).map(encodeURIComponent).join('/')}`;
    return `${this.origin}/local/${encodeURIComponent(abs)}`;
  }

  /**
   * Opens a file in the real custom editor, as VS Code does on a double-click.
   * @param {string} file
   */
  open(file) {
    // One at a time: the extension's open path awaits (probe, burst window) and shares per-window state.
    const run = this.opening.then(() => this.openNow(file));
    this.opening = run.catch(() => {});
    return run;
  }

  async openNow(file) {
    const abs = path.resolve(file);
    this.allowed.add(abs);
    const panel = new TwinPanel(this, `p${++this.seq}`);
    this.panels.set(panel.id, panel);
    const { vscode } = this.ext;
    const provider = vscode._providers[VIEW_TYPE];
    if (!provider) throw new Error(`twin: ${VIEW_TYPE} is not registered`);
    const uri = vscode.Uri.file(abs);
    const doc = provider.openCustomDocument ? await provider.openCustomDocument(uri, {}, { isCancellationRequested: false }) : { uri };
    await provider.resolveCustomEditor(doc, panel.vscodePanel, { isCancellationRequested: false });
    if (!panel.html) throw new Error(`twin: the extension rendered no page for ${path.basename(abs)}`);
    const svelte = /<body[^>]*class="[^"]*\bvpe-svelte\b/.test(panel.html);
    if (svelte !== (this.ui === 'svelte')) throw new Error(`twin: asked for the ${this.ui} UI, the extension rendered ${svelte ? 'svelte' : 'legacy'}`);
    return panel;
  }

  async route(req, res) {
    const u = new URL(req.url, this.origin);
    const p = decodeURIComponent(u.pathname);
    if (p.startsWith('/panel/')) {
      const panel = this.panels.get(p.slice(7));
      const html = panel && panel.page();
      if (!html) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (p === '/twin/events') {
      const panel = this.panels.get(u.searchParams.get('panel') || '');
      if (!panel) { res.writeHead(404).end(); return; }
      panel.attach(res, Number(u.searchParams.get('v')));
      return;
    }
    if (p === '/twin/msg' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const panel = this.panels.get(u.searchParams.get('panel') || '');
      res.writeHead(204).end();
      if (panel) panel.receive(JSON.parse(Buffer.concat(chunks).toString('utf8')), Number(u.searchParams.get('v')));
      return;
    }
    if (p.startsWith('/ext/')) {
      const abs = path.resolve(ROOT, p.slice(5));
      if (!this.inLocalRoots(abs)) { res.writeHead(403).end(); return; }
      return this.file(req, res, abs, ROOT);
    }
    if (p.startsWith('/local/')) {
      const abs = path.resolve(p.slice(7));
      if (!this.allowed.has(abs)) { res.writeHead(403).end(); return; }
      return this.file(req, res, abs, null);
    }
    res.writeHead(404).end();
  }

  inLocalRoots(abs) {
    for (const panel of this.panels.values()) {
      const roots = (panel.vscodePanel.webview.options && panel.vscodePanel.webview.options.localResourceRoots) || [];
      for (const r of roots) {
        const rel = path.relative(r.fsPath, abs);
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) return true;
      }
    }
    return false;
  }

  async file(req, res, abs, under) {
    if (under) {
      const rel = path.relative(under, abs);
      if (rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403).end(); return; }
    }
    let st;
    try { st = await fs.promises.stat(abs); } catch { st = null; }
    if (!st || !st.isFile()) { res.writeHead(404).end(); return; }
    const type = TYPES[path.extname(abs).toLowerCase()] || 'application/octet-stream';
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let start = 0, end = st.size - 1, status = 200;
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }).end(); return; }
      status = 206;
    }
    const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'cache-control': 'no-store' };
    if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(abs, { start, end }).on('error', () => res.destroy()).pipe(res);
  }

  /** Disposes every panel (their decoders and ffmpeg children), deactivates the extension and stops the server. */
  async close() {
    for (const panel of [...this.panels.values()]) panel.dispose();
    if (this.ext) {
      try { await this.ext.ext.deactivate(); } catch {}
      this.ext.dispose();
      this.ext = null;
    }
    await new Promise((resolve) => {
      this.http.close(() => resolve());
      this.http.closeAllConnections();
    });
    if (this.holdsUi) { this.holdsUi = false; releaseUi(); }
  }
}

module.exports = { TwinServer, ROOT };
