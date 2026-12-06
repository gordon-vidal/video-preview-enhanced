'use strict';
// Millisecond tests for the player's tools on the strict fake DOM (test/host/fake-dom.js): the notice queue
// (media/session/PageNotices.ts) under its banner (media/ui/NoticeBanner.tsx), the Add-mode callout
// (media/ui/Callout.tsx), the pixel inspector (media/ui/PixelInspector.tsx), inspection keys and state
// (media/ui/InspectionTools.ts), frame save / copy / export through the platform's files and clipboard
// (media/ui/FrameCapture.ts) and the A-B marks (media/session/AbClipRanges.ts). Nothing decodes video.
const { finish } = require('../lib/finish');
const assert = require('assert');
const Session = require('../../media/dist/session-core');
const Ui = require('../../media/dist/webview-ui');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createDom } = require('./fake-dom');

const T0 = Date.now();
let count = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const tick = () => new Promise((r) => setImmediate(r));

const NOTICE_HTML = `<div id="stage"><canvas id="cv"></canvas>
  <div id="notice" hidden>
    <span id="noticeText"></span>
    <button id="noticeAction"></button>
    <button id="noticeSettings" class="noticeSecondary" hidden></button>
    <button id="noticeHide" class="noticeSecondary" hidden></button>
    <button id="noticeClose" title="Dismiss" aria-label="Dismiss">×</button>
  </div></div><button id="play">Play</button>`;

function noticeSetup(opts = {}, html = NOTICE_HTML) {
  const dom = createDom(html);
  const log = { actions: [], dismissed: [], announced: [], stageClicks: 0 };
  dom.$('stage')?.addEventListener('click', () => { log.stageClicks++; });
  const n = new Session.PageNotices({
    onAction: (id, detail) => log.actions.push(detail ? [id, detail] : id),
    onDismiss: (kind, d) => log.dismissed.push([kind, d]),
    ...opts,
  });
  const life = new AbortController();
  const banner = new Ui.NoticeBanner({
    el: dom.$('notice'), notices: n, returnFocus: () => dom.$('play'), announce: (t) => log.announced.push(t), signal: life.signal,
  });
  return { ...dom, n, banner, life, log };
}

// ---- 1. notice banner ----

test('notice: reduced resolution shows once, with its buttons', () => {
  const { $, n, log } = noticeSetup();
  assert.strictEqual(n.maybeShowReducedRes({ nativeLossy: false }), false, 'exact pixels: no notice');
  const video = { width: 1280, height: 720, sourceWidth: 3840, sourceHeight: 2160, pixFmt: 'yuv420p10le', depth: 8 };
  assert.strictEqual(n.maybeShowReducedRes({ reason: 'inspector', nativeLossy: true, video }), true);
  assert.strictEqual($('notice').hidden, false);
  assert.strictEqual($('notice').dataset.kind, 'reducedRes');
  assert.match($('noticeText').textContent, /^Playing at 1280×720 \(8-bit\).*original 3840×2160 \(10-bit\) file\.$/);
  assert.deepStrictEqual(log.announced, [$('noticeText').textContent]);
  assert.strictEqual($('noticeAction').textContent, 'Use full resolution (this tab)');
  assert.strictEqual($('noticeAction').getAttribute('aria-label'), null, 'a labelled button needs no placeholder name');
  assert.strictEqual($('noticeSettings').hidden, false);
  assert.strictEqual($('noticeHide').textContent, "Don't show again");
  $('noticeSettings').click();
  assert.deepStrictEqual(log.actions, ['nativeResolutionSettings']);
  assert.strictEqual(n.isOpen(), true, 'Settings does not close');
  $('noticeAction').click();
  assert.deepStrictEqual(log.actions, ['nativeResolutionSettings', 'fullRes']);
  $('noticeHide').click();
  assert.deepStrictEqual(log.actions.slice(-1), ['hideReducedResNotice']);
  assert.strictEqual(n.isOpen(), false);
  assert.deepStrictEqual(log.dismissed, [['reducedRes', { reducedRes: true }]]);
  assert.strictEqual(n.maybeShowReducedRes({ nativeLossy: true, video }), false, 'once per page');
});

test('notice: reduced resolution for Live transcode points at the transcode settings', () => {
  const { $, n, log } = noticeSetup();
  n.maybeShowReducedRes({ transcoded: true, stream: { sourceWidth: 1920, sourceHeight: 1080 }, display: { width: 960, height: 540 } });
  assert.match($('noticeText').textContent, /Live transcode \(960×540\)/);
  $('noticeSettings').click();
  assert.strictEqual(log.actions.length, 1);
});

test('notice: a persisted dismissal keeps it away; setDismissals / getDismissals', () => {
  const { n } = noticeSetup({ dismissals: { reducedRes: true } });
  assert.strictEqual(n.maybeShowReducedRes({ nativeLossy: true }), false);
  assert.deepStrictEqual(n.getDismissals(), { reducedRes: true });
  n.setDismissals({});
  assert.strictEqual(n.maybeShowReducedRes({ nativeLossy: true }), true);
  n.setDismissals({ slowPlayback: true });
  assert.strictEqual(n.maybeShowSlowPlayback('skip'), false);
});

test('notice: Esc closes, returns focus to Play and persists; the banner click does not reach the stage', () => {
  const { $, doc, n, banner, log } = noticeSetup();
  n.maybeShowReducedRes({ nativeLossy: true });
  $('noticeAction').focus();
  const click = $('noticeText').fire('click');
  assert.strictEqual(click.propagationStopped, true);
  $('notice').fire('pointerdown');
  assert.strictEqual(log.stageClicks, 0, 'the stage never saw it');
  doc.body.focus();
  assert.strictEqual(banner.handleEscape(), true);
  assert.strictEqual($('notice').hidden, true);
  assert.strictEqual(doc.activeElement, $('play'), 'Esc always returns focus to Play');
  assert.deepStrictEqual(log.dismissed.map((d) => d[0]), ['reducedRes']);
  assert.strictEqual(banner.handleEscape(), false, 'closed: Esc is not taken');
});

test('notice: × returns focus to Play only when the focus was inside', () => {
  const { $, doc, n } = noticeSetup();
  n.showClipRefusal({ transcoded: true });
  doc.body.focus();
  $('noticeClose').click();
  assert.strictEqual(doc.activeElement, doc.body);
  n.showClipRefusal({});
  $('noticeClose').focus();
  $('noticeClose').click();
  assert.strictEqual(doc.activeElement, $('play'));
});

test('notice: slow playback once per kind, whenSlow action, × persists, Don\'t show again posts', () => {
  const { $, n, log } = noticeSetup();
  assert.strictEqual(n.maybeShowSlowPlayback('every'), true);
  assert.strictEqual($('notice').dataset.kind, 'slowPlayback');
  assert.strictEqual($('noticeAction').textContent, 'Skip frames (all videos)');
  $('noticeAction').click();
  assert.deepStrictEqual(log.actions, [['whenSlow', { value: 'skip' }]]);
  assert.strictEqual(n.isOpen(), false, 'the action closes');
  assert.deepStrictEqual(log.dismissed, [], 'an action is not a dismissal');
  assert.strictEqual(n.maybeShowSlowPlayback('skip'), false, "kind 'slow' already shown");
  assert.strictEqual(n.maybeShowSlowPlayback({ variant: 'setupFfmpeg', mb: 75 }), true);
  assert.strictEqual($('noticeAction').textContent, 'Set up ffmpeg');
  assert.match($('noticeAction').title, /about 75 MB/);
  $('noticeAction').click();
  assert.deepStrictEqual(log.actions.slice(-1), ['setupFfmpeg']);
  const s = noticeSetup();
  s.n.maybeShowSlowPlayback('fast');
  assert.strictEqual(s.$('noticeAction').hidden, true, 'fast: no action');
  s.$('noticeSettings').click();
  assert.deepStrictEqual(s.log.actions, ['fastPreviewSettings']);
  s.$('noticeClose').click();
  assert.deepStrictEqual(s.log.dismissed, [['slowPlayback', { slowPlayback: true }]]);
  assert.strictEqual(s.n.maybeShowSlowPlayback('setupFfmpeg'), false);
  const h = noticeSetup();
  h.n.maybeShowSlowPlayback('autoEvery');
  h.$('noticeHide').click();
  assert.deepStrictEqual(h.log.actions, ['hideSlowPlaybackNotice']);
  assert.strictEqual(h.n.isOpen(), false);
});

test('notice: clip refusal variants offer fullRes', () => {
  const { $, n, log } = noticeSetup();
  n.showClipRefusal();
  assert.match($('noticeText').textContent, /^This ffmpeg cannot report/);
  assert.strictEqual($('noticeAction').textContent, 'Switch to built-in decoder');
  assert.strictEqual($('noticeSettings').hidden, true);
  assert.strictEqual($('noticeHide').hidden, true);
  n.showClipRefusal({ transcoded: true });
  assert.strictEqual($('noticeAction').textContent, 'Use original video');
  $('noticeAction').click();
  assert.deepStrictEqual(log.actions, ['fullRes']);
  assert.strictEqual(n.isOpen(), false);
});

