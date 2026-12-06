'use strict';
const { finish } = require('../lib/finish');
const { transport } = require('../../media/dist/playback-core');
// node test/run.js unit --grep wiring_contract: static wiring-completeness checks for the unified viewer.
// Ensures interactive elements rendered by src/unified-html.js + media/ui/PlayerBar.tsx and host message handlers in
// src/unified-session.js stay wired in media/, and catches leftover mockup stubs and demo data in media/player-ui.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { unifiedHtml } = require('../../src/unified-html');
const { createPageSession } = require('./fakes/page-session');

const ROOT = path.join(__dirname, '..', '..');
const MEDIA = path.join(ROOT, 'media');

const sourcesIn = (dir, re) => fs.readdirSync(dir).filter((f) => re.test(f))
  .map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
const mediaJs = `${sourcesIn(MEDIA, /\.js$/)}\n${sourcesIn(path.join(MEDIA, 'ui'), /\.tsx?$/)}`;
const senderSrc = mediaJs + '\n' + fs.readdirSync(path.join(MEDIA, 'session'))
  .filter((f) => f.endsWith('.ts'))
  .map((f) => fs.readFileSync(path.join(MEDIA, 'session', f), 'utf8'))
  .join('\n');

{ // Every interactive control ID (<button id="...">, <input id="...">, <select id="...">) emitted by unifiedHtml()
  // must be referenced somewhere in media/*.js or the views in media/ui/ (no orphaned UI controls).
  const html = unifiedHtml({
    cspSource: 'vscode-webview://x',
    uri: (p) => `https://x/${p}`,
    base: 'https://x/libav',
    loader: 'libav.js',
    nonce: 'n',
    cfg: {},
    canCompare: true,
    compareOpen: false,
    folder: true,
    entryScript: 'player-unified.js',
  });
  const ids = [...html.matchAll(/<(?:button|input|select)\b[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 20, `expected >= 20 interactive controls, found ${ids.length}`);
  const missing = ids.filter((id) => !new RegExp(`['"#]${id}\\b`).test(mediaJs));
  assert.deepStrictEqual(missing, [], `unwired interactive HTML IDs in unifiedHtml(): ${missing.join(', ')}`);
}

{ // Every page-to-host message `case '...'` handled by src/unified-session.js must have a sender in media/*.js or media/session/*.ts.
  const sessionSrc = fs.readFileSync(path.join(ROOT, 'src', 'unified-session.js'), 'utf8');
  const cases = [...new Set([...sessionSrc.matchAll(/case\s+'([a-zA-Z0-9_-]+)'\s*:/g)].map((m) => m[1]))];
  assert.ok(cases.length >= 20, `expected >= 20 session message cases, found ${cases.length}`);
  // 'readBlock' is sent dynamically by the libav worker bridge; every other case is posted literally from media/*.js or media/session/*.ts.
  const DYNAMIC_SENDERS = new Set(['readBlock']);
  const missing = cases.filter((c) => !DYNAMIC_SENDERS.has(c) && !new RegExp(`['"]${c}['"]`).test(senderSrc));
  assert.deepStrictEqual(missing, [], `session message cases with no sender in media/*.js or media/session/*.ts: ${missing.join(', ')}`);
}

{ // No mockup-era stubs or demo data left in media/player-ui.js: canExternal is not hardcoded false, and the mock-up's
  // demo tracks live in tools/mockup/, not in the production controller.
  const uiSrc = fs.readFileSync(path.join(MEDIA, 'player-ui.js'), 'utf8');
  assert.ok(!/\bcanExternal\s*:\s*false\b/.test(uiSrc), 'canExternal must not be hardcoded false');
  for (const demo of ['Director Commentary', 'English (AAC 2.0)', 'English (SRT)', 'Audio track switched']) {
    assert.ok(!uiSrc.includes(demo), `mock-up demo string in media/player-ui.js: ${demo}`);
  }
}

{ // Behaviour, not source text: the ⚙ panel's Live transcode actions post to the host (a mock-up stub would only
  // change local prefs). The real controller is mounted on the production markup with panels that record the
  // actions it is handed, and each action is run.
  const S = require('../../media/player-state');
  const PUI = require('../../media/player-ui');
  const { createFakeEngine } = require('../../tools/mockup/fake-engine');
  const { createFakeHost } = require('../../tools/mockup/fake-host');
  const { createFakePlatform } = require('../../tools/mockup/fake-platform');
  const { stageMarkupHtml } = require('../../tools/mockup/render');
  const { createDom, Element: FakeElement, Node: FakeNode } = require('./fake-dom');
  const dom = createDom(stageMarkupHtml());
  const GLOBALS = {
    document: dom.doc, window: dom.win, innerWidth: dom.win.innerWidth, innerHeight: dom.win.innerHeight,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, Element: FakeElement, HTMLElement: FakeElement, Node: FakeNode,
  };
  const saved = Object.fromEntries(Object.keys(GLOBALS).map((k) => [k, Object.getOwnPropertyDescriptor(global, k)]));
  Object.assign(global, GLOBALS);
  try {
    const { PlayerPanels } = require('../../media/dist/webview-ui');
    /** @type {any} */ let act = null;
    const recording = { create: (/** @type {any} */ o) => { act = o.act; return PlayerPanels.create(o); } };
    const engine = createFakeEngine();
    const host = createFakeHost({ clips: engine.clips });
    const ui = PUI.create({ transport,
      doc: dom.doc, win: dom.win, stateApi: S, engine: { ...engine, draw() {} }, host, tickMs: 0,
      session: createPageSession({ host, engine, win: dom.win }),
      platform: createFakePlatform(),
      widgets: {
        VpeUi: require('../../media/ui-primitives'),
        VpePanels: recording,
        VpeAbLoop: require('../../media/abloop'), VpeAutoplay: require('../../media/autoplay'), VpeTime: require('../../media/timefmt'),
        VpeRangeDrag: require('../../media/range-drag'),
        VpeWebviewUi: require('../../media/dist/webview-ui'),
        VpeSession: require('../../media/dist/session-core'),
      },
    });
    assert.ok(act, 'player-ui.js hands the panels their actions');
    const calls = { setTranscode: 'off', setTranscodeMaxBitrate: 8, setTranscodeResolution: 720, saveTranscodeResolution: 1080 };
    for (const [fn, arg] of Object.entries(calls)) {
      assert.strictEqual(typeof act[fn], 'function', `${fn} is a ⚙ panel action`);
      const before = host.log.length;
      act[fn](arg);
      const posted = host.log.slice(before).filter((m) => /^transcode/.test(m.type));
      assert.ok(posted.length > 0, `${fn} posts to the host (got ${JSON.stringify(host.log.slice(before))})`);
    }
    if (typeof ui.dispose === 'function') ui.dispose();
  } finally {
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(global, k, d); else delete global[k]; }
  }
}

finish('wiring_contract: ok');
