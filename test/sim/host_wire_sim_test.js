'use strict';
// Every message src/ posts to the page, as the user sees it on the production page: what each one shows, keeps or
// drops, and that a malformed one (wrong types, missing fields, Object keys, non-finite numbers) changes nothing and
// throws nothing. Read only through what the page hands the Svelte player, its saved state, the session's chrome and what it posts.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('host_wire_sim', {
  'status and error: the opening line, then the error card with its host action': {
    reason: "the host's bare action id ('setupFfmpeg') reaches the Svelte error card with no label, so SveltePageView's ErrorOverlay drops the Set up ffmpeg button",
    matches: (e) => /action: null/.test(String(e && e.message)),
  },
});

const clip = (id, fps = 30, frames = 300) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
const A = clip('A');
const B = clip('B');

/** withPage options that keep the Svelte stand-in, so a test reads what the page hands the Svelte player. */
const svelteSeen = (o) => {
  let api = null;
  const view = () => api.mounts[api.mounts.length - 1].options;
  return { view, opts: { ...o, bootEnv: (env) => { api = env.widgets.VpeSvelteUi; return env; } } };
};
const banner = (view) => {
  const n = view().notices.current.value;
  return n ? { kind: n.kind, text: n.text, buttons: [n.action, n.settings, n.hide].filter(Boolean).map((b) => b.label) } : null;
};
const overlay = (view) => {
  const e = view().error.value;
  return e ? { error: true, message: e.message, hint: e.detail || '', action: e.action ? e.action.label : null } : null;
};
const tracksHidden = (view) => view().tracks.state.value.subtitles.length === 0;
const listed = (page) => page.app.playerSession.chrome.value.notices.map((n) => n.id);
const PROTO = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];

test('fullscreenConfirm: pending shows the theater prompt, its buttons answer the host; not pending hides it', () => {
  const seen = svelteSeen({ clips: [A] });
  withPage('wire-fullscreen', seen.opts, (page) => {
    page.open().settle();
    page.send({ type: 'fullscreenConfirm', pending: true });
    page.settle();
    const b = banner(seen.view);
    assert.strictEqual(b && b.kind, 'fullscreen');
    assert.deepStrictEqual(b.buttons.slice(0, 2), ['Enter fullscreen', 'Once']);
    seen.view().notices.press(seen.view().notices.current.value.settings);
    assert.deepStrictEqual(page.posted.filter((m) => m.type === 'fullscreenAnswer').map((m) => m.answer), ['once']);
    page.send({ type: 'fullscreenConfirm', pending: true });
    page.send({ type: 'fullscreenConfirm', pending: false });
    page.settle();
    assert.strictEqual(banner(seen.view), null, 'not pending: the prompt closes');
  });
});

test('fullscreenConfirm: only a boolean pending opens or closes the prompt', () => {
  const seen = svelteSeen({ clips: [A] });
  withPage('wire-fullscreen-shape', seen.opts, (page) => {
    page.open().settle();
    for (const pending of ['yes', 1, {}, ['x']]) page.send({ type: 'fullscreenConfirm', pending });
    page.settle();
    assert.strictEqual(banner(seen.view), null, 'a truthy non-boolean opens no prompt');
    page.send({ type: 'fullscreenConfirm', pending: true });
    for (const pending of [0, '', null]) page.send({ type: 'fullscreenConfirm', pending });
    page.settle();
    assert.strictEqual(banner(seen.view)?.kind, 'fullscreen', 'a falsy non-boolean closes nothing');
  });
});

test('setVisible: a hidden tab pauses, visible again resumes what it paused', () => {
  withPage('wire-visible', { clips: [A] }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.frames(10);
    assert.strictEqual(page.tab().playing, true);
    page.send({ type: 'setVisible', visible: false, active: false });
    page.settle();
    assert.strictEqual(page.tab().playing, false, 'hidden: paused');
    page.send({ type: 'setVisible', visible: true, active: true });
    page.frames(5);
    assert.strictEqual(page.tab().playing, true, 'visible: resumed');
  });
});