test('notice: hide(kind) and closeByUser; an empty #notice gets its children', () => {
  const { n } = noticeSetup();
  n.showClipRefusal({});
  n.hide('reducedRes');
  assert.strictEqual(n.isOpen(), true, 'another kind: stays');
  n.hide('clipRefusal');
  assert.strictEqual(n.isOpen(), false);
  assert.strictEqual(n.closeByUser(), false);
  n.showClipRefusal({});
  assert.strictEqual(n.closeByUser(), true);
  const bare = noticeSetup({}, '<div id="stage"><div id="notice" hidden></div></div><button id="play"></button>');
  bare.n.maybeShowReducedRes({ nativeLossy: true });
  assert.ok(bare.$('noticeText').textContent.length > 0);
  assert.strictEqual(bare.$('noticeClose').getAttribute('aria-label'), 'Dismiss');
});

test('notice priority: lower waits behind higher, higher preempts and restores the lower on close', () => {
  const { $, n, log } = noticeSetup();
  assert.deepStrictEqual(Session.NOTICE_PRIORITY, { error: 3, clipRefusal: 3, reducedRes: 2, slowPlayback: 1, info: 0 });
  assert.strictEqual(n.maybeShowReducedRes({ nativeLossy: true }), true);
  const reducedText = $('noticeText').textContent;
  assert.strictEqual(n.maybeShowSlowPlayback('every'), true, 'offered');
  assert.strictEqual(n.kind(), 'reducedRes');
  assert.strictEqual($('noticeText').textContent, reducedText, 'no flash over the higher notice');
  assert.deepStrictEqual(log.announced, [reducedText], 'the queued one is not announced yet');
  assert.deepStrictEqual(n.pendingKinds(), ['slowPlayback']);
  assert.strictEqual(n.showClipRefusal({ transcoded: true }), true);
  assert.strictEqual(n.kind(), 'clipRefusal');
  assert.deepStrictEqual(n.pendingKinds(), ['slowPlayback', 'reducedRes']);
  assert.deepStrictEqual(log.dismissed, [], 'preemption is not a dismissal');
  assert.strictEqual(n.show({ kind: 'slowPlayback', text: 'newer slow text' }), false);
  assert.deepStrictEqual(n.pendingKinds(), ['reducedRes', 'slowPlayback']);
  n.showClipRefusal({});
  assert.match($('noticeText').textContent, /^This ffmpeg/);
  assert.deepStrictEqual(n.pendingKinds(), ['reducedRes', 'slowPlayback']);
  $('noticeClose').click();
  assert.strictEqual(n.kind(), 'reducedRes');
  assert.strictEqual($('noticeText').textContent, reducedText);
  $('noticeClose').click();
  assert.deepStrictEqual(log.dismissed.map((d) => d[0]), ['reducedRes']);
  assert.strictEqual(n.kind(), 'slowPlayback');
  assert.strictEqual($('noticeText').textContent, 'newer slow text');
  $('noticeClose').click();
  assert.strictEqual(n.isOpen(), false);
  assert.deepStrictEqual(n.pendingKinds(), []);
});

test('notice priority: equal priority replaces (old waits); a waiting notice dismissed meanwhile is dropped', () => {
  const { n } = noticeSetup();
  n.show({ kind: 'info', text: 'a' });
  n.show({ kind: 'info', key: 'b', text: 'b' });
  assert.strictEqual(n.kind(), 'info');
  assert.deepStrictEqual(n.pendingKinds(), ['info']);
  n.show({ kind: 'error', text: 'boom' });
  n.maybeShowReducedRes({ nativeLossy: true });
  assert.deepStrictEqual(n.pendingKinds(), ['info', 'info', 'reducedRes']);
  n.setDismissals({ reducedRes: true });
  n.closeByUser();
  assert.strictEqual(n.kind(), 'info', 'dismissed reducedRes skipped');
  assert.strictEqual(n.show({ kind: 'slowPlayback', text: 's' }), true, 'outranks info');
  assert.deepStrictEqual(n.pendingKinds(), ['info', 'info']);
  n.hide('slowPlayback');
  assert.strictEqual(n.kind(), 'info');
  assert.deepStrictEqual(n.pendingKinds(), ['info']);
  n.hide();
  assert.strictEqual(n.isOpen(), false);
  assert.deepStrictEqual(n.pendingKinds(), []);
});

test('notice: slow playback never during Live transcode or streaming', () => {
  const { n } = noticeSetup();
  assert.strictEqual(n.maybeShowSlowPlayback({ variant: 'every', transcoded: true }), false);
  assert.strictEqual(n.maybeShowSlowPlayback({ variant: 'setupFfmpeg', streaming: true }), false);
  assert.strictEqual(n.isOpen(), false);
  assert.strictEqual(n.maybeShowSlowPlayback('every'), true, 'suppressed calls do not use up the once-per-kind budget');
  n.setContext({ transcoded: true });
  assert.strictEqual(n.isOpen(), false);
  assert.strictEqual(n.maybeShowSlowPlayback('setupFfmpeg'), false, 'context blocks it');
  const w = noticeSetup();
  w.n.maybeShowReducedRes({ nativeLossy: true });
  w.n.maybeShowSlowPlayback('every');
  w.n.setContext({ streaming: true });
  assert.deepStrictEqual(w.n.pendingKinds(), []);
  assert.strictEqual(w.n.kind(), 'reducedRes', 'other kinds stay');
  w.n.setContext({});
  assert.strictEqual(w.n.maybeShowSlowPlayback('setupFfmpeg'), true, 'back to the local decoder');
});

test('notice: notice-open on the stage while the banner shows, with its measured bottom edge', () => {
  const { $, n } = noticeSetup();
  const stage = $('stage');
  assert.strictEqual(Ui.NOTICE_OPEN_CLASS, 'notice-open');
  assert.strictEqual(stage.classList.contains('notice-open'), false);
  Object.defineProperty($('notice'), 'offsetHeight', { value: 50, configurable: true });
  Object.defineProperty($('notice'), 'offsetTop', { value: 8, configurable: true });
  n.showClipRefusal({});
  assert.strictEqual(stage.classList.contains('notice-open'), true);
  assert.strictEqual(stage.style.getPropertyValue('--notice-bottom'), '58px');
  n.maybeShowReducedRes({ nativeLossy: true });
  $('noticeClose').click();
  assert.strictEqual(stage.classList.contains('notice-open'), true, 'the waiting notice took over');
  n.hide('reducedRes');
  assert.strictEqual(stage.classList.contains('notice-open'), false);
  assert.strictEqual(stage.style.getPropertyValue('--notice-bottom'), '');
});

test('notice: the mount ends with the banner open: markup back, detached buttons inert, a remount renders again', () => {
  const s = noticeSetup();
  s.n.showClipRefusal({});
  const action = s.$('noticeAction');
  s.$('noticeAction').focus();
  s.life.abort();
  assert.strictEqual(s.$('notice').hidden, true);
  assert.strictEqual(s.$('stage').classList.contains('notice-open'), false);
  assert.strictEqual(s.$('noticeText').textContent, '', 'the page markup is back');
  action.click();
  assert.deepStrictEqual(s.log.actions, [], 'a detached button posts nothing');
  assert.strictEqual(s.banner.handleEscape(), false);
  s.n.showClipRefusal({ transcoded: true });
  assert.strictEqual(s.$('notice').hidden, true, 'the ended banner shows nothing');
  const life = new AbortController();
  const again = new Ui.NoticeBanner({ el: s.$('notice'), notices: s.n, returnFocus: () => s.$('play'), announce: () => {}, signal: life.signal });
  assert.strictEqual(s.$('notice').hidden, false, 'a remount on the same markup shows the current notice');
  assert.match(s.$('noticeText').textContent, /Live transcode/);
  assert.strictEqual(again.handleEscape(), true);
  life.abort();
});

