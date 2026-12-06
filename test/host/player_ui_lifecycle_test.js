'use strict';
// Millisecond tests for the player's centre overlay (media/player-ui-lifecycle.js) on the strict fake DOM
// (test/host/fake-dom.js). The VS Code lifecycle (prefs, saved state, frame link parsing, folder rail handoff,
// ready, tileSize, pagehide) is media/session/VsCodePagePlatform.ts: test/host/page_platform_test.js; the start target
// media/session/StartTarget.ts: test/host/start_target_test.js.
const { finish } = require('../lib/finish');
const assert = require('assert');
const L = require('../../media/player-ui-lifecycle');
const { createDom } = require('./fake-dom');

const T0 = Date.now();
let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};

function env(html = '') {
  const dom = createDom(html);
  const posted = [];
  const host = { postMessage: (m) => posted.push(m) };
  return { ...dom, host, posted };
}

// ---- overlay ----

const OVERLAY = '<div id="overlay" hidden><div id="message"></div><div id="hint"></div><button id="action" hidden></button></div><div id="stage"></div>';
function overlayEnv({ withAction = true } = {}) {
  const e = env(OVERLAY);
  if (!withAction) e.$('action').remove();
  const said = [];
  const o = L.createOverlayController({
    doc: e.doc, overlayEl: e.$('overlay'), messageEl: e.$('message'), hintEl: e.$('hint'),
    actionEl: withAction ? e.$('action') : undefined, host: e.host, onAnnounce: (t) => said.push(t),
  });
  return { e, o, said };
}

test('a single status line shows and is announced once', () => {
  const { e, o, said } = overlayEnv();
  o.showStatus('Opening…');
  assert.ok(o.isShown());
  assert.strictEqual(e.$('message').textContent, 'Opening…');
  assert.strictEqual(e.$('hint').textContent, '');
  assert.ok(e.$('action').hidden);
  o.showStatus('Opening…');
  o.showStatus('Switching quality…', 'HLS');
  assert.strictEqual(e.$('hint').textContent, 'HLS');
  assert.deepStrictEqual(said, ['Opening…', 'Switching quality… HLS']);
});

test('per-tile Compare status lines render one row each', () => {
  const { e, o, said } = overlayEnv();
  o.showStatus(['A: Opening…', 'B: Ready', '']);
  const rows = e.$('message').querySelectorAll('.overlay-line');
  assert.deepStrictEqual(rows.map((r) => r.textContent), ['A: Opening…', 'B: Ready']);
  assert.deepStrictEqual(said, ['A: Opening…. B: Ready']);
  o.showStatus('Loading…');
  assert.strictEqual(e.$('message').querySelectorAll('.overlay-line').length, 0, 'a single line replaces the rows');
});

test('an error with the ffmpeg action posts it once and turns into Downloading…', () => {
  const { e, o, said } = overlayEnv();
  let outer = 0;
  e.$('stage').parentNode.addEventListener('click', () => outer++);
  o.showError({ message: 'This URL needs ffmpeg', hint: 'It plays once ffmpeg is set up.', action: 'setupFfmpeg' });
  const btn = e.$('action');
  assert.ok(o.isShown());
  assert.ok(e.$('overlay').classList.contains('error'));
  assert.strictEqual(e.$('message').textContent, 'This URL needs ffmpeg');
  assert.strictEqual(btn.hidden, false);
  assert.strictEqual(btn.textContent, 'Set up ffmpeg');
  assert.deepStrictEqual(said, ['This URL needs ffmpeg It plays once ffmpeg is set up.']);
  btn.click();
  assert.deepStrictEqual(e.posted, [{ type: 'action', id: 'setupFfmpeg' }]);
  assert.strictEqual(btn.textContent, 'Downloading…');
  assert.ok(btn.disabled);
  btn.click();
  assert.strictEqual(e.posted.length, 1, 'a disabled button posts nothing');
  assert.strictEqual(outer, 0, 'the click does not reach the page (no play toggle)');
});

test('an action object with its own label; an unknown action id shows no button', () => {
  const { e, o } = overlayEnv();
  o.showError({ message: 'Boom', action: { id: 'retry', label: 'Retry' } });
  assert.strictEqual(e.$('action').textContent, 'Retry');
  assert.ok(!e.$('action').disabled);
  o.showError({ message: 'Boom', action: 'unknown' });
  assert.ok(e.$('action').hidden);
  o.showError({ message: 'Boom' });
  assert.ok(e.$('action').hidden);
});

test('without an action element the overlay makes its own button', () => {
  const { e, o } = overlayEnv({ withAction: false });
  o.showError({ message: 'x', action: 'setupFfmpeg' });
  const btn = e.$('overlay').querySelector('button.overlay-action');
  assert.ok(btn);
  assert.strictEqual(btn.textContent, 'Set up ffmpeg');
  btn.click();
  assert.deepStrictEqual(e.posted, [{ type: 'action', id: 'setupFfmpeg' }]);
  // A later error re-enables it with its label.
  o.showError({ message: 'y', action: 'setupFfmpeg' });
  assert.ok(!btn.disabled);
  assert.strictEqual(btn.textContent, 'Set up ffmpeg');
});

test('hide clears the overlay; the same text is announced again after it', () => {
  const { e, o, said } = overlayEnv();
  o.showError({ message: 'Bad', hint: 'h', action: 'setupFfmpeg' });
  o.hide();
  assert.ok(!o.isShown());
  assert.ok(e.$('overlay').hidden);
  assert.ok(!e.$('overlay').classList.contains('error'));
  assert.strictEqual(e.$('message').textContent, '');
  assert.strictEqual(e.$('hint').textContent, '');
  assert.ok(e.$('action').hidden);
  o.showStatus('Bad h');
  assert.deepStrictEqual(said, ['Bad h', 'Bad h']);
  o.showStatus('');
  assert.ok(!o.isShown(), 'an empty status hides');
});

test('host error and status messages', () => {
  const { e, o } = overlayEnv();
  assert.strictEqual(o.onHostMessage({ type: 'status', text: 'Connecting…' }), true);
  assert.ok(!o.isShown(), 'a status shows only while the overlay is up');
  o.showStatus('Opening…');
  o.onHostMessage({ type: 'status', text: 'Reading the playlist…' });
  assert.strictEqual(e.$('message').textContent, 'Reading the playlist…');
  o.onHostMessage({ type: 'status', text: 'Late' }, { started: true });
  assert.strictEqual(e.$('message').textContent, 'Reading the playlist…', 'not once the player started');
  o.onHostMessage({ type: 'error', message: 'Nope', hint: 'Try again', action: 'setupFfmpeg' });
  assert.strictEqual(e.$('action').textContent, 'Set up ffmpeg');
  assert.strictEqual(o.onHostMessage({ type: 'other' }), false);
});

test('the browser global and CommonJS export are the same API', () => {
  for (const k of ['createOverlayController']) {
    assert.strictEqual(typeof L[k], 'function', k);
  }
});

finish(`player_ui_lifecycle_test: ${count} tests passed in ${Date.now() - T0} ms`);