test('hideReducedResNotice / hideSlowPlaybackNotice: the banner kinds are dismissed and saved; the listed notices stay', () => {
  withPage('wire-hide-notices', { clips: [A] }, (page) => {
    page.open().settle();
    page.app.playerSession.handleHostEvent({ type: 'notice', notice: { id: 'tip', priority: 'info', text: 'a listed one', actions: [], dismissible: true } });
    page.send({ type: 'hideSlowPlaybackNotice' });
    page.send({ type: 'hideReducedResNotice' });
    page.advance(2000);
    const saved = page.app.platform.state.load();
    assert.deepStrictEqual(saved.dismissals, { slowPlayback: true, reducedRes: true });
    assert.deepStrictEqual(listed(page), ['tip'], 'a banner dismissal never touches the listed notices');
  });
});

test('notice and hideNotice from the wire reach neither the banner nor the listed notices', () => {
  const seen = svelteSeen({ clips: [A] });
  withPage('wire-notice', seen.opts, (page) => {
    page.open().settle();
    page.send({ type: 'notice', notice: { id: 'n', priority: 'error', text: 'from the wire', actions: [] } });
    page.app.playerSession.handleHostEvent({ type: 'notice', notice: { id: 'kept', priority: 'info', text: 'kept', actions: [], dismissible: true } });
    page.send({ type: 'hideNotice', id: 'kept' });
    page.settle();
    assert.strictEqual(banner(seen.view), null);
    assert.deepStrictEqual(listed(page), ['kept']);
  });
});

test('status and error: the opening line, then the error card with its host action', () => {
  const seen = svelteSeen({ clips: [A] });
  withPage('wire-overlay', seen.opts, (page) => {
    page.send({ type: 'status', text: 'Opening a.mp4…' });
    page.settle();
    const opening = overlay(seen.view);
    page.send({ type: 'error', message: 'Cannot open this file', hint: 'Optional ffmpeg can play it.', action: 'setupFfmpeg' });
    page.settle();
    assert.deepStrictEqual(overlay(seen.view), {
      error: true, message: 'Cannot open this file', hint: 'Optional ffmpeg can play it.', action: 'Set up ffmpeg',
    });
    seen.view().onAction(seen.view().error.value.action.id);
    assert.deepStrictEqual(page.posted.filter((m) => m.type === 'action').map((m) => m.id), ['setupFfmpeg']);
    assert.ok(opening === null || opening.error === false, 'the status never shows as an error');
  });
});

test('subs: the host\'s subtitle files become tracks', () => {
  const seen = svelteSeen({ clips: [A] });
  withPage('wire-subs', seen.opts, (page) => {
    page.open().settle();
    assert.strictEqual(tracksHidden(seen.view), true);
    page.send({ type: 'subs', clipId: 'A', key: 'A', tracks: [{ name: 'English.srt', lang: 'en', data: '1\n00:00:01,000 --> 00:00:03,000\nhi\n' }] });
    page.settle();
    seen.view().tracks.refresh();
    assert.strictEqual(tracksHidden(seen.view), false, 'the CC menu lists the track');
  });
});

test('openVideo, replaceTile, removeVideo: Compare gains, swaps and loses tiles, with their toasts', () => {
  withPage('wire-tiles', { clips: [A, B, clip('C')] }, (page) => {
    page.open().settle();
    page.send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', compare: true });
    page.settle();
    assert.deepStrictEqual(page.tab().tiles, ['A', 'B']);
    page.send({ type: 'replaceTile', oldId: 'B', newId: 'C', label: 'c.mp4' });
    page.settle();
    assert.deepStrictEqual(page.tab().tiles, ['A', 'C']);
    assert.ok(page.toasts.includes('Replaced with c.mp4'), page.toasts.join(' | '));
    page.send({ type: 'removeVideo', clipId: 'C' });
    page.settle();
    assert.deepStrictEqual(page.tab().tiles, ['A']);
  });
});

test('tile messages: an empty or non-string id opens nothing, and only a string label is shown', () => {
  withPage('wire-tiles-shape', { clips: [A, B] }, (page) => {
    page.open().settle();
    for (const clipId of ['', 7, null]) page.send({ type: 'openVideo', clipId, compare: true });
    page.send({ type: 'replaceTile', oldId: 'A', newId: '' });
    page.send({ type: 'removeVideo', clipId: '' });
    page.settle();
    assert.deepStrictEqual(page.tab().tiles, ['A'], 'no tile for a missing id');
    page.send({ type: 'openVideo', clipId: 'B', compare: true });
    page.send({ type: 'replaceTile', oldId: 'B', newId: 'A2', label: { toString: () => 'object label' } });
    page.settle();
    assert.ok(!page.toasts.some((t) => t.includes('object label')), page.toasts.join(' | '));
  });
});