test('shouldSuppressToast: duplicates of the banner or the Live chip, never user confirmations', () => {
  const s = Session.shouldSuppressToast;
  assert.strictEqual(s(''), true, 'empty');
  assert.strictEqual(s('   '), true);
  assert.strictEqual(s('Frame copied'), false);
  assert.strictEqual(s('Playing a Live transcode (960×540)', { liveChipVisible: true }), true);
  assert.strictEqual(s('Transcoding…', { liveChipVisible: true }), true);
  assert.strictEqual(s('Transcoding…', { liveChipVisible: false }), false, 'no chip: the toast is the only signal');
  assert.strictEqual(s('Live transcode: auto', { liveChipVisible: true }), false, 'confirms a user choice');
  const noticeText = 'Skipping frames to keep real-time speed with audio. You can show every frame instead.';
  assert.strictEqual(s('Skipping frames to keep real-time speed with audio.', { noticeText }), true);
  assert.strictEqual(s('skipping  frames to keep real-time speed WITH audio', { noticeText }), true);
  assert.strictEqual(s('Skipping frames to keep real-time speed with audio.', {}), false, 'no banner');
  assert.strictEqual(s('frames', { noticeText }), false, 'a short word is not a duplicate');
  assert.strictEqual(s('Volume 80%', { noticeText }), false);
  const { n } = noticeSetup();
  assert.strictEqual(n.shouldSuppressToast('Use original video and set A and B again'), false, 'closed');
  n.show({ kind: 'info', text: 'Pixel values are not available for this video' });
  assert.strictEqual(n.shouldSuppressToast('Pixel values are not available for this video'), true);
  assert.strictEqual(n.shouldSuppressToast('Transcoding', { liveChipVisible: true }), true);
});

test('notice texts: the slow playback variants and their buttons', () => {
  const every = Session.slowNotice('every');
  const skip = Session.slowNotice('skip');
  const auto = Session.slowNotice('autoEvery', true, 90);
  const fast = Session.slowNotice('fast');
  const setup = Session.slowNotice('setupFfmpeg');
  assert.strictEqual(every.text, 'Playing slower than normal so every frame is shown. You can skip frames to keep real-time speed instead.');
  assert.strictEqual(every.whenSlow, 'skip');
  assert.strictEqual(every.action.label, 'Skip frames (all videos)');
  assert.strictEqual(every.action.title, 'Skip frames to keep real-time speed; saved as your default in Settings');
  assert.strictEqual(skip.text, 'Skipping frames to keep real-time speed with audio. You can show every frame instead, at slower playback.');
  assert.strictEqual(skip.whenSlow, 'every');
  assert.strictEqual(skip.action.label, 'Show every frame (all videos)');
  assert.strictEqual(skip.action.title, 'Slow playback to show every frame; saved as your default in Settings');
  assert.match(auto.text, /playback is slower to show every frame.*GPU/);
  assert.strictEqual(auto.action.id, 'setupFfmpeg');
  assert.match(auto.action.title, /all videos \(about 90 MB\)/);
  assert.strictEqual(Session.slowNotice('autoEvery').action, null);
  assert.doesNotMatch(Session.slowNotice('autoEvery').text, /ffmpeg/);
  assert.match(fast.text, /Fast preview.*while playing.*Paused and stepped frames stay exact/);
  assert.match(setup.text, /ffmpeg.*GPU.*more smoothly/);
  assert.strictEqual(setup.action.label, 'Set up ffmpeg');
  for (const notice of [every, skip, auto, fast, setup]) {
    assert.deepStrictEqual(notice.settings, { label: 'Settings', id: notice === fast ? 'fastPreviewSettings' : 'whenSlowSettings' });
    assert.deepStrictEqual(notice.hide, { label: "Don't show again", id: 'hideSlowPlaybackNotice', close: true });
  }
});

// ---- 1b. the Add-mode callout ----

test('callout: shows next to its control, a button runs, outside pointerdown and the mount end close it', () => {
  const dom = createDom('<div id="stage"></div><div id="capCallout" class="vpe-pop callout" hidden></div><button id="out"></button>');
  const said = [];
  const runs = [];
  const closed = [];
  const placed = [];
  const life = new AbortController();
  const c = new Ui.Callout({
    el: dom.$('capCallout'), signal: life.signal, announce: (t) => said.push(t),
    place: (el) => { placed.push(el.id); return () => placed.push('unplace'); },
  });
  c.show({
    title: 'Adding videos', text: 'Open a video.', onClose: () => closed.push('closed'),
    action: { label: 'Choose video…', title: 'Pick a video to add', run: () => runs.push('pick'), close: true },
    secondary: { label: 'Stop adding', run: () => runs.push('stop') },
  });
  const el = dom.$('capCallout');
  assert.strictEqual(c.isOpen(), true);
  assert.strictEqual(el.getAttribute('aria-labelledby'), 'capCalloutTitle');
  assert.strictEqual(dom.$('capCalloutTitle').textContent, 'Adding videos');
  assert.deepStrictEqual(said, ['Adding videos. Open a video.']);
  assert.deepStrictEqual(placed, ['capCallout']);
  const [main, second] = el.querySelectorAll('.callout-actions button');
  second.click();
  assert.deepStrictEqual(runs, ['stop']);
  assert.strictEqual(c.isOpen(), true, 'no close: true, stays');
  main.click();
  assert.deepStrictEqual(runs, ['stop', 'pick']);
  assert.strictEqual(c.isOpen(), false);
  assert.deepStrictEqual(closed, ['closed']);
  assert.deepStrictEqual(placed, ['capCallout', 'unplace']);
  c.show({ title: 'T', text: 'x' });
  el.querySelector('.callout-title').fire('pointerdown');
  assert.strictEqual(c.isOpen(), true, 'inside: stays');
  dom.$('out').fire('pointerdown');
  assert.strictEqual(c.isOpen(), false, 'outside: closes');
  c.show({ title: 'T', text: 'x', action: { label: 'Go', run: () => runs.push('late') } });
  const go = el.querySelector('.callout-actions button');
  life.abort();
  assert.strictEqual(el.hidden, true, 'the mount end closes it');
  go.click();
  assert.deepStrictEqual(runs, ['stop', 'pick'], 'a detached button does nothing');
  c.show({ title: 'T', text: 'x' });
  assert.strictEqual(el.hidden, true, 'nothing shows after the end');
});

// ---- 2. the pixel inspector widget (#pxread, loupe, #pxgrid) ----

/** A 320×180 picture shown at `scale` CSS px per pixel from (40, 20) in a 680×370 stage at (0, 0). */
function pixelSetup({ scale = 1, read = null, gridAllowed = () => true } = {}) {
  const dom = createDom('<div id="stage"><canvas id="cv"></canvas></div>');
  dom.win.requestAnimationFrame = (fn) => { fn(); return 1; };
  dom.setRect(dom.$('stage'), { width: 680, height: 370 });
  const reads = [];
  const target = { rect: { left: 40, top: 20, width: 320 * scale, height: 180 * scale }, width: 320, height: 180 };
  const px = new Ui.PixelInspector({
    stageEl: dom.$('stage'), getTarget: () => target,
    read: read || ((x, y) => { reads.push([x, y]); return { rgb: [1, 2, 255], yuv: { y: 30, u: 240, v: 110, depth: 8 } }; }),
    gridAllowed,
  });
  const move = (x, y) => dom.$('stage').fire('pointermove', { clientX: x, clientY: y, pointerType: 'mouse' });
  return { ...dom, px, reads, target, move };
}

