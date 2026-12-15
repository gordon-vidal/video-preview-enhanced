'use strict';
// The page booted as a web app would boot it (VpeUnified.boot with BootEnv.channel, platformFactory and
// engineHostFactory): no webview API, the host wire is the channel's alone (the window's messages, such as dev-server
// HMR or an extension's, never reach the session or a decoder), the decoders read their clip through BlobEngineHost,
// prefs and the page land in localStorage, and dispose unbinds the channel.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');
const Session = require('../../media/dist/session-core');
const { BlobEngineHost } = require('../../media/dist/platform-core');
const Module = require('module');
const path = require('path');
const esbuild = require('esbuild');

/** apps/web/src/local-file-host.ts as the web app runs it. */
function loadLocalFileHost() {
  const dir = path.resolve(__dirname, '..', '..', 'apps', 'web', 'src');
  const out = esbuild.buildSync({
    stdin: { contents: "export { LocalFileHost } from './local-file-host'; export { WebClipFiles } from './main';", resolveDir: dir, loader: 'ts' },
    bundle: true, format: 'cjs', platform: 'node', target: 'es2022', write: false,
  });
  const mod = new Module('local-file-host');
  mod._compile(out.outputFiles[0].text, path.join(dir, 'local-file-host.bundle.js'));
  return mod.exports;
}

const { test, done } = createRunner('web_boot_sim');
/** These files carry no track header: their rotation is 0 at once, so each opens in the same turn as before. */
const unturned = (_file, done) => done(0);

const clip = (id, fps = 30, frames = 90) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
const A = clip('A');

/** An EventTarget that counts its bound listeners. */
class CountedTarget extends EventTarget {
  constructor() { super(); this.bound = 0; }
  addEventListener(type, fn, o) { this.bound++; super.addEventListener(type, fn, o); }
  removeEventListener(type, fn, o) { this.bound--; super.removeEventListener(type, fn, o); }
}

function memoryStorage() {
  const data = new Map();
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); }, data };
}

/**
 * The web shell's boot env over the simulator's: the fake decoders come through media/page/DecoderFactory.ts (a stub
 * createEngine) so each gets its engine host from `engineHostFactory`.
 */
function webShell() {
  const w = { sent: [], readies: 0, hosts: [], received: [], reports: [], engines: [], storage: memoryStorage(), events: new CountedTarget(), win: null };
  w.deliver = (m) => w.events.dispatchEvent(new MessageEvent('message', { data: m }));
  class SpyHost extends BlobEngineHost {
    receive(m) { w.received.push(m.type); super.receive(m); }
  }
  w.bootEnv = (fake) => (env) => {
    const { vscode: _vscode, createPlayer: _createPlayer, ...rest } = env;
    w.win = env.win;
    // Classic engine.js's global: the page's DecoderFactory reads it off the window.
    env.win.createEngine = (o) => (w.engines.push(o), {
      LibavPlayer: function LibavPlayer(meta) {
        const c = [A].find((x) => x.name === meta.label) || A;
        return fake(c, null, {
          wake: o.wake, onReady: o.onReady, onMeta: o.onMeta, onEnded: (info) => o.onEnded(null, info),
          onAudioBlocked: (b) => o.setMuteUi(b), getMuted: () => false,
        });
      },
    });
    return {
      ...rest,
      createPlayer: undefined,
      channel: { api: { postMessage: (m) => w.sent.push(m) }, events: w.events },
      platformFactory: (ctx) => new Session.WebPagePlatform({
        timers: ctx.timers, win: ctx.win, doc: ctx.doc, storage: w.storage, goto: ctx.cfg.goto, onReady: () => w.readies++,
      }),
      engineHostFactory: (c, o) => {
        const h = new SpyHost(new Blob([new Uint8Array(16)]), (r) => w.reports.push({ clipId: c.id, ...r }));
        w.hosts.push({ clipId: c.id, host: h, channel: o.channel });
        return h;
      },
    };
  };
  return w;
}

