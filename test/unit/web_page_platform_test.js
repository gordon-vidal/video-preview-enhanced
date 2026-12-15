'use strict';
// node test/run.js unit --grep web_page_platform: the browser tab's page platform (media/session/WebPagePlatform.ts):
// its capabilities, saves as downloads, copies to the clipboard, prefs and the page in localStorage, the frame link of
// the URL fragment, hide events, and nothing left listening or pending after dispose (also mid-download).
const { finish } = require('../lib/finish');
const assert = require('assert');
const { WebPagePlatform, WEB_BROWSER, VSCODE_DESKTOP, savedOf } = require('../../media/dist/session-core');

/** setTimeout and clearTimeout over a hand-advanced clock. */
function fakeTimers() {
  let now = 0;
  let next = 1;
  const due = new Map();
  return {
    setTimeout(fn, ms) { const id = next++; due.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { due.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, t] of [...due]) if (t.at <= now) { due.delete(id); t.fn(); }
    },
    get pending() { return due.size; },
  };
}

/** addEventListener with { once, signal }, as browsers do, and a count of what is still bound. */
function fakeTarget(extra = {}) {
  const listeners = new Map();
  const target = {
    ...extra,
    addEventListener(type, fn, opts) {
      const signal = opts && opts.signal;
      if (signal && signal.aborted) return;
      const set = listeners.get(type) || new Set();
      const entry = { fn, once: !!(opts && opts.once) };
      set.add(entry);
      listeners.set(type, set);
      if (signal) signal.addEventListener('abort', () => set.delete(entry), { once: true });
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (set) for (const e of [...set]) if (e.fn === fn) set.delete(e);
    },
    fire(type, event = {}) {
      for (const e of [...(listeners.get(type) || [])]) { if (e.once) listeners.get(type).delete(e); e.fn(event); }
    },
    get bound() { let n = 0; for (const s of listeners.values()) n += s.size; return n; },
  };
  return target;
}

function memoryStorage(seed = {}) {
  const data = new Map(Object.entries(seed));
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => { data.set(k, String(v)); }, data };
}

/** A browser window and document: clipboard (text and images), object URLs, the download link, localStorage. */
function browser(o = {}) {
  const copied = [];
  const images = [];
  const urls = { made: [], revoked: [] };
  const clicks = [];
  const storage = o.storage || memoryStorage();
  class Item { constructor(items) { this.items = items; } }
  const win = fakeTarget({
    location: { href: 'https://player.example/watch?v=1#t=2', hash: o.hash !== undefined ? o.hash : '' },
    navigator: { clipboard: {
      writeText: async (t) => { copied.push(t); },
      write: async (items) => { images.push(items); },
    } },
    ClipboardItem: Item,
    URL: {
      createObjectURL: (b) => { const u = `blob:${urls.made.length}`; urls.made.push({ u, b }); return u; },
      revokeObjectURL: (u) => { urls.revoked.push(u); },
    },
    localStorage: storage,
  });
  const doc = fakeTarget({
    visibilityState: 'visible',
    createElement(tag) {
      assert.strictEqual(tag, 'a');
      const a = { href: '', download: '', click() { clicks.push({ href: a.href, download: a.download }); } };
      return a;
    },
  });
  return { win, doc, storage, copied, images, urls, clicks };
}

const settle = () => new Promise((r) => setImmediate(r));