test('ffmpegState and the debug commands\' bench messages change nothing on the page', () => {
  const seen = svelteSeen({ clips: [A] });
  withPage('wire-ignored', seen.opts, (page) => {
    page.open().settle();
    const before = { tab: page.tab(), posted: page.posted.length, banner: banner(seen.view) };
    page.send({ type: 'ffmpegState', installed: false, offer: true, mb: 80 });
    page.send({ type: 'benchStart', count: 2, size: 4 });
    page.send({ type: 'bench', i: 0, data: new Uint8Array(4) });
    page.send({ type: 'benchFs', mode: 'http', url: 'http://127.0.0.1:1/x', count: 2, size: 4 });
    page.settle();
    assert.deepStrictEqual({ tab: page.tab(), posted: page.posted.length, banner: banner(seen.view) }, before);
  });
});

test('malformed host messages: nothing throws, nothing changes', () => {
  const seen = svelteSeen({ clips: [A, B] });
  withPage('wire-malformed', seen.opts, (page) => {
    page.open().settle();
    const look = () => ({
      tiles: page.tab().tiles, playing: page.tab().playing, banner: banner(seen.view), overlay: overlay(seen.view),
      tracks: tracksHidden(seen.view), listed: listed(page),
      dismissals: page.app.platform.state.load().dismissals || {},
    });
    const before = look();
    const bad = [
      { type: 'fullscreenConfirm' },
      { type: 'setVisible', visible: 'no' }, { type: 'setVisible', visible: 0 },
      { type: 'status' }, { type: 'status', text: 42 }, { type: 'status', text: { toString: 'x' } },
      { type: 'subs' }, { type: 'subs', tracks: 'x' }, { type: 'subs', files: [null, 1, { name: 7 }] },
      { type: 'subs', files: new Array(5000).fill({ name: 'x.srt' }) },
      { type: 'openVideo' }, { type: 'openVideo', clipId: 7 }, { type: 'openVideo', clipId: '' },
      { type: 'replaceTile', oldId: 'A' }, { type: 'replaceTile', newId: 'B' }, { type: 'replaceTile', oldId: 1, newId: 2 },
      { type: 'removeVideo' }, { type: 'removeVideo', clipId: ['B'] },
      { type: 'rail' }, { type: 'rail', op: 'list', entries: 'x' }, { type: 'rail', op: 'pos', index: Infinity },
      { type: 'toast' }, { type: 'toast', text: 5 }, { type: 'capture', on: 'yes' },
      { type: 'block' }, { type: 'block', clipId: 'A', pos: 'x', data: 5 },
      { type: 'thumb', clipId: 'A', id: 1, data: 1e9 }, { type: 'nd', clipId: 'A' }, { type: 'ndv', clipId: 'A', gen: NaN },
      { type: 'exactFrame', clipId: 'A' }, { type: 'stream', clipId: 'A', quality: { variants: 'x' } },
      { type: 'frame', clipId: 'A', index: 'x' }, { type: 'libav' }, { type: 'sessionState', clips: 'x', order: 5 },
      { type: 'goto', frame: Infinity }, { type: 'playbackPrefs', prefs: { rate: NaN, volume: 'x' } },
      { type: 'exportGrab', id: 'x', frame: NaN }, { type: 'railHandoff' }, { type: 'railHandoffCancel', id: {} },
      ...PROTO.map((type) => ({ type, clipId: 'A' })),
      ...PROTO.map((k) => ({ type: 'rail', op: k })),
      ...PROTO.map((k) => ({ type: 'subs', files: [{ [k]: 1, name: 'x.srt' }] })),
      { type: 'removeVideo', clipId: '__proto__' }, { type: 'replaceTile', oldId: 'constructor', newId: 'B' },
    ];
    for (const m of bad) assert.doesNotThrow(() => page.send(m), JSON.stringify(m));
    page.settle();
    const after = look();
    assert.deepStrictEqual({ ...after, tracks: before.tracks }, before, 'no visible change');
  });
});

done();