test('pixel inspector: off until X; the read-out names the pixel under the pointer with RGB and YUV', () => {
  const { $, px, reads, move } = pixelSetup({ scale: 2 });
  assert.ok($('pxread') && $('pxgrid'), '#pxread and #pxgrid are made in the stage');
  assert.strictEqual($('pxread').hidden, true);
  move(40 + 21, 20 + 11);
  assert.deepStrictEqual(reads, [], 'nothing is read while the inspector is off');
  px.setMode('loupe');
  assert.deepStrictEqual(reads, [[10, 5]], 'turning it on reads under the pointer at once (2 px per pixel)');
  assert.strictEqual($('pxread').hidden, false);
  const text = px.getState().text;
  assert.match(text, /^x 10 {2}y 5\nRGB 1 2 255 {2}#0102FF\nYUV 30 240 110 {2}8-bit$/);
  assert.match(text, /x (\d+)\s+y (\d+)[\s\S]*?RGB (\d+) (\d+) (\d+)[\s\S]*?YUV (\d+) (\d+) (\d+)/, 'the layer-3 pattern');
  assert.strictEqual($('stage').classList.contains('inspecting'), true);
  move(40 + 640 - 1, 20 + 360 - 1);
  assert.deepStrictEqual(reads.pop(), [319, 179], 'the last pixel');
  move(39, 30);
  assert.strictEqual($('pxread').hidden, true, 'outside the picture: no read-out');
  move(100, 100);
  $('stage').fire('pointerleave', {});
  assert.strictEqual($('pxread').hidden, true, 'the pointer left the stage');
  move(100, 100);
  px.setMode(null);
  assert.strictEqual($('pxread').hidden, true);
  assert.strictEqual($('stage').classList.contains('inspecting'), false);
  const n = reads.length;
  move(110, 110);
  assert.strictEqual(reads.length, n, 'off: no reads');
});

test('pixel inspector: a block gives the centre pixel; WebCodecs YUV arrives later; no pixel hides', async () => {
  const block = new Uint8ClampedArray(Ui.LOUPE_PX * Ui.LOUPE_PX * 4);
  const c = ((Ui.LOUPE_PX >> 1) * Ui.LOUPE_PX + (Ui.LOUPE_PX >> 1)) * 4;
  block.set([200, 100, 50, 255], c);
  let yuv = null;
  let answer = () => ({ block, rot: 90, yuv });
  const { $, px, move } = pixelSetup({ read: () => answer() });
  px.setMode('readout');
  yuv = Promise.resolve({ y: 1, u: 2, v: 3, depth: 10 });
  move(40 + 5, 20 + 6);
  assert.match(px.getState().text, /^x 5 {2}y 6 {2}\(turned 90°\)\nRGB 200 100 50 {2}#C86432$/);
  await tick();
  assert.match(px.getState().text, /\nYUV 1 2 3 {2}10-bit$/, 'the copyTo answer is appended');
  assert.strictEqual($('pxread').querySelector('canvas').hidden, true, 'readout mode: no loupe');
  answer = () => null;
  move(40 + 7, 20 + 6);
  assert.strictEqual($('pxread').hidden, true, 'nothing to read: no read-out');
  answer = () => { throw new Error('lost context'); };
  move(40 + 8, 20 + 6);
  assert.strictEqual($('pxread').hidden, true, 'a failing read is no read-out');
});

test('pixel inspector: a YUV answer after dispose changes nothing; pointer moves after it read nothing', async () => {
  let resolve;
  const reads = [];
  const { $, stage, px, move } = (() => {
    const s = pixelSetup({ read: (x, y) => { reads.push([x, y]); return { rgb: [1, 2, 3], yuv: new Promise((r) => { resolve = r; }) }; } });
    return { ...s, stage: s.$('stage') };
  })();
  px.setMode('loupe');
  move(50, 30);
  const readout = $('pxread');
  px.dispose();
  resolve({ y: 9, u: 9, v: 9, depth: 8 });
  await tick();
  assert.doesNotMatch(readout.textContent, /YUV/, 'the late answer is dropped');
  const n = reads.length;
  move(60, 30);
  assert.strictEqual(reads.length, n, 'no listener left');
  assert.strictEqual(stage.classList.contains('inspecting'), false);
});

test('pixel inspector: the pixel grid from 800 % over the visible picture, not in Compare; dispose removes it', () => {
  let allowed = true;
  const { $, px, target } = pixelSetup({ scale: 4, gridAllowed: () => allowed });
  px.refresh();
  assert.strictEqual($('pxgrid').hidden, true, '400 %: no grid');
  target.rect = { left: -300, top: -100, width: 320 * 8, height: 180 * 8 };
  px.refresh();
  assert.strictEqual($('pxgrid').hidden, false, '800 %: the grid');
  const s = $('pxgrid').style;
  assert.deepStrictEqual([s.left, s.top, s.width, s.height], ['0px', '0px', '680px', '370px'], 'clipped to the stage');
  assert.strictEqual(s.backgroundSize, '8px 8px');
  assert.strictEqual(s.backgroundPosition, '-300px -100px');
  allowed = false;
  px.refresh();
  assert.strictEqual($('pxgrid').hidden, true, 'Compare: no grid');
  px.dispose();
  assert.strictEqual($('pxgrid'), null);
  assert.strictEqual($('pxread'), null);
});

// ---- 3. inspection ----

const NONE = { statsText: null, packetIndex: null, chapters: null, pixelAt: null };
function inspectSetup(engine, opts = {}) {
  const dom = createDom('<div id="stage"><pre id="stats" class="stats" hidden></pre></div>');
  const log = { toasts: [], seeks: [], before: [], copied: [], scopes: [], insp: [], xray: [] };
  let t = 5;
  const life = new AbortController();
  const c = new Ui.InspectionTools({
    engine: { ...NONE, ...engine },
    widgets: {
      scopes: { setMode: (m) => log.scopes.push(m) },
      inspector: { setMode: (m) => log.insp.push(m) },
      xray: { show: (p) => log.xray.push(['show', p.length]), hide: () => log.xray.push(['hide']) },
    },
    statsEl: dom.$('stats'),
    signal: life.signal,
    activeClip: () => 'clipA',
    time: () => t,
    toast: (s) => log.toasts.push(s),
    seek: (x) => { log.seeks.push(x); t = x; },
    copyText: (text) => log.copied.push(text),
    beforeInspect: (k) => log.before.push(k),
    isSingle: () => true,
    ...opts,
  });
  const key = (k, init = {}) => c.handleKey({ key: k, target: init.target || dom.doc.body, getModifierState: () => false, ...init });
  return { ...dom, c, log, life, key, setT: (x) => { t = x; } };
}
const fullEngine = () => ({
  statsCalls: 0,
  statsText(id) { this.statsCalls++; return `stats for ${id} #${this.statsCalls}`; },
  packetIndex: (id) => Promise.resolve([
    { t: 0, key: true }, { t: 0.04 }, { t: 2, key: true }, { t: 2.04 }, { t: 4, key: true }, { t: 8, key: true },
  ].map((p) => ({ ...p, id }))),
  chapters: () => [{ start: 0, title: 'Intro' }, { start: 3, title: 'Middle' }, { start: 10, title: '' }],
  pixelAt: (id, x, y) => ({ text: `${id} ${x},${y} rgb(1, 2, 3)` }),
});
const withThis = (e) => ({ ...e, statsText: e.statsText.bind(e) });

test('inspection: W cycles the four scopes, then off', () => {
  const { c, log, key } = inspectSetup(fullEngine());
  for (let i = 0; i < 5; i++) assert.strictEqual(key('w'), true);
  assert.deepStrictEqual(log.scopes, ['waveform', 'parade', 'vector', 'histogram', null]);
  assert.deepStrictEqual(log.toasts, ['Luma waveform', 'RGB parade', 'Vectorscope', 'Histogram', 'Scopes off']);
  assert.deepStrictEqual(log.before, ['scopes', 'scopes', 'scopes', 'scopes', 'scopes']);
  assert.strictEqual(c.getState().scopes, null);
  assert.strictEqual(key('W', { shiftKey: true }), false, 'Shift+W is not a scope key');
});

test('inspection: X cycles loupe, readout, off; a click copies the pixel; X is not the inspector in compare', () => {
  const { c, log, key } = inspectSetup(fullEngine());
  assert.strictEqual(c.pickAt(1, 2), false, 'off: the click is not taken');
  key('x');
  assert.strictEqual(c.getState().inspector, 'loupe');
  assert.strictEqual(c.pickAt(10, 20), true);
  assert.deepStrictEqual(log.copied, ['clipA 10,20 rgb(1, 2, 3)'], 'copied through the platform');
  key('X');
  assert.strictEqual(c.getState().inspector, 'readout');
  key('x');
  assert.deepStrictEqual(log.insp, ['loupe', 'readout', null]);
  assert.deepStrictEqual(log.toasts, ['Pixel inspector: click copies the value (X again: no loupe)', 'Pixel value copied',
    'Pixel inspector without loupe', 'Pixel inspector off']);
  const compare = inspectSetup(fullEngine(), { isSingle: () => false });
  assert.strictEqual(compare.key('x'), false);
  assert.strictEqual(compare.c.getState().inspector, null);
});

test('inspection: Shift+I stats refresh every 250 ms on the page timers and stop on toggle and the mount end', () => {
  const engine = withThis(fullEngine());
  const { $, c, timers, key, life } = inspectSetup(engine);
  key('I', { shiftKey: true });
  assert.strictEqual($('stats').hidden, false);
  assert.strictEqual($('stats').textContent, 'stats for clipA #1', 'drawn at once');
  const live = timers.filter(Boolean);
  assert.strictEqual(live.length, 1);
  assert.strictEqual(live[0].ms, Ui.STATS_MS);
  live[0].fn();
  assert.strictEqual($('stats').textContent, 'stats for clipA #2');
  key('I', { shiftKey: true });
  assert.strictEqual($('stats').hidden, true);
  assert.strictEqual(timers.filter(Boolean).length, 0, 'timer cleared');
  c.toggleStats(true);
  assert.strictEqual(timers.filter(Boolean).length, 1);
  c.refresh();
  life.abort();
  assert.strictEqual(timers.filter(Boolean).length, 0, 'the mount end clears the timer');
  assert.strictEqual(key('w'), false, 'ended: no keys');
  const failing = inspectSetup({ statsText: () => { throw new Error('gone'); } });
  failing.c.toggleStats(true);
  assert.strictEqual(failing.$('stats').textContent, 'stats: gone');
  failing.life.abort();
});

test('inspection: Shift+X X-ray, { } keyframes, PageUp / PageDown chapters', async () => {
  const { doc, c, log, setT, key } = inspectSetup(fullEngine());
  key('X', { shiftKey: true });
  await tick();
  assert.strictEqual(c.getState().xray, true);
  assert.deepStrictEqual(log.xray, [['show', 6]]);
  assert.strictEqual(c.getState().inspector, null, 'Shift+X is not the inspector');
  setT(2.5);
  await c.stepKey(1);
  assert.deepStrictEqual(log.seeks, [4]);
  key('{');
  await tick(); await tick();
  assert.deepStrictEqual(log.seeks, [4, 2]);
  setT(8);
  await c.stepKey(1);
  assert.strictEqual(log.toasts.at(-1), 'No later keyframe');
  setT(0);
  await c.stepKey(-1);
  assert.strictEqual(log.toasts.at(-1), 'No earlier keyframe');
  setT(0.5);
  key('PageDown');
  assert.strictEqual(log.seeks.at(-1), 3);
  assert.strictEqual(log.toasts.at(-1), 'Chapter 2: Middle');
  setT(3.5);
  key('PageUp');
  assert.strictEqual(log.seeks.at(-1), 0);
  assert.strictEqual(log.toasts.at(-1), 'Chapter 1: Intro');
  setT(5);
  c.stepChapter(1);
  assert.strictEqual(log.toasts.at(-1), 'Chapter 3');
  c.stepChapter(1);
  assert.strictEqual(log.toasts.at(-1), 'Last chapter');
  setT(0.5);
  c.stepChapter(-1);
  assert.strictEqual(log.toasts.at(-1), 'Start');
  key('X', { shiftKey: true });
  assert.deepStrictEqual(log.xray.at(-1), ['hide']);
  assert.strictEqual(log.toasts.at(-1), 'Codec X-ray off');
  assert.strictEqual(key('}', { ctrlKey: true }), false, 'Ctrl is not a tool key');
  const input = doc.createElement('input');
  doc.body.appendChild(input);
  assert.strictEqual(key('w', { target: input }), false, 'typing is not a tool key');
  assert.strictEqual(key('}', { ctrlKey: true, altKey: true, getModifierState: (k) => k === 'AltGraph' }), true,
    'AltGr types { } on many layouts: still the keyframe key');
});

test('inspection: Esc closes inspector, then scopes, then X-ray', async () => {
  const { c, key } = inspectSetup(fullEngine());
  c.cycleScopes();
  c.cycleInspector();
  await c.toggleXray(true);
  c.toggleStats(true);
  assert.strictEqual(c.handleEscape(), true);
  assert.deepStrictEqual(c.getState(), { scopes: 'waveform', inspector: null, stats: true, xray: true });
  assert.strictEqual(key('Escape'), true);
  assert.deepStrictEqual(c.getState(), { scopes: null, inspector: null, stats: true, xray: true });
  assert.strictEqual(c.handleEscape(), true);
  assert.deepStrictEqual(c.getState(), { scopes: null, inspector: null, stats: true, xray: false });
  assert.strictEqual(c.handleEscape(), false, 'stats are not closed by Esc');
  assert.strictEqual(c.isAnyOpen(), true);
  c.toggleStats(false);
  assert.strictEqual(c.isAnyOpen(), false);
});

test('inspection: an engine without the optional hooks says so and never throws', async () => {
  const { $, c, log, timers, key } = inspectSetup({}, { widgets: {} });
  key('I', { shiftKey: true });
  assert.strictEqual(c.getState().stats, false);
  assert.strictEqual(timers.filter(Boolean).length, 0);
  key('X', { shiftKey: true });
  assert.strictEqual(c.getState().xray, false);
  await c.stepKey(1);
  c.stepChapter(-1);
  c.cycleScopes();
  c.cycleInspector();
  c.pickAt(1, 1);
  assert.deepStrictEqual(log.toasts, [
    'Stats are not available for this video',
    'Codec X-ray needs the built-in decoder engine (not used for this file)',
    'Keyframe steps need the built-in decoder engine',
    'No chapters in this file',
    'Luma waveform',
    'Pixel inspector: click copies the value (X again: no loupe)',
    'Pixel values are not available for this video',
  ]);
  assert.strictEqual($('stats').hidden, true, 'the given element is untouched');
  const bad = inspectSetup({ packetIndex: () => Promise.reject(new Error('x')), chapters: () => { throw new Error('y'); } });
  await bad.c.stepKey(1);
  bad.c.stepChapter(1);
  assert.deepStrictEqual(bad.log.toasts, ['No keyframe index for this file', 'No chapters in this file']);
});

test('inspection: refresh with a new clip reads the packet index again', async () => {
  let calls = 0;
  const engine = { packetIndex: () => { calls++; return [{ t: 1, key: true }]; } };
  const { c, log } = inspectSetup(engine);
  await c.toggleXray(true);
  await c.stepKey(1);
  assert.strictEqual(calls, 1, 'cached');
  c.refresh({ clipChanged: true });
  await tick();
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(log.xray, [['show', 1], ['show', 1]]);
});

test('inspection: a late packet index for the previous clip neither replaces nor seeks the new one', async () => {
  const pending = [];
  const engine = { packetIndex: (id) => new Promise((resolve, reject) => pending.push({ id, resolve, reject })) };
  let active = 'clipA';
  const { c, log, life } = inspectSetup(engine, { activeClip: () => active });
  const stepA = c.stepKey(1);
  await tick();
  active = 'clipB';
  c.refresh({ clipChanged: true });
  const stepB = c.stepKey(1);
  await tick();
  assert.deepStrictEqual(pending.map((p) => p.id), ['clipA', 'clipB'], 'each clip asks for its own index');
  pending[1].resolve([{ t: 7, key: true }]);
  await stepB;
  assert.deepStrictEqual(log.seeks, [7], 'B steps to its next keyframe');
  pending[0].resolve([{ t: 6, key: true }, { t: 9, key: true }]);
  await stepA;
  assert.deepStrictEqual(log.seeks, [7], 'A\'s late answer does not seek B');
  assert.deepStrictEqual(log.toasts.filter((x) => /keyframe/i.test(x)), [], 'nor toasts about it');
  await c.stepKey(-1);
  assert.deepStrictEqual([pending.length, log.seeks], [2, [7]], 'B\'s index is kept (no earlier keyframe than 7: no seek)');
  assert.ok(log.toasts.includes('No earlier keyframe'));

  active = 'clipC';
  c.refresh({ clipChanged: true });
  const stepC = c.stepKey(1);
  await tick();
  life.abort();
  pending[2].resolve([{ t: 8, key: true }]);
  await stepC;
  assert.deepStrictEqual(log.seeks, [7], 'the mount ended: no seek');

  const pend2 = [];
  const eng2 = { packetIndex: (id) => new Promise((resolve) => pend2.push({ id, resolve })) };
  let act2 = 'clipA';
  const s2 = inspectSetup(eng2, { activeClip: () => act2 });
  const a1 = s2.c.stepKey(1);
  await tick();
  pend2[0].resolve([{ t: 6, key: true }]);
  await a1;
  act2 = 'clipB';
  const b1 = s2.c.stepKey(1);
  await tick();
  assert.deepStrictEqual(pend2.map((p) => p.id), ['clipA', 'clipB'], 'another tile: its own index');
  pend2[1].resolve([{ t: 9, key: true }]);
  await b1;
  assert.deepStrictEqual(s2.log.seeks, [6, 9]);
  act2 = 'clipC';
  const c1 = s2.c.stepKey(1);
  await tick();
  act2 = 'clipB';
  pend2[2].resolve([{ t: 30, key: true }]);
  assert.strictEqual(await c1, undefined);
  act2 = 'clipC';
  const c2 = s2.c.stepKey(1);
  await tick();
  assert.strictEqual(pend2.length, 4, 'clip C asks again');
  pend2[3].resolve([{ t: 30, key: true }]);
  await c2;
  assert.deepStrictEqual(s2.log.seeks.slice(-1), [30]);
  s2.life.abort();
});

test('inspection: a cached packet index seeks and shows nothing after the mount ends or the clip changes', async () => {
  let active = 'clipA';
  const s = inspectSetup(fullEngine(), { activeClip: () => active });
  await s.c.stepKey(1);
  assert.deepStrictEqual(s.log.seeks, [8], 'the index is cached');
  s.setT(0);
  const step = s.c.stepKey(1);
  s.life.abort();
  await step;
  assert.deepStrictEqual(s.log.seeks, [8], 'aborted in the same task: no seek from the cached index');

  const b = inspectSetup(fullEngine(), { activeClip: () => active });
  await b.c.stepKey(1);
  b.setT(0);
  const stepB = b.c.stepKey(1);
  active = 'clipB';
  b.c.refresh({ clipChanged: true });
  await stepB;
  assert.deepStrictEqual(b.log.seeks, [8], 'the clip changed before the continuation: no seek');
  const xr = inspectSetup(fullEngine());
  await xr.c.toggleXray(true);
  void xr.c.toggleXray(false);
  const later = xr.c.toggleXray(true);
  xr.life.abort();
  await later;
  assert.deepStrictEqual(xr.log.xray.filter(([op]) => op === 'show').length, 1, 'no X-ray shown after the end');
});

// ---- 4. frame capture through the platform's files and clipboard ----

function exportSetup(opts = {}) {
  const dom = createDom('<div id="stage"></div>');
  const log = { toasts: [], pauses: 0, before: [], written: [], refused: [] };
  const ctx = { clipId: 'clipA', frame: 41, t: 1.64, fps: 25 };
  const png = new Uint8Array([137, 80, 78, 71]);
  const engine = {
    snapshot: async () => new Blob([png], { type: 'image/png' }),
    showFrame: async (_id, k) => { ctx.frame = k; return k; },
  };
  class ClipboardItem { constructor(items) { this.items = items; } }
  const clipWin = { ClipboardItem, navigator: { clipboard: { write: async (items) => { log.written.push(items); } } } };
  const platform = createFakePlatform({ clipboard: new Session.BrowserImageClipboard(clipWin) });
  const range = { exportRange: { a: 1, b: 5 }, clipRange: { a: 0.1, b: 2 }, ffmpegRange: null };
  let tiles = ['clipA', 'clipB'];
  const life = new AbortController();
  const x = new Ui.FrameCapture({
    engine, files: platform.files, clipboard: platform.clipboard, events: platform, signal: life.signal, timers: dom.win,
    context: () => ({ ...ctx }),
    tiles: () => tiles,
    toast: (s) => log.toasts.push(s), pause: () => { log.pauses++; }, beforeSnapshot: (w) => log.before.push(w),
    range: (k) => range[k], refuse: (r) => log.refused.push(r),
    ...opts,
  });
  return {
    ...dom, x, log, ctx, engine, png, range, platform, life, clipWin, posts: platform.log,
    setTiles: (t) => { tiles = t; },
  };
}

test('capture: saveFrame pauses and saves the frame taken before the await', async () => {
  const { x, log, ctx, engine, png, posts } = exportSetup();
  engine.snapshot = async () => { const b = new Blob([png]); ctx.frame = 41; return b; };
  assert.strictEqual(await x.saveFrame(), true);
  assert.strictEqual(log.pauses, 1);
  assert.deepStrictEqual(log.before, ['save']);
  assert.strictEqual(posts.length, 1);
  const m = posts[0];
  assert.strictEqual(m.type, 'saveFrame');
  assert.strictEqual(m.frame, 41);
  assert.deepStrictEqual([...m.data], [...png]);
  engine.snapshot = async () => { ctx.frame = 42; return png; };
  assert.strictEqual(await x.saveFrame(), false);
  assert.strictEqual(log.toasts.at(-1), 'Save cancelled: the frame changed');
  engine.snapshot = async () => null;
  assert.strictEqual(await x.saveFrame(), false);
  const none = exportSetup({ engine: { snapshot: null, showFrame: null } });
  assert.strictEqual(await none.x.saveFrame(), false);
  assert.strictEqual(none.log.toasts.at(-1), 'Frames cannot be saved from this video');
  assert.strictEqual(posts.length, 1);
});

test('capture: copyFrame writes a PNG ClipboardItem; View / transcoded wording', async () => {
  const s = exportSetup();
  assert.strictEqual(await s.x.copyFrame(), true);
  assert.strictEqual(s.log.written.length, 1);
  const item = s.log.written[0][0];
  assert.ok(item.items['image/png'] instanceof Blob);
  assert.strictEqual(item.items['image/png'].type, 'image/png');
  assert.strictEqual(s.log.toasts.at(-1), 'Frame copied');
  assert.strictEqual(s.posts.length, 0, 'nothing for the host');
  const v = exportSetup({ context: () => ({ clipId: 'clipA', frame: 1, t: 0, compare: true }) });
  await v.x.copyFrame();
  assert.strictEqual(v.log.toasts.at(-1), 'View copied');
  const tr = exportSetup({ context: () => ({ clipId: 'clipA', frame: 1, t: 0, transcoded: true }) });
  tr.engine.snapshot = async () => tr.png;
  await tr.x.copyFrame();
  assert.strictEqual(tr.log.toasts.at(-1), 'Frame copied with transcoded pixels. For the original, see About.');
});

test('capture: copyFrame falls back to saving when the clipboard refuses or is absent; cancels when the frame changes', async () => {
  const s = exportSetup();
  s.clipWin.navigator.clipboard.write = async () => { throw new Error('NotAllowedError'); };
  assert.strictEqual(await s.x.copyFrame(), true);
  assert.deepStrictEqual(s.log.toasts, ['Copy not allowed here; saving instead']);
  assert.strictEqual(s.posts.length, 1);
  assert.strictEqual(s.posts[0].type, 'saveFrame');
  assert.strictEqual(s.log.pauses, 1, 'the picture already taken is saved');
  const noApi = exportSetup();
  delete noApi.clipWin.navigator;
  await noApi.x.copyFrame();
  assert.strictEqual(noApi.posts[0].type, 'saveFrame', 'the browser took the clipboard away: saved');
  const noPort = exportSetup({ clipboard: null });
  await noPort.x.copyFrame();
  assert.strictEqual(noPort.posts[0].type, 'saveFrame', 'a platform without a clipboard: saved');
  const moved = exportSetup();
  moved.engine.snapshot = async () => { moved.ctx.frame = 99; return moved.png; };
  assert.strictEqual(await moved.x.copyFrame(), false);
  assert.deepStrictEqual(moved.log.toasts, ['Copy cancelled: the frame changed']);
  assert.strictEqual(moved.log.written.length, 0);
  assert.strictEqual(moved.posts.length, 0);
});

test('capture: a clip replaced while its picture is taken cancels the save; the mount end drops it quietly', async () => {
  const s = exportSetup();
  // The page renders each tab change (player-ui.js render → syncClips): clipA leaves and a new clipA comes back.
  s.engine.snapshot = async () => { s.setTiles(['clipB']); s.x.syncClips(); s.setTiles(['clipA', 'clipB']); return s.png; };
  assert.strictEqual(await s.x.saveFrame(), false, 'another video under the same id');
  assert.deepStrictEqual(s.log.toasts, ['Save cancelled: the frame changed']);
  assert.strictEqual(s.posts.length, 0);
  let release;
  s.engine.snapshot = () => new Promise((r) => { release = r; });
  const pending = s.x.copyFrame();
  await tick();
  s.life.abort();
  release(s.png);
  assert.strictEqual(await pending, false);
  assert.strictEqual(s.posts.length, 0, 'nothing saved');
  assert.strictEqual(s.log.written.length, 0, 'nothing copied');
  assert.deepStrictEqual(s.log.toasts, ['Save cancelled: the frame changed'], 'no toast after the end');
});

/** A picture whose bytes arrive when the test says: the window in which a clip can change under a capture. */
function lateBytes(bytes) {
  let release;
  const arrived = new Promise((r) => { release = () => r(bytes.buffer.slice(0)); });
  return { pic: { arrayBuffer: () => arrived }, release: () => release() };
}
const replaceClipA = (s) => { s.setTiles(['clipB']); s.x.syncClips(); s.setTiles(['clipA', 'clipB']); s.x.syncClips(); };

test('capture ticket: a clip replaced while the bytes convert cancels the save; the export answers one error', async () => {
  const s = exportSetup();
  const late = lateBytes(s.png);
  s.engine.snapshot = async () => late.pic;
  const save = s.x.saveFrame();
  await tick();
  replaceClipA(s);
  late.release();
  assert.strictEqual(await save, false, 'never the old picture for the new clip');
  assert.strictEqual(s.posts.length, 0);
  assert.deepStrictEqual(s.log.toasts, ['Save cancelled: the frame changed']);
  const late2 = lateBytes(s.png);
  s.engine.snapshot = async () => late2.pic;
  s.x.exportGrab(7, 3);
  for (let i = 0; i < 5; i++) await tick();
  replaceClipA(s);
  late2.release();
  await s.x.idle();
  assert.deepStrictEqual(s.posts, [{ type: 'exportFrame', id: 7, frame: 3, error: Ui.STALE_GRAB }], 'one error, no bytes');
});

test('capture ticket: copy after the mount ends while the bytes convert writes nothing', async () => {
  const s = exportSetup();
  const late = lateBytes(s.png);
  s.engine.snapshot = async () => late.pic;
  const copy = s.x.copyFrame();
  await tick();
  s.life.abort();
  late.release();
  assert.strictEqual(await copy, false);
  assert.strictEqual(s.log.written.length, 0, 'no clipboard write after the end');
  assert.strictEqual(s.posts.length, 0);
  assert.deepStrictEqual(s.log.toasts, []);
});

test('capture ticket: a clipboard refusal after the clip was replaced saves no new picture', async () => {
  const s = exportSetup();
  let snaps = 0;
  s.engine.snapshot = async () => { snaps++; return s.png; };
  let refuse;
  s.clipWin.navigator.clipboard.write = () => new Promise((_r, j) => { refuse = () => j(new Error('NotAllowedError')); });
  const copy = s.x.copyFrame();
  for (let i = 0; i < 5; i++) await tick();
  replaceClipA(s);
  refuse();
  assert.strictEqual(await copy, false);
  assert.strictEqual(snaps, 1, 'no second picture');
  assert.strictEqual(s.posts.length, 0, 'nothing saved');
  assert.deepStrictEqual(s.log.toasts, ['Copy cancelled: the frame changed']);
  const kept = exportSetup();
  let keptSnaps = 0;
  kept.engine.snapshot = async () => { keptSnaps++; return kept.png; };
  kept.clipWin.navigator.clipboard.write = async () => { throw new Error('NotAllowedError'); };
  assert.strictEqual(await kept.x.copyFrame(), true);
  assert.strictEqual(keptSnaps, 1, 'the refused copy saves the picture it already has');
  assert.deepStrictEqual(kept.posts.map((m) => [m.type, m.frame, [...m.data]]), [['saveFrame', 41, [...kept.png]]]);
});

test('capture ticket: an exact-frame save whose old player answers null after a replacement says so; after the end it is quiet', async () => {
  const s = exportSetup();
  s.engine.snapshot = async () => { replaceClipA(s); return null; };
  assert.strictEqual(await s.x.saveFrame(), false);
  assert.deepStrictEqual(s.log.toasts, ['Save cancelled: the frame changed']);
  s.engine.snapshot = async () => { replaceClipA(s); s.life.abort(); return null; };
  assert.strictEqual(await s.x.saveFrame(), false);
  assert.deepStrictEqual(s.log.toasts, ['Save cancelled: the frame changed'], 'the end first: no toast');
  assert.strictEqual(s.posts.length, 0);
});

test('capture ticket: an export grab keeps the clip it named, or the clip on screen, from when it arrived', async () => {
  const s = exportSetup({ context: (id) => ({ clipId: id || clock, frame: 0, t: 0, fps: 25 }) });
  let clock = 'clipA';
  let showFirst;
  s.engine.showFrame = (_id, k) => (k === 1 ? new Promise((r) => { showFirst = () => r(k); }) : k);
  s.engine.snapshot = async (id) => new Uint8Array([id === 'clipB' ? 66 : 65]);
  s.x.exportGrab(1, 1);
  s.x.exportGrab(2, 2);
  s.x.exportGrab(3, 2, 'clipB');
  await tick();
  s.setTiles(['clipB']);
  clock = 'clipB';
  s.x.syncClips();
  s.setTiles(['clipA', 'clipB']);
  s.x.syncClips();
  s.setTiles(['clipA']);
  s.x.syncClips();
  s.setTiles(['clipA', 'clipB']);
  s.x.syncClips();
  showFirst();
  await s.x.idle();
  assert.deepStrictEqual(s.posts.map((m) => [m.id, m.error ?? [...m.data]]), [
    [1, Ui.STALE_GRAB], [2, Ui.STALE_GRAB], [3, Ui.STALE_GRAB],
  ], 'clipA was replaced and clipB removed and re-added while the grabs waited: one error each, no other clip\'s bytes');
});

test('capture: copyTimestamp and copyLink', () => {
  const { x, log, ctx, posts } = exportSetup();
  ctx.t = 75.5;
  x.copyTimestamp();
  assert.deepStrictEqual(posts.at(-1), { type: 'copyText', text: '1:15.500' });
  assert.strictEqual(log.toasts.at(-1), 'Timestamp copied');
  assert.strictEqual(Ui.fmtStamp(0.0004), '0:00.000');
  assert.strictEqual(Ui.fmtStamp(3723.0456), '1:02:03.046');
  x.copyLink();
  assert.deepStrictEqual(posts.at(-1), { type: 'copyLink', frame: 42, t: 1.66 });
  const noFps = exportSetup({ context: () => ({ clipId: 'clipA', frame: 3, t: 0.123456 }) });
  noFps.x.copyLink();
  assert.deepStrictEqual(noFps.posts[0], { type: 'copyLink', frame: 4, t: 0.1235 });
  const none = exportSetup({ context: () => null });
  assert.strictEqual(none.x.copyTimestamp(), false);
  assert.strictEqual(none.x.copyLink(), false);
});

test('capture: exportAb kinds, empty range, refused clip, the host\'s abQuery', () => {
  const { x, log, range, platform, posts } = exportSetup();
  assert.strictEqual(x.exportAb('exportRange'), true);
  assert.deepStrictEqual(posts.at(-1), { type: 'exportRange', range: { a: 1, b: 5 } });
  assert.strictEqual(x.exportAb('ffmpegRange'), false);
  assert.strictEqual(log.toasts.at(-1), 'Set an A–B range first (A, B)');
  range.clipRange = { a: 0, b: 1, native: true };
  assert.strictEqual(x.exportAb('clipRange'), false);
  assert.deepStrictEqual(log.refused, [range.clipRange]);
  platform.fire({ type: 'abQuery', then: 'ffmpegRange' });
  assert.deepStrictEqual(posts.at(-1), { type: 'ffmpegRange', range: null }, 'the host asked: an empty range still goes back');
  range.clipRange = { a: 0, b: 1 };
  platform.fire({ type: 'abQuery', then: 'clipRange' });
  assert.strictEqual(posts.at(-1).type, 'clipRange');
});

test('capture: the VS Code platform decodes abQuery, exportGrab and exportEnd for it', () => {
  const sent = [];
  const events = [];
  const platform = new Session.VsCodePagePlatform({ port: { post: (m) => sent.push(m) }, timers: { setTimeout, clearTimeout } });
  platform.subscribe((e) => events.push(e));
  assert.strictEqual(platform.receive({ type: 'abQuery', then: 'clip' }), true);
  assert.strictEqual(platform.receive({ type: 'abQuery', then: 'ffmpeg' }), true);
  assert.strictEqual(platform.receive({ type: 'abQuery' }), true);
  assert.strictEqual(platform.receive({ type: 'exportGrab', id: 3, frame: 7 }), true);
  assert.strictEqual(platform.receive({ type: 'exportGrab', id: 4, frame: 8, clipId: 'b' }), true);
  assert.strictEqual(platform.receive({ type: 'exportGrab', id: 'x', frame: 8 }), true, 'a malformed grab is taken and dropped');
  assert.strictEqual(platform.receive({ type: 'exportEnd' }), true);
  assert.deepStrictEqual(events, [
    { type: 'abQuery', then: 'clipRange' }, { type: 'abQuery', then: 'ffmpegRange' }, { type: 'abQuery', then: 'exportRange' },
    { type: 'exportGrab', id: 3, frame: 7, clipId: null }, { type: 'exportGrab', id: 4, frame: 8, clipId: 'b' },
  ]);
  platform.files.answerFrame({ id: 3, frame: 7, error: 'x' });
  platform.files.copyLink(null);
  platform.files.saveShownFrame('b');
  assert.deepStrictEqual(sent, [
    { type: 'exportFrame', id: 3, frame: 7, error: 'x' }, { type: 'copyLink' }, { type: 'saveFrame', clipId: 'b' },
  ]);
  assert.strictEqual(platform.clipboard, null, 'no window: no clipboard');
  platform.dispose();
});

test('capture: a malformed abQuery still asks for the A-B export range, never throws or names a non-kind', () => {
  const events = [];
  const platform = new Session.VsCodePagePlatform({ port: { post() {} }, timers: { setTimeout, clearTimeout } });
  platform.subscribe((e) => events.push(e));
  for (const then of [{ toString: null }, 'constructor', '__proto__', 'toString', 3, null]) {
    assert.strictEqual(platform.receive({ type: 'abQuery', then }), true);
  }
  assert.deepStrictEqual(events.map((e) => e.then), Array(6).fill('exportRange'));
  platform.dispose();
});

test('capture: the VS Code platform reports an image clipboard only where the window has one', () => {
  const timers = { setTimeout, clearTimeout };
  const win = (extra) => ({ addEventListener() {}, removeEventListener() {}, ...extra });
  class ClipboardItem {}
  const full = new Session.VsCodePagePlatform({
    port: { post() {} }, timers, win: win({ ClipboardItem, Blob, navigator: { clipboard: { write: async () => {} } } }),
  });
  assert.ok(full.clipboard, 'navigator.clipboard.write and ClipboardItem: a clipboard');
  for (const [why, w] of [
    ['no navigator.clipboard', win({ ClipboardItem, navigator: {} })],
    ['no ClipboardItem', win({ navigator: { clipboard: { write: async () => {} } } })],
    ['no write()', win({ ClipboardItem, navigator: { clipboard: {} } })],
  ]) {
    const p = new Session.VsCodePagePlatform({ port: { post() {} }, timers, win: w });
    assert.strictEqual(p.clipboard, null, `${why}: no clipboard port, so Copy saves at once`);
    p.dispose();
  }
  full.dispose();
});

test('A-B marks: captureAbMark takes each tile\'s own picture time; compareClipRanges falls back to the offsets', () => {
  const mk = (shownRel, markRel, synthetic = false) => ({ shownRel, markRel, synthetic, fps: 25 });
  const cap = Session.captureAbMark({
    clockId: 'A',
    tiles: [
      { clipId: 'A', offset: 0, fps: 25, mark: mk(1.0, 0.96) },
      { clipId: 'B', offset: 0.08, fps: 25, mark: mk(1.08, 1.08) },
      { clipId: 'C', offset: 0, fps: 25, mark: mk(1.08, 1.08) },
      { clipId: 'D', offset: 0, fps: 25, mark: null },
    ],
  });
  assert.strictEqual(cap.t, 1.0);
  assert.strictEqual(cap.pts, 0.96, 'the clock\'s own picture time is the mark');
  assert.strictEqual(cap.synthetic, false);
  assert.deepStrictEqual(cap.tiles, { A: { rel: 0.96, synthetic: false }, B: { rel: 1.08, synthetic: false }, C: null, D: null });
  assert.strictEqual(Session.captureAbMark({ clockId: 'A', tiles: [{ clipId: 'A', offset: 0, fps: 25, mark: null }] }), null);
  const off = Session.captureAbMark({ clockId: 'B', tiles: [{ clipId: 'B', offset: 0.5, fps: 25, mark: mk(2, 2, true) }] });
  assert.deepStrictEqual([off.t, off.pts, off.synthetic], [1.5, 1.5, true]);
  const ranges = Session.compareClipRanges({
    a: 1.6, b: 2.76, clockId: 'A',
    tiles: [
      { clipId: 'A', offset: 0, fps: 25, atA: { rel: 1.6, synthetic: false }, atB: { rel: 2.76, synthetic: false } },
      { clipId: 'B', offset: 0.08, fps: 25 },
      { clipId: 'C', offset: 0, fps: 25, synthetic: true, atA: { rel: 1.6, synthetic: false }, atB: null },
    ],
  });
  assert.deepStrictEqual(ranges, [
    { clipId: 'A', range: { a: 1.6, b: 2.76, early: 0 } },
    { clipId: 'B', range: { a: 1.6 + 0.08, b: 2.76 + 0.08, early: 0.02 } },
    { clipId: 'C', range: { a: 1.6, b: 2.76, early: 0.02, native: true } },
  ]);
  const syn = Session.compareClipRanges({ a: 0, b: 1, synthetic: true, clockId: 'A', tiles: [{ clipId: 'A', offset: 0, fps: 25 }] });
  assert.deepStrictEqual(syn, [{ clipId: 'A', range: { a: 0, b: 1, early: 0, native: true } }]);
});

test('capture: Compare sends one clip range per tile (no page-side refusal: the host weighs every tile)', () => {
  const ranges = [{ clipId: 'clipB', range: { a: 0.08, b: 1.08, early: 0.02, native: true } }, { clipId: 'clipA', range: { a: 0, b: 1, early: 0 } }];
  let give = ranges;
  const { x, log, ctx, posts } = exportSetup({ clipRanges: () => give });
  assert.strictEqual(x.exportAb('clipRange'), true);
  const m = posts.at(-1);
  assert.strictEqual(m.type, 'clipRange');
  assert.deepStrictEqual(m.ranges, ranges);
  assert.deepStrictEqual(m.range, ranges.find((r) => r.clipId === ctx.clipId).range, 'range: the clock tile\'s');
  assert.deepStrictEqual(log.refused, [], 'one synthetic tile does not refuse the export');
  give = null;
  assert.strictEqual(x.exportAb('clipRange'), true);
  assert.deepStrictEqual(posts.at(-1), { type: 'clipRange', range: { a: 0.1, b: 2 } });
  assert.strictEqual(x.exportAb('exportRange'), true, 'the frame export never reads the clip ranges');
  assert.strictEqual(posts.at(-1).ranges, undefined);
});

test('capture: exportGrab shows each frame in order and answers exportFrame; errors are answered', async () => {
  const { x, log, engine, png, platform, posts } = exportSetup();
  const order = [];
  engine.showFrame = async (_id, k) => { order.push(k); return k === 7 ? 8 : k; };
  platform.fire({ type: 'exportGrab', id: 1, frame: 3, clipId: null });
  platform.fire({ type: 'exportGrab', id: 1, frame: 7, clipId: null });
  await x.idle();
  assert.deepStrictEqual(order, [3, 7]);
  assert.deepStrictEqual(posts.map((m) => [m.type, m.id, m.frame]), [['exportFrame', 1, 3], ['exportFrame', 1, 8]]);
  assert.deepStrictEqual([...posts[0].data], [...png]);
  assert.ok(log.pauses >= 2);
  assert.deepStrictEqual(log.before, ['export', 'export']);
  engine.showFrame = async () => null;
  x.exportGrab(2, 4);
  await x.idle();
  assert.deepStrictEqual(posts.at(-1), { type: 'exportFrame', id: 2, frame: 4, error: 'frame 5 did not show' });
  engine.showFrame = async (_id, k) => k;
  engine.snapshot = async () => null;
  x.exportGrab(3, 1);
  await x.idle();
  assert.strictEqual(posts.at(-1).error, 'no picture');
  const noShow = exportSetup({ engine: { snapshot: engine.snapshot, showFrame: null } });
  noShow.x.exportGrab(4, 1);
  await noShow.x.idle();
  assert.strictEqual(noShow.posts.at(-1).error, 'cannot show frames');
});

test('capture: a grab names its clip; a clip the tab no longer shows, or one replaced meanwhile, answers an error', async () => {
  const { x, engine, posts, setTiles, ctx } = exportSetup({
    context: (id) => ({ ...ctxOf(id) }),
  });
  function ctxOf(id) { return { clipId: id || 'clipA', frame: 0, t: 0, fps: 25 }; }
  const shown = [];
  engine.showFrame = async (id, k) => { shown.push(id); return k; };
  engine.snapshot = async (id) => new Uint8Array([id === 'clipB' ? 66 : 65]);
  x.exportGrab(1, 2, 'clipB');
  await x.idle();
  assert.deepStrictEqual(shown, ['clipB'], 'the named tile is shown, not the clock tile');
  assert.deepStrictEqual([...posts.at(-1).data], [66]);
  x.exportGrab(2, 2, 'clipZ');
  await x.idle();
  assert.deepStrictEqual(posts.at(-1), { type: 'exportFrame', id: 2, frame: 2, error: Ui.STALE_GRAB }, 'not in the tab: no other clip\'s picture');
  engine.showFrame = async (id, k) => { setTiles(['clipA', 'clipC']); return k; };
  x.exportGrab(3, 2, 'clipB');
  await x.idle();
  assert.deepStrictEqual(posts.at(-1), { type: 'exportFrame', id: 3, frame: 2, error: Ui.STALE_GRAB }, 'replaced while it showed');
  assert.strictEqual(ctx.clipId, 'clipA');
});

test('capture: a frame that never shows times out after 20 s; cancel and the mount end abort quietly', async () => {
  const { x, engine, timers, platform, posts, life } = exportSetup();
  engine.showFrame = () => new Promise(() => {});
  x.exportGrab(1, 5);
  await tick();
  const timeout = timers.filter(Boolean).find((t) => t.ms === Ui.EXPORT_FRAME_TIMEOUT_MS);
  assert.ok(timeout, '20 s timer armed on the page timers');
  timeout.fn();
  await x.idle();
  assert.deepStrictEqual(posts, [{ type: 'exportFrame', id: 1, frame: 5, error: 'frame 6 did not show' }]);
  let seen = null;
  engine.showFrame = (_id, _k, { signal }) => { seen = signal; return new Promise(() => {}); };
  x.exportGrab(2, 6);
  await tick();
  x.cancelExport();
  await x.idle();
  assert.strictEqual(seen.aborted, true, 'the engine saw the abort');
  assert.strictEqual(posts.length, 1);
  engine.showFrame = async (_id, k) => k;
  x.exportGrab(3, 2);
  await x.idle();
  assert.strictEqual(posts.at(-1).id, 3);
  engine.showFrame = () => new Promise(() => {});
  x.exportGrab(4, 3);
  await tick();
  life.abort();
  await x.idle();
  assert.strictEqual(posts.length, 2, 'the mount end answers nothing');
  assert.strictEqual(timers.filter(Boolean).filter((t) => t.ms === Ui.EXPORT_FRAME_TIMEOUT_MS).length, 0, 'no timer left');
  platform.fire({ type: 'exportGrab', id: 5, frame: 1, clipId: null });
  platform.fire({ type: 'abQuery', then: 'exportRange' });
  await x.idle();
  assert.strictEqual(posts.length, 2, 'the host\'s questions after the end reach nobody');
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; console.error(e); process.exit(1); }
  }
  finish(`page_tools_test: ${count} tests ok (${Date.now() - T0} ms)`);
})();
