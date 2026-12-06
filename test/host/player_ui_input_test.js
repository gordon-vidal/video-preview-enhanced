'use strict';
const noVideo = require('../lib/no_video_guard').guardNoVideo();
const { finish } = require('../lib/finish');
const { transport } = require('../../media/dist/playback-core');
// Millisecond tests for media/player-ui-input.js on the strict fake DOM (test/host/fake-dom.js): auto-pause of hidden
// tabs, the live region and the go-to box (the gestures are media/ui/DesktopInputAdapter.ts: desktop_input_test.js).
// Timers are the fake window's list (`timers[id - 1].fn()` runs one). Nothing decodes video.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const I = require('../../media/player-ui-input');
const { createDom } = require('./fake-dom');

const fireTimer = (win, id) => { const t = win.timers[id - 1]; assert.ok(t, `timer ${id} is pending`); win.timers[id - 1] = null; t.fn(); };
const pending = (win) => win.timers.filter(Boolean).length;

// ---- boundary -------------------------------------------------------------------------------------------
{
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'player-ui-input.js'), 'utf8');
  assert.ok(!/acquireVsCodeApi|require\(|\bimport\s|from '\.\.\/src|VpeEngine|libav/.test(src), 'no VS Code, Node or decoder reach');
  assert.ok(!/\bdocument\.|\bsetTimeout\(|\bclearTimeout\(/.test(src.replace(/win\.(set|clear)Timeout/g, '')), 'DOM and timers only through doc / win');
}

// ---- the go-to box's time format -------------------------------------------------------------------------
{
  assert.strictEqual(I.fmtClock(83.456), '1:23.456');
  assert.strictEqual(I.fmtClock(3723.5), '1:02:03.500');
}

// ---- 1. visibility ----------------------------------------------------------------------------------------
{
  const { doc, win } = createDom('');
  let playing = true;
  const log = [];
  const v = I.createVisibilityController({ doc, win, playback: transport.createVisibilityPlayback(!doc.hidden), isPlaying: () => playing,
    onAutoPause: () => { log.push('pause'); playing = false; }, onAutoResume: () => { log.push('resume'); playing = true; },
    onHideCleanup: () => log.push('cleanup') });
  doc.hidden = true; doc.fire('visibilitychange');
  assert.deepStrictEqual(log, ['cleanup', 'pause']);
  assert.ok(v.willResume());
  doc.hidden = false; doc.fire('visibilitychange');
  assert.deepStrictEqual(log, ['cleanup', 'pause', 'resume']);
  // Paused by the user: hidden and back does not start it.
  log.length = 0; playing = false;
  v.setVisible(false, false);
  v.setVisible(true, true);
  assert.deepStrictEqual(log, ['cleanup']);
  assert.ok(v.isActive());
  // Host hidden and page hidden together: visible only when both are.
  log.length = 0; playing = true;
  v.setVisible(false);
  doc.hidden = true; doc.fire('visibilitychange');
  v.setVisible(true);
  assert.deepStrictEqual(log, ['cleanup', 'pause'], 'still hidden by the page');
  assert.ok(!v.isVisible());
  doc.hidden = false; doc.fire('visibilitychange');
  assert.deepStrictEqual(log, ['cleanup', 'pause', 'resume']);
  // Repeated hidden calls do not pause twice; forgetResume drops the auto-resume.
  log.length = 0;
  v.setVisible(false); v.setVisible(false);
  assert.deepStrictEqual(log, ['cleanup', 'pause']);
  v.forgetResume();
  v.setVisible(true);
  assert.deepStrictEqual(log, ['cleanup', 'pause']);
  v.dispose();
  assert.strictEqual(doc.listenerCount('visibilitychange'), 0);
}

// ---- 2. live announcer -------------------------------------------------------------------------------------
{
  const { win, $ } = createDom('<div id="live" aria-live="polite">old</div>');
  const live = $('live');
  const a = I.createLiveAnnouncer({ liveEl: live, win });
  a.announce('Frame 12');
  assert.strictEqual(live.textContent, '', 'emptied first');
  assert.strictEqual(win.timers.at(-1).ms, 50);
  fireTimer(win, win.timers.length);
  assert.strictEqual(live.textContent, 'Frame 12');
  a.announce('Frame 12'); // the same text again is re-read: emptied, then written
  assert.strictEqual(live.textContent, '');
  const first = win.timers.length;
  a.announce('Frame 13'); // a newer announcement cancels the pending one
  assert.strictEqual(win.timers[first - 1], null);
  assert.strictEqual(pending(win), 1);
  fireTimer(win, win.timers.length);
  assert.strictEqual(live.textContent, 'Frame 13');
  a.announce('');
  assert.strictEqual(live.textContent, 'Frame 13', 'empty text is ignored');
  a.announce('Gone');
  a.dispose();
  assert.strictEqual(pending(win), 0, 'dispose cancels');
  I.createLiveAnnouncer({ liveEl: null, win }).announce('x'); // no live region: no-op
  const b = I.createLiveAnnouncer({ liveEl: live, win, delayMs: 5 });
  b.announce('x');
  assert.strictEqual(win.timers.at(-1).ms, 5);
}

// ---- 3. go to ----------------------------------------------------------------------------------------------
{
  const clip = { fps: 25, duration: 100, frames: 2500, current: 9 };
  const P = (s, c = clip) => I.parseGoto(s, c);
  assert.deepStrictEqual(P('1432'), { kind: 'frame', frame: 1431 });
  assert.deepStrictEqual(P('#1432'), { kind: 'frame', frame: 1431 });
  assert.deepStrictEqual(P('  # 7 '), { kind: 'frame', frame: 6 });
  assert.deepStrictEqual(P('0'), { kind: 'frame', frame: 0 }, 'frame 0 clamps to the first');
  assert.deepStrictEqual(P('99999'), { kind: 'frame', frame: 2499 }, 'clamped to the last frame');
  assert.deepStrictEqual(P('99999', {}), { kind: 'frame', frame: 99998 }, 'unknown frame count: unclamped');
  assert.deepStrictEqual(P('+10'), { kind: 'delta', frame: 19 });
  assert.deepStrictEqual(P('-30'), { kind: 'delta', frame: 0 });
  assert.deepStrictEqual(P('1:23.456'), { kind: 'time', time: 83.456 });
  assert.deepStrictEqual(P('01:02:03', { duration: 0 }), { kind: 'time', time: 3723 });
  assert.deepStrictEqual(P('01:02:03'), { kind: 'time', time: 100 }, 'clamped to the duration');
  assert.deepStrictEqual(P('83.5'), { kind: 'time', time: 83.5 });
  assert.deepStrictEqual(P('.5'), { kind: 'time', time: 0.5 });
  assert.deepStrictEqual(P('12s'), { kind: 'time', time: 12 });
  assert.deepStrictEqual(P('12.5 S'), { kind: 'time', time: 12.5 });
  assert.deepStrictEqual(P('50%'), { kind: 'percent', time: 50 });
  assert.deepStrictEqual(P('12.5 %'), { kind: 'percent', time: 12.5 });
  assert.deepStrictEqual(P('150%'), { kind: 'percent', time: 100 });
  assert.strictEqual(P('50%', { frames: 10 }), null, 'percent needs a duration');
  for (const bad of ['', '   ', 'abc', '1:2:3:4', '1:75', '1:60:00', '--1', '5%%', '1.2.3', '#', null, undefined, '-', '1e3']) {
    assert.strictEqual(I.parseGoto(bad, clip), null, `invalid: ${JSON.stringify(bad)}`);
  }
  assert.deepStrictEqual(I.parseGoto('5'), { kind: 'frame', frame: 4 }, 'no clip info');

  const { doc, win, $ } = createDom('<div id="stage"><div id="goto" class="goto" hidden><input id="gi" type="text"></div></div>');
  const box = $('goto'), input = $('gi');
  const seeks = [], toasts = [];
  let stageClicks = 0, stageKeys = 0;
  $('stage').addEventListener('click', () => stageClicks++);
  doc.addEventListener('keydown', () => stageKeys++);
  let meta = { ...clip };
  const g = I.createGotoBox({ doc, win, inputEl: input, boxEl: box, getClipMeta: () => meta,
    onSeek: (t) => seeks.push(t), onToast: (s) => toasts.push(s) });
  g.open();
  assert.ok(g.isOpen());
  assert.strictEqual(input.value, '10', 'opens with the current frame (1-based)');
  assert.strictEqual(doc.activeElement, input);
  box.fire('click');
  assert.strictEqual(stageClicks, 0, 'a click in the box is not a play / pause');
  input.value = 'nope';
  input.fire('keydown', { key: 'Enter' });
  assert.ok(box.classList.contains('bad'));
  assert.strictEqual(input.getAttribute('aria-invalid'), 'true');
  assert.ok(g.isOpen(), 'bad input keeps it open');
  assert.strictEqual(stageKeys, 0, 'keys typed in the box do not reach the player');
  input.fire('input');
  assert.ok(!box.classList.contains('bad'));
  assert.strictEqual(input.getAttribute('aria-invalid'), null);
  input.value = '#1432';
  const enter = input.fire('keydown', { key: 'Enter' });
  assert.ok(enter.defaultPrevented);
  assert.ok(!g.isOpen());
  assert.deepStrictEqual(seeks, [{ kind: 'frame', frame: 1431 }]);
  assert.deepStrictEqual(toasts, ['Frame 1432']);
  assert.notStrictEqual(doc.activeElement, input, 'closing leaves the field');
  g.open();
  input.value = '1:23.5';
  g.submit();
  assert.deepStrictEqual(seeks.at(-1), { kind: 'time', time: 83.5 });
  assert.strictEqual(toasts.at(-1), '1:23.500');
  // Esc closes without seeking; blur closes.
  g.open();
  input.value = '5';
  input.fire('keydown', { key: 'Escape' });
  assert.ok(!g.isOpen());
  assert.strictEqual(seeks.length, 2);
  g.open();
  input.fire('blur');
  assert.ok(!g.isOpen());
  // No clip yet: empty field.
  meta = null;
  g.open();
  assert.strictEqual(input.value, '');
  g.close();
  g.dispose();
  assert.strictEqual(input.listenerCount('keydown'), 0);
}

const ms = noVideo.assertNoVideo('input interactions are checked without playing video');
finish(`player_ui_input_test: ok (${ms} ms, no video decoded)`);