/** Boots the web shell; `fn(page, w)`. */
function withWebPage(name, fn) {
  const w = webShell();
  let fake = null;
  const bootEnv = (env) => w.bootEnv(fake)(env);
  const G = globalThis;
  const hadApi = Object.prototype.hasOwnProperty.call(G, 'acquireVsCodeApi');
  G.acquireVsCodeApi = () => { throw new Error('a web page never asks for the webview API'); };
  try {
    withPage(name, { clips: [A], bootEnv: (env) => { fake = env.createPlayer; return bootEnv(env); } }, (page) => fn(page, w));
  } finally {
    if (!hadApi) delete G.acquireVsCodeApi;
    if (w.win) delete w.win.createEngine;
  }
}

test('boot: no webview API; ready reaches the web host; the session posts on the channel only', () => {
  withWebPage('boot', (page, w) => {
    assert.ok(page.app.platform instanceof Session.WebPagePlatform, 'the injected platform');
    assert.strictEqual(page.app.platform.capabilities.maxVideos, 1);
    assert.strictEqual(w.readies, 1);
    assert.deepStrictEqual(page.posted, [], 'nothing through the simulator\'s webview API');
    const types = w.sent.map((m) => m.type);
    assert.ok(types.includes('tiles'), `tiles posted on the channel: ${types}`);
    assert.ok(!types.includes('ready'), 'the web platform says ready itself, not on the wire');
    assert.ok(w.sent.every((m) => m.page === 7 && m.boot === 1), 'tagged with page and boot');
    assert.strictEqual(w.events.bound, 1, 'the port listens on the channel');
  });
});

test('channel: host messages arrive through the channel; the window\'s messages leak nowhere', () => {
  withWebPage('channel', (page, w) => {
    page.send({ type: 'open' });
    page.advance(500);
    assert.strictEqual(page.app.players.size, 0, 'an open on the window opened nothing');
    w.deliver({ type: 'open' });
    page.runUntil(() => { const p = page.player('A'); return !!(p && p.firstShown); }, 2000, 'open');
    assert.deepStrictEqual(w.hosts.map((h) => h.clipId), ['A'], 'one BlobEngineHost per decoder');
    assert.strictEqual(page.player('A').engineHost, w.hosts[0].host);

    w.received.length = 0;
    page.send({ type: 'block', clipId: 'A', pos: 0, data: new Uint8Array(0) });
    page.send({ type: 'goto', frame: 30 });
    page.advance(200);
    assert.deepStrictEqual(w.received, [], 'a window message never reaches a decoder');
    assert.strictEqual(page.tab().frame, 0, 'nor the session');

    w.deliver({ type: 'block', clipId: 'A', pos: 0, data: new Uint8Array(0) });
    assert.deepStrictEqual(w.received, ['block'], 'decoder replies route to the engine host, which ignores them');

    w.hosts[0].channel.postMessage({ type: 'readBlock', pos: 0, len: 4 });
    assert.deepStrictEqual(w.sent[w.sent.length - 1], { type: 'readBlock', pos: 0, len: 4, page: 7, boot: 1, key: 'A', clipId: 'A' },
      'the decoder channel tags its clip');
  });
});

test('cannot play: a message the engine shows instead of the clip also reaches its engine host', () => {
  withWebPage('cannotPlay', (page, w) => {
    w.deliver({ type: 'open' });
    page.runUntil(() => { const p = page.player('A'); return !!(p && p.firstShown); }, 2000, 'open');
    const [engine] = w.engines;
    engine.showMessage('');
    assert.deepStrictEqual(w.reports, [], 'taking a message away reports nothing');
    engine.showMessage('This file could not be opened.', 'It may be damaged.');
    assert.deepStrictEqual(w.reports, [{ clipId: 'A', type: 'cannotPlay', message: 'This file could not be opened.' }],
      'the web host hears it from the clip\'s own engine host, without the hint');
  });
});

test('goto: the web host\'s time link on the channel puts the clip at that frame, paused', () => {
  withWebPage('goto', (page, w) => {
    w.deliver({ type: 'open' });
    page.runUntil(() => { const p = page.player('A'); return !!(p && p.firstShown); }, 2000, 'open');
    w.deliver({ type: 'goto', clipId: 'A', t: 10 / 30 });
    page.advance(200);
    assert.strictEqual(page.tab().frame, 10);
    assert.strictEqual(page.tab().playing, false);
  });
});