(async () => {
  { // Capabilities: no folder rail, no native ffmpeg, no Live transcode, one video, no settings page; overrides apply.
    assert.deepStrictEqual({ ...WEB_BROWSER }, {
      folderRail: false, nativeFfmpeg: false, liveTranscode: false, fullscreen: true, clipboard: true, maxVideos: 1,
      hostCommands: false, detailRuler: true,
    });
    assert.deepStrictEqual(Object.keys(WEB_BROWSER).sort(), Object.keys(VSCODE_DESKTOP).sort(), 'the same fields as the desktop');
    const b = browser();
    const p = new WebPagePlatform({ timers: fakeTimers(), win: b.win, doc: b.doc, capabilities: { maxVideos: 2 } });
    assert.strictEqual(p.capabilities.maxVideos, 2);
    assert.ok(Object.isFrozen(p.capabilities));
    assert.strictEqual(p.folder, null);
    assert.ok(p.clipboard, 'an image clipboard where the browser offers one');
    p.dispose();
    const plain = new WebPagePlatform({ timers: fakeTimers(), storage: null });
    assert.strictEqual(plain.clipboard, null, 'no window: copies are saved');
    plain.dispose();
  }

  { // Saving a frame downloads a PNG named after the 1-based frame; the object URL is revoked a little later.
    const b = browser();
    const timers = fakeTimers();
    const p = new WebPagePlatform({ timers, win: b.win, doc: b.doc });
    p.files.saveFrame(41, new Uint8Array([137, 80, 78, 71]));
    assert.deepStrictEqual(b.clicks, [{ href: 'blob:0', download: 'frame-42.png' }]);
    assert.strictEqual(b.urls.made[0].b.type, 'image/png');
    assert.deepStrictEqual(b.urls.revoked, []);
    timers.advance(1000);
    assert.deepStrictEqual(b.urls.revoked, ['blob:0']);
    assert.strictEqual(timers.pending, 0);
    // Host-only actions do nothing in a browser tab.
    p.files.saveShownFrame('A');
    p.files.copyShownFrame();
    p.files.requestRange('exportRange', null);
    p.files.answerFrame({ id: 1, frame: 0, error: 'x' });
    assert.strictEqual(b.clicks.length, 1);
    p.dispose();
  }

  { // Copies: text and frame links to the clipboard; the link replaces the URL's fragment; a PNG as an image.
    const b = browser();
    const p = new WebPagePlatform({ timers: fakeTimers(), win: b.win, doc: b.doc });
    p.files.copyText('00:01:02.500');
    p.files.copyLink({ frame: 12, t: 0.4 });
    p.files.copyLink(null);
    await p.clipboard.writePng(new Uint8Array([1]));
    await settle();
    assert.deepStrictEqual(b.copied, ['00:01:02.500', 'https://player.example/watch?v=1#frame=12', 'https://player.example/watch?v=1']);
    assert.strictEqual(b.images.length, 1);
    assert.ok(b.images[0][0].items['image/png'], 'a PNG item');
    // A refused clipboard is no error.
    b.win.navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
    p.files.copyText('x');
    await settle();
    p.dispose();
  }

  { // Prefs and the page persist in localStorage: published prefs merge into the saved page, a change only once.
    const b = browser();
    const timers = fakeTimers();
    const p = new WebPagePlatform({ timers, win: b.win, doc: b.doc });
    p.seedPrefs({ volume: 0.5, rate: 1 });
    assert.strictEqual(p.publishPrefs({ volume: 0.5 }), false, 'nothing changed');
    assert.strictEqual(p.publishPrefs({ volume: 0.25, timeMode: 2, bogus: 1 }), true);
    assert.strictEqual(p.publishPrefs({ volume: 0.25 }), false, 'no echo');
    assert.deepStrictEqual(JSON.parse(b.storage.data.get('vpe.page')), { volume: 0.25, timeMode: 2 });
    p.state.saveSoon({ clipId: 'A', time: 3, ui: { panel: 'x' } });
    timers.advance(300);
    assert.deepStrictEqual(JSON.parse(b.storage.data.get('vpe.page')), { clipId: 'A', time: 3, ui: { panel: 'x' } }, 'the debounced snapshot');
    p.dispose();
    const again = new WebPagePlatform({ timers: fakeTimers(), win: b.win, doc: b.doc });
    assert.strictEqual(again.state.load().time, 3, 'the next visit loads it');
    again.dispose();
    assert.deepStrictEqual(savedOf({ volume: 1, rate: undefined }), { volume: 1 }, 'savedOf drops unset prefs');
  }

  { // Storage that is missing, broken or throwing keeps nothing and breaks nothing.
    const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } };
    const p = new WebPagePlatform({ timers: fakeTimers(), storage: throwing });
    assert.deepStrictEqual(p.state.load(), {});
    assert.strictEqual(p.publishPrefs({ volume: 0.3 }), true);
    p.state.saveNow({ time: 1 });
    p.dispose();
    const junk = new WebPagePlatform({ timers: fakeTimers(), storage: memoryStorage({ 'vpe.page': '{not json' }) });
    assert.deepStrictEqual(junk.state.load(), {});
    junk.dispose();
    const win = Object.defineProperty(fakeTarget(), 'localStorage', { get() { throw new Error('SecurityError'); } });
    const blocked = new WebPagePlatform({ timers: fakeTimers(), win });
    assert.deepStrictEqual(blocked.state.load(), {});
    blocked.dispose();
  }

  { // Launch: the URL fragment's frame link, unless the page's goto names one; no folder carry.
    const b = browser({ hash: '#frame=25' });
    const p = new WebPagePlatform({ timers: fakeTimers(), win: b.win, doc: b.doc });
    assert.deepStrictEqual(p.launch, { link: { kind: 'frame', frame: 24 }, folder: null });
    p.dispose();
    const q = new WebPagePlatform({ timers: fakeTimers(), win: b.win, doc: b.doc, goto: { t: 4 } });
    assert.deepStrictEqual(q.launch.link, { kind: 'time', seconds: 4 });
    q.dispose();
  }

  { // ready() is the web host's cue; of the host's messages only a goto is the platform's; tile sizes go nowhere.
    let readies = 0;
    const p = new WebPagePlatform({ timers: fakeTimers(), storage: null, onReady: () => readies++ });
    p.ready();
    assert.strictEqual(readies, 1);
    assert.strictEqual(p.receive({ type: 'sharedPrefs', prefs: {} }), false);
    for (const m of [{ type: 'prefs', prefs: { rate: 2 } }, { type: 'setVisible', visible: false }, { type: 'playbackPrefs', prefs: {} }]) {
      assert.strictEqual(p.receive(m), false, `${m.type} is the VS Code platform's, not the browser tab's`);
    }
    const events = [];
    p.subscribe((e) => events.push(e));
    assert.strictEqual(p.receive({ type: 'goto', clipId: 'a', t: 1 / 3 }), true, 'a goto is the platform\'s');
    assert.strictEqual(p.receive({ type: 'goto', clipId: 'a', frame: 4 }), true);
    assert.strictEqual(p.receive({ type: 'goto', t: -1 }), false, 'a goto that names no place is no one\'s');
    assert.deepStrictEqual(events, [
      { type: 'goto', link: { kind: 'time', seconds: 1 / 3 } },
      { type: 'goto', link: { kind: 'frame', frame: 3 } },
    ], 'the web host puts a clip back at its place through the same link the URL fragment uses');
    p.reportTileSize(() => ({ w: 1, h: 1 }), true);
    p.dispose();
    p.ready();
    assert.strictEqual(readies, 1, 'not after dispose');
  }

  { // pagehide (once) and a hidden document reach the listeners; dispose unbinds all and stops events.
    const b = browser();
    const p = new WebPagePlatform({ timers: fakeTimers(), win: b.win, doc: b.doc });
    const got = [];
    const off = p.subscribe((e) => got.push(e.type));
    assert.strictEqual(b.win.bound + b.doc.bound, 2);
    b.doc.visibilityState = 'hidden';
    b.doc.fire('visibilitychange');
    b.doc.visibilityState = 'visible';
    b.doc.fire('visibilitychange');
    b.win.fire('pagehide');
    b.win.fire('pagehide');
    assert.deepStrictEqual(got, ['hidden', 'pageHide']);
    off();
    p.dispose();
    assert.strictEqual(b.win.bound + b.doc.bound, 0, 'nothing left listening');
    assert.strictEqual(p.publishPrefs({ volume: 0.1 }), false);
    const late = p.subscribe(() => got.push('late'));
    late();
  }

  { // Teardown mid-download: dispose revokes the waiting object URL and clears its timer.
    const b = browser();
    const timers = fakeTimers();
    const p = new WebPagePlatform({ timers, win: b.win, doc: b.doc });
    p.files.saveFrame(0, new Uint8Array([1]));
    p.state.saveSoon({ time: 9 });
    assert.strictEqual(timers.pending, 2);
    p.dispose();
    assert.strictEqual(timers.pending, 0, 'no timer left');
    assert.deepStrictEqual(b.urls.revoked, ['blob:0']);
    timers.advance(5000);
    assert.deepStrictEqual(b.urls.revoked, ['blob:0'], 'revoked once');
    p.dispose();
  }

  finish('web page platform checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
