'use strict';
// Millisecond tests for the player's centre overlay (media/ui/LifecycleOverlay.tsx) on the strict fake DOM
// (test/host/fake-dom.js). The VS Code lifecycle (prefs, saved state, frame link parsing, folder rail handoff,
// ready, tileSize, pagehide) is media/session/VsCodePagePlatform.ts: test/host/page_platform_test.js; the start target
// media/session/StartTarget.ts: test/host/start_target_test.js.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { LifecycleOverlay } = require('../../media/dist/webview-ui');
const { createDom } = require('./fake-dom');

const T0 = Date.now();
let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};

function env(html = '') {
  const dom = createDom(html);
  const posted = [];
  return { ...dom, posted };
}

// ---- overlay ----

const OVERLAY = '<div id="overlay" hidden><div id="message"></div><div id="hint"></div><button id="action" hidden></button></div><div id="stage"></div>';
function overlayEnv({ markup = OVERLAY } = {}) {
  const e = env(markup);
  const said = [];
  const life = new AbortController();
  const o = new LifecycleOverlay({
    el: e.$('overlay'), signal: life.signal, onAction: (id) => e.posted.push({ type: 'action', id }), announce: (t) => said.push(t),
  });
  return { e, o, said, life };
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

test('an empty #overlay gets its message, hint and button; a later error re-enables the button', () => {
  const { e, o } = overlayEnv({ markup: '<div id="overlay" hidden></div><div id="stage"></div>' });
  o.showError({ message: 'x', action: 'setupFfmpeg' });
  const btn = e.$('action');
  assert.strictEqual(e.$('message').textContent, 'x');
  assert.strictEqual(btn.textContent, 'Set up ffmpeg');
  btn.click();
  assert.deepStrictEqual(e.posted, [{ type: 'action', id: 'setupFfmpeg' }]);
  o.showError({ message: 'y', action: 'setupFfmpeg' });
  assert.ok(!e.$('action').disabled);
  assert.strictEqual(e.$('action').textContent, 'Set up ffmpeg');
});

test('the end of the mount gives the markup back and a pending action click changes nothing', () => {
  const { e, o, life } = overlayEnv();
  o.showError({ message: 'Bad', action: 'setupFfmpeg' });
  const btn = e.$('action');
  life.abort();
  assert.strictEqual(e.$('message').textContent, '', 'the page markup is back');
  assert.ok(e.$('action').hidden);
  btn.click();
  o.showStatus('After');
  assert.deepStrictEqual(e.posted, [], 'nothing posts after the end');
  assert.strictEqual(e.$('message').textContent, '', 'nothing renders after the end');
  const again = overlayEnv({ markup: e.doc.body.innerHTML });
  again.o.showStatus('Remounted');
  assert.strictEqual(again.e.$('message').textContent, 'Remounted', 'a remount on the same markup renders again');
});

test('a remount on the same DOM starts from the page\'s overlay: shown with its opening text, and it takes the host\'s status', () => {
  const PAGE = '<div id="overlay"><div id="message">Opening…</div><div id="hint"></div><button id="action" hidden></button></div>';
  const { e, o, life } = overlayEnv({ markup: PAGE });
  o.showError({ message: 'Bad', action: 'setupFfmpeg' });
  o.hide();
  life.abort();
  const el = e.$('overlay');
  assert.strictEqual(el.hidden, false, 'shown again, as the page markup was');
  assert.ok(!el.classList.contains('error'), 'no error card');
  assert.strictEqual(e.$('message').textContent, 'Opening…');
  const life2 = new AbortController();
  const o2 = new LifecycleOverlay({ el, signal: life2.signal, onAction: () => {} });
  o2.onStatus('Connecting…');
  assert.ok(o2.isShown());
  assert.strictEqual(e.$('message').textContent, 'Connecting…', 'the host\'s status reaches the remounted overlay');
  o2.showError({ message: 'Worse' });
  life2.abort();
  assert.ok(!el.classList.contains('error') && !el.hidden, 'given back as the page had it, again');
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

test("the host's status while opening, and its error card with a labelled or a known action", () => {
  const { e, o } = overlayEnv();
  o.onStatus('Connecting…');
  assert.ok(!o.isShown(), 'a status shows only while the overlay is up');
  o.showStatus('Opening…');
  o.onStatus('Reading the playlist…');
  assert.strictEqual(e.$('message').textContent, 'Reading the playlist…');
  o.onStatus('Late', { started: true });
  assert.strictEqual(e.$('message').textContent, 'Reading the playlist…', 'not once the player started');
  o.showError({ message: 'Nope', hint: 'Try again', action: { id: 'setupFfmpeg', label: null } });
  assert.strictEqual(e.$('action').textContent, 'Set up ffmpeg', 'a known action without a label gets its own');
  o.showError({ message: 'Nope', action: { id: 'unknown', label: null } });
  assert.ok(e.$('action').hidden, 'an unknown action without a label shows no button');
});

finish(`lifecycle_overlay_test: ${count} tests passed in ${Date.now() - T0} ms`);