test('file replacement with Compare capture on: the new file takes the one tile at frame 0, paused, capture off', () => {
  withWebPage('replaceCapture', (page, w) => {
    const { LocalFileHost, WebClipFiles } = loadLocalFileHost();
    const host = new LocalFileHost(new WebClipFiles(), undefined, unturned);
    host.connect((m) => w.deliver(m));
    host.pageReady();
    host.open(new File([new Uint8Array(4)], 'a.mp4'));
    const idA = page.tab().tiles[0];
    page.runUntil(() => { const p = page.player(idA); return !!(p && p.firstShown); }, 2000, 'open A');
    host.onEngineReport(idA, { type: 'playing' });
    w.deliver({ type: 'goto', clipId: idA, t: 10 / 30 });
    page.advance(200);
    assert.strictEqual(page.tab().frame, 10);
    page.app.ui.bridge.run([{ type: 'toggleCapture' }]);
    assert.strictEqual(page.tab().capture, true, 'Shift+D: Compare capture on');
    host.open(new File([new Uint8Array(4)], 'b.mp4'));
    const t = page.tab();
    assert.strictEqual(t.tiles.length, 1, `one tile, not Compare: ${t.tiles}`);
    assert.notStrictEqual(t.tiles[0], idA, 'the new file replaced A');
    assert.strictEqual(t.capture, false, 'capture is off');
    assert.strictEqual(t.frame, 0);
    assert.strictEqual(t.playing, false);
    page.runUntil(() => { const p = page.player(t.tiles[0]); return !!(p && p.firstShown); }, 2000, 'open B');
    assert.deepStrictEqual([...page.app.players.keys()], [t.tiles[0]], 'one live decoder');
  });
});

test('a replacement that cannot play: A comes back at its frame and the failed clip\'s message goes with its decoder', () => {
  withWebPage('replaceBroken', (page, w) => {
    const { LocalFileHost, WebClipFiles } = loadLocalFileHost();
    const host = new LocalFileHost(new WebClipFiles(), undefined, unturned);
    host.connect((m) => w.deliver(m));
    host.pageReady();
    host.open(new File([new Uint8Array(4)], 'a.mp4'));
    const idA = page.tab().tiles[0];
    page.runUntil(() => { const p = page.player(idA); return !!(p && p.firstShown); }, 2000, 'open A');
    host.onEngineReport(idA, { type: 'playing' });
    w.deliver({ type: 'goto', clipId: idA, t: 10 / 30 });
    page.advance(200);
    host.onPageMessage({ type: 'pos', clipId: idA, t: 10 / 30, d: 3 });
    host.open(new File([new Uint8Array(4)], 'broken.mp4'));
    const idB = page.tab().tiles[0];
    w.engines[w.engines.length - 1].showMessage('This file could not be opened.', 'It may be damaged.');
    assert.ok(page.app.ui.errorOverlay.error.value, 'the broken clip shows its message');
    host.onEngineReport(idB, { type: 'cannotPlay', message: 'This file could not be opened.' });
    assert.deepStrictEqual(page.tab().tiles, [idA], 'A is back in the one tile');
    page.runUntil(() => { const p = page.player(idA); return !!(p && p.firstShown); }, 2000, 'A again');
    host.onEngineReport(idA, { type: 'playing' });
    page.advance(200);
    assert.strictEqual(page.tab().frame, 10, 'at its frame');
    assert.strictEqual(page.app.ui.errorOverlay.error.value, null, 'no message over A');
  });
});

test('dispose: the channel is unbound and the page is saved to localStorage', () => {
  withWebPage('dispose', (page, w) => {
    w.deliver({ type: 'open' });
    page.runUntil(() => { const p = page.player('A'); return !!(p && p.firstShown); }, 2000, 'open');
    page.act('volume', 0.4);
    page.app.dispose();
    assert.strictEqual(w.events.bound, 0, 'no listener left on the channel');
    const saved = JSON.parse(w.storage.data.get('vpe.page'));
    assert.strictEqual(saved.volume, 0.4, `the published volume: ${JSON.stringify(saved)}`);
    assert.ok('clipId' in saved, 'the page snapshot');
    const before = w.sent.length;
    w.deliver({ type: 'goto', frame: 10 });
    assert.strictEqual(w.sent.length, before);
  });
});

done();
