'use strict';
// node test/run.js unit --grep notice_owner: the tab's notices end to end on the production page markup
// (src/unified-html.js) with the real view (media/player-ui.js), page session and banner (media/ui/NoticeBanner.tsx).
// Read only through what the user and the host see: the banner's kind, text and buttons, the live region, the
// messages posted to the host, the saved page state and the session's chrome signal.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('notice owner: all tests ran'));
const { transport } = require('../../media/dist/playback-core');
const Session = require('../../media/dist/session-core');
const { createDom, Element, Node } = require('./fake-dom');
const { watchTeardown } = require('../lib/teardown');
const { unifiedHtml } = require('../../src/unified-html');
const S = require('../../media/player-state');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { widgets } = require('./unified-page-fixture');

const LOSSY = { nativeLossy: true, video: { width: 1280, height: 720, sourceWidth: 3840, sourceHeight: 2160 } };

function page(t, o = {}) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $ } = dom;
  win.Event = dom.FakeEvent;
  const globals = {
    document: doc, window: win, Element, HTMLElement: Element, Node,
    innerWidth: win.innerWidth, innerHeight: win.innerHeight,
    matchMedia: win.matchMedia.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  };
  const previous = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const ends = [];
  t.after(() => {
    try { for (const end of ends.reverse()) end(); } finally {
      for (const k of Object.keys(globals)) {
        if (previous[k]) Object.defineProperty(globalThis, k, previous[k]);
        else delete globalThis[k];
      }
    }
  });
  Object.assign(globalThis, globals);
  const watch = watchTeardown(dom);
  const picture = { info: o.picture || LOSSY };
  const engine = { ...createFakeEngine(), draw() {}, thumbnail() {}, pictureInfo: () => picture.info };
  const host = createFakeHost({ clips: engine.clips });
  const platform = createFakePlatform({ saved: o.saved || {} });
  const session = createPageSession({ host, engine, win });
  ends.push(() => session.dispose());
  const view = VpePlayerUi.mountDesktop({
    transport, doc, win, stateApi: S, engine, host, widgets: widgets(), session, platform,
    initial: S.createWorkspaceState({ tiles: ['clip-0'] }), prefs: { muted: false }, tickMs: 0,
  });
  ends.push(() => view.dispose());
  const ui = () => view.mounted.api;
  const fromHost = (m) => VpePlayerUi.routeHostMessage(m, { platform: ui().parts.platform, session, view: ui() });
  host.connect(fromHost);
  ui().render();
  const banner = () => ($('notice').hidden ? null : {
    kind: $('notice').dataset.kind,
    text: $('noticeText').textContent,
    buttons: ['noticeAction', 'noticeSettings', 'noticeHide'].filter((id) => !$(id).hidden).map((id) => $(id).textContent),
  });
  const runTimers = (ms) => {
    for (let i = 0; i < dom.timers.length; i++) {
      const x = dom.timers[i];
      if (x && x.ms === ms) { dom.timers[i] = null; x.fn(); }
    }
  };
  const live = () => { runTimers(50); return $('live').textContent; };
  const posted = (type) => host.log.filter((m) => m.type === type);
  const dismissals = () => platform.state.load().dismissals || {};
  const key = (k, mods = {}) => doc.body.fire('keydown', { key: k, ...mods });
  const listed = () => session.chrome.value.notices.map((n) => `${n.priority} ${n.id}`);
  return {
    ...dom, view, ui, host, session, platform, picture, watch, fromHost, banner, live, posted, dismissals, key,
    listed, runTimers, notices: () => ui().parts.notices,
  };
}

const close = (p) => p.$('noticeClose').click();

test('banner: ranked by kind; a lower one waits, a higher one preempts, an equal one replaces; × shows the best waiting', (t) => {
  const p = page(t);
  p.key('w');
  assert.equal(p.banner().kind, 'reducedRes', 'W offers the full-resolution picture first');
  const reduced = p.banner().text;
  assert.match(reduced, /^Playing at 1280×720/);
  assert.deepEqual(p.banner().buttons, ['Use full resolution (this tab)', 'Settings', "Don't show again"]);
  const heard = p.live();
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  assert.equal(p.banner().text, reduced, 'slow playback ranks lower: it waits');
  assert.equal(p.live(), heard, 'and is not read out yet');
  p.notices().showClipRefusal({});
  assert.equal(p.banner().kind, 'clipRefusal', 'a refusal ranks higher: it preempts');
  assert.match(p.live(), /^This ffmpeg cannot report/);
  p.ui().onDecoderEnded({ natural: false, stopped: true });
  assert.equal(p.banner().kind, 'error', 'the same rank: the newer one replaces');
  assert.match(p.banner().text, /^Playback stopped at /);
  assert.deepEqual(p.banner().buttons, ['Retry']);
  close(p);
  assert.equal(p.banner().kind, 'clipRefusal', 'the replaced one comes back first: the highest waiting rank');
  close(p);
  assert.equal(p.banner().text, reduced, 'then the preempted one');
  assert.deepEqual(p.dismissals(), {}, 'preemption and refusals store nothing');
  close(p);
  assert.deepEqual(p.dismissals(), { reducedRes: true }, '× on the offer is remembered');
  assert.equal(p.banner().kind, 'slowPlayback', 'the lowest last');
  assert.match(p.live(), /every frame is shown/);
  close(p);
  assert.equal(p.banner(), null);
  assert.deepEqual(p.dismissals(), { reducedRes: true, slowPlayback: true });
  assert.equal(p.$('stage').classList.contains('notice-open'), false);
});

test('banner: a waiting notice whose kind is dismissed or no longer applies is dropped, the next one shows', (t) => {
  const p = page(t);
  p.key('w');
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  p.picture.info = { nativeLossy: false, transcoded: false, streaming: false, video: null };
  p.ui().render();
  assert.equal(p.banner().kind, 'slowPlayback', 'full resolution now: the offer goes and the waiting one shows');
  p.notices().showClipRefusal({});
  p.fromHost({ type: 'hideSlowPlaybackNotice' });
  assert.equal(p.banner().kind, 'clipRefusal');
  close(p);
  assert.equal(p.banner(), null, 'slow playback was turned off meanwhile: it never comes back');
  const q = page(t, { picture: { nativeLossy: false, transcoded: true, streaming: false, video: null } });
  q.ui().render();
  q.fromHost({ type: 'slowPlayback', variant: 'every' });
  assert.equal(q.banner(), null, 'never during Live transcode');
});

test('banner buttons: host actions, Retry, the fullscreen answers; Esc and × give focus back to Play', (t) => {
  const p = page(t);
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  p.$('noticeSettings').click();
  assert.deepEqual(p.posted('action').pop(), { type: 'action', id: 'whenSlowSettings' });
  assert.equal(p.banner().kind, 'slowPlayback', 'Settings keeps it open');
  p.$('noticeAction').click();
  assert.deepEqual(p.posted('action').pop(), { type: 'action', id: 'whenSlow', value: 'skip' });
  assert.equal(p.banner(), null, 'the action closes it');
  assert.deepEqual(p.dismissals(), {}, 'an action is not a dismissal');
  p.fromHost({ type: 'slowPlayback', variant: 'skip' });
  assert.equal(p.banner(), null, 'once per page');

  p.fromHost({ type: 'fullscreenConfirm', pending: true });
  assert.equal(p.banner().kind, 'fullscreen');
  assert.deepEqual(p.banner().buttons, ['Enter fullscreen', 'Once']);
  p.$('noticeSettings').click();
  assert.deepEqual(p.posted('fullscreenAnswer'), [{ type: 'fullscreenAnswer', answer: 'once' }]);
  p.fromHost({ type: 'fullscreenConfirm', pending: true });
  p.$('noticeClose').focus();
  close(p);
  assert.deepEqual(p.posted('fullscreenAnswer').pop(), { type: 'fullscreenAnswer', answer: 'cancel' }, '× says no');
  assert.equal(p.doc.activeElement, p.$('play'), 'focus was inside: back to Play');
  p.fromHost({ type: 'fullscreenConfirm', pending: true });
  p.fromHost({ type: 'fullscreenConfirm', pending: false });
  assert.equal(p.banner(), null, 'answered elsewhere: it goes without an answer');
  assert.equal(p.posted('fullscreenAnswer').length, 2);

  p.ui().onDecoderEnded({ natural: false, stopped: true });
  p.doc.body.focus();
  p.key('Escape');
  assert.equal(p.banner(), null, 'Esc closes it');
  assert.equal(p.doc.activeElement, p.$('play'), 'and always gives focus to Play');
  p.ui().dispatch('seek', 30);
  p.ui().onDecoderEnded({ natural: false, stopped: true });
  p.ui().dispatch('seek', 5);
  const at = () => [p.session.transport.peek().frame, p.session.transport.peek().playing];
  assert.deepEqual(at(), [5, false], 'stopped, and moved away meanwhile');
  p.$('noticeAction').click();
  assert.equal(p.banner(), null, 'Retry closes it');
  assert.deepEqual(at(), [30, true], 'and plays on from where it stopped');
});

test('listed notices: by priority then age, replaced in place, × only when dismissible, actions to the host', (t) => {
  const p = page(t);
  const n = (id, priority, extra = {}) => ({ type: 'notice', notice: { id, priority, text: id, actions: [{ id: 'go', label: 'Go' }], ...extra } });
  p.session.receive(n('tip', 'info'));
  p.session.receive(n('slow', 'warning', { dismissible: false }));
  p.session.receive(n('tip2', 'info'));
  p.session.receive(n('odd', 'loud'));
  assert.deepEqual(p.listed(), ['warning slow', 'info tip', 'info tip2', 'info odd'], 'an unknown priority is info');
  p.session.receive(n('tip', 'error', { text: 'now an error' }));
  assert.deepEqual(p.listed(), ['error tip', 'warning slow', 'info tip2', 'info odd']);
  p.session.receive(n('tip', 'info', { text: 'back' }));
  assert.deepEqual(p.listed(), ['warning slow', 'info tip', 'info tip2', 'info odd'], 'a replaced one keeps its age');
  p.session.execute({ type: 'dismissNotice', id: 'slow' });
  assert.deepEqual(p.listed()[0], 'warning slow', 'not dismissible');
  p.session.execute({ type: 'noticeAction', id: 'slow', actionId: 'go' });
  assert.deepEqual(p.posted('action').pop(), { type: 'action', id: 'go', noticeId: 'slow' });
  p.session.execute({ type: 'noticeAction', id: 'slow', actionId: 'go' });
  assert.equal(p.posted('action').length, 1, 'gone: a second press posts nothing');
  p.session.execute({ type: 'dismissNotice', id: 'tip' });
  p.session.receive({ type: 'hideNotice', id: 'odd' });
  p.session.execute({ type: 'dismissNotice', id: 'nobody' });
  assert.deepEqual(p.listed(), ['info tip2']);
  p.session.receive(n('tip', 'info', { text: 'again' }));
  assert.deepEqual(p.listed(), ['info tip2', 'info tip'], 'raised again after its dismissal: the newest of its rank');
  p.session.handlePlaybackEvent({ type: 'error', clipId: 'clip-0', message: 'Cannot decode' });
  p.session.handlePlaybackEvent({ type: 'error', clipId: 'nope', message: 'not a tile' });
  assert.deepEqual(p.listed(), ['error error:clip-0', 'info tip2', 'info tip']);
  assert.equal(p.session.chrome.value.notices[0].text, 'Cannot decode');
  assert.equal(p.banner(), null, 'listed notices never reach the banner');
  assert.deepEqual(p.dismissals(), {});
});

test('both at once: the banner and the listed notices never touch each other', (t) => {
  const p = page(t);
  p.ui().onDecoderEnded({ natural: false, stopped: true });
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  p.session.handlePlaybackEvent({ type: 'error', clipId: 'clip-0', message: 'Cannot decode' });
  p.session.receive({ type: 'notice', notice: { id: 'error', text: 'listed error', priority: 'error' } });
  assert.equal(p.banner().kind, 'error');
  assert.match(p.banner().text, /^Playback stopped/);
  assert.deepEqual(p.listed(), ['error error:clip-0', 'error error']);
  p.session.execute({ type: 'dismissNotice', id: 'error' });
  assert.equal(p.banner().kind, 'error', 'a listed id is not a banner kind');
  close(p);
  assert.equal(p.banner().kind, 'slowPlayback');
  assert.deepEqual(p.listed(), ['error error:clip-0'], 'closing the banner leaves the list');
  p.notices().hide();
  assert.equal(p.banner(), null);
  assert.deepEqual(p.listed(), ['error error:clip-0'], 'clearing the banner leaves the list');
  p.notices().show({ kind: 'info', text: 'Pixel values are not available for this video' });
  p.fromHost({ type: 'toast', text: 'Pixel values are not available for this video' });
  assert.equal(p.$('toast').hidden, true, 'a toast repeating the banner is dropped');
  p.fromHost({ type: 'toast', text: 'Cannot decode' });
  assert.equal(p.$('toast').textContent, 'Cannot decode', 'a listed notice does not suppress toasts');
});

test('dismissals persist through the host: Don\'t show again, its answer, and the next page\'s saved state', (t) => {
  const p = page(t);
  p.key('w');
  p.$('noticeHide').click();
  assert.deepEqual(p.posted('action').pop(), { type: 'action', id: 'hideReducedResNotice' });
  assert.equal(p.banner(), null);
  assert.deepEqual(p.dismissals(), { reducedRes: true }, 'any close of the offer is remembered');
  p.fromHost({ type: 'hideReducedResNotice' });
  assert.deepEqual(p.dismissals(), { reducedRes: true });
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  p.$('noticeHide').click();
  assert.deepEqual(p.posted('action').pop(), { type: 'action', id: 'hideSlowPlaybackNotice' });
  assert.deepEqual(p.dismissals(), { reducedRes: true }, 'the slow hint is remembered when the host answers');
  p.fromHost({ type: 'hideSlowPlaybackNotice' });
  assert.deepEqual(p.dismissals(), { reducedRes: true, slowPlayback: true });

  const q = page(t, { saved: { dismissals: { reducedRes: true } } });
  q.key('w');
  assert.equal(q.banner(), null, 'the saved dismissal keeps the offer away');
  q.fromHost({ type: 'slowPlayback', variant: 'every' });
  assert.equal(q.banner().kind, 'slowPlayback', 'other kinds still show');
  q.notices().showClipRefusal({});
  close(q);
  q.notices().showClipRefusal({ transcoded: true });
  assert.equal(q.banner().kind, 'clipRefusal', 'a refusal is raised again after ×');
  assert.match(q.banner().text, /Live transcode/);
  assert.deepEqual(q.dismissals(), { reducedRes: true }, 'and stores nothing');
});

test('timers: the live region reads after its delay; a session toast goes after its time', (t) => {
  const p = page(t);
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  assert.equal(p.$('live').textContent, '', 'emptied first');
  assert.match(p.live(), /every frame is shown/, 'then written');
  p.fromHost({ type: 'toast', text: 'hello' });
  assert.equal(p.$('toast').textContent, 'hello');
  assert.equal(p.session.chrome.value.toast.text, 'hello');
  p.runTimers(Session.TOAST_MS);
  assert.equal(p.session.chrome.value.toast, null);
});

test('dispose with a notice shown, one waiting, a listed one and its timers pending: nothing runs on, nothing posts', (t) => {
  const p = page(t);
  p.fromHost({ type: 'fullscreenConfirm', pending: true });
  p.key('w');
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  p.session.receive({ type: 'notice', notice: { id: 'n', text: 'listed', priority: 'info' } });
  p.fromHost({ type: 'toast', text: 'hello' });
  assert.equal(p.banner().kind, 'reducedRes');
  const before = p.host.log.length;
  const saved = p.platform.state.load();
  const action = p.$('noticeAction');
  const old = p.ui();
  p.view.dispose();
  assert.equal(p.$('notice').hidden, true, 'the banner closes with the view');
  assert.equal(p.$('stage').classList.contains('notice-open'), false);
  action.click();
  old.onHostMessage({ type: 'slowPlayback', variant: 'skip' });
  p.session.dispose();
  p.session.receive({ type: 'notice', notice: { id: 'late', text: 'late', priority: 'info' } });
  p.session.execute({ type: 'noticeAction', id: 'n', actionId: 'go' });
  assert.equal(p.host.log.length, before, 'no answer, action or save is posted on the way out');
  assert.deepEqual(p.platform.state.load(), saved, 'the end is not a dismissal');
  p.watch.assertClean('no listener or timer of the banner or the session is left');
});

test('a new mount on the same session starts with an empty banner and the saved dismissals', (t) => {
  const p = page(t);
  p.key('w');
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  p.session.receive({ type: 'notice', notice: { id: 'n', text: 'listed', priority: 'info' } });
  p.view.unmount();
  p.view.mount(p.doc.body);
  p.ui().render();
  assert.equal(p.banner(), null, 'nothing of the old mount shows');
  p.key('w');
  assert.equal(p.banner().kind, 'reducedRes', 'the offer is made again on the new mount');
  close(p);
  assert.equal(p.banner(), null, 'the old waiting one is gone');
  assert.deepEqual(p.listed(), ['info n'], 'the session keeps its listed notices');
  p.view.unmount();
  p.view.mount(p.doc.body);
  p.ui().render();
  p.key('w');
  assert.equal(p.banner(), null, 'the dismissal the last mount saved holds');
});

test('malformed notices: an unknown kind or priority ranks lowest, a notice without an id or shape is dropped, nothing throws', (t) => {
  const p = page(t);
  const n = p.notices();
  assert.equal(n.show(null), false);
  assert.equal(n.show('reducedRes'), false);
  assert.equal(n.show({ kind: 'bogus', text: 'an unknown kind' }), true);
  assert.equal(n.show({ kind: 'slowPlayback', text: 'slow' }), true, 'any known kind outranks it');
  n.hide();
  assert.equal(n.showClipRefusal(null), true);
  assert.equal(p.banner().kind, 'clipRefusal');
  n.press(null);
  n.press({ label: 'no id, no run' });
  assert.equal(p.posted('action').length, 0, 'a button without an action posts nothing');
  n.hide();
  assert.equal(n.maybeShowReducedRes(null), false);
  for (const m of [{ type: 'slowPlayback' }, { type: 'slowPlayback', variant: 42 }, { type: 'slowPlayback', variant: 'bogus' },
    { type: 'fullscreenConfirm' }]) p.fromHost(m);
  assert.equal(p.banner(), null);
  n.setContext(undefined);
  n.setDismissals('nonsense');
  assert.deepEqual(n.getDismissals(), {}, 'only a record of kinds is taken');

  const event = (notice) => p.session.handleHostEvent({ type: 'notice', notice });
  event(null);
  event('tip');
  event({ text: 'no id', priority: 'info', actions: [], dismissible: true });
  event({ id: '', text: 'empty id', priority: 'info', actions: [], dismissible: true });
  event({ id: 'quiet', priority: 'info', actions: [], dismissible: true });
  event({ id: 'bare', text: 'only an id and a text' });
  event({ id: 'mixed', text: 'some actions are broken', priority: 'loud', actions: [null, { id: 'go' }, { id: 'ok', label: 'OK' }] });
  p.session.receive({ type: 'notice', notice: { text: 'a wire notice without an id' } });
  assert.deepEqual(p.session.chrome.value.notices, [
    { id: 'bare', priority: 'info', text: 'only an id and a text', actions: [], dismissible: true },
    { id: 'mixed', priority: 'info', text: 'some actions are broken', actions: [{ id: 'ok', label: 'OK' }], dismissible: true },
  ], 'no id or no text: dropped; no actions: none; × unless it says otherwise');
  p.session.execute({ type: 'noticeAction', id: 'mixed' });
  p.session.execute({ type: 'noticeAction', id: 'mixed', actionId: 7 });
  assert.equal(p.posted('action').length, 0, 'an action without its id posts nothing');
  assert.deepEqual(p.listed(), ['info bare', 'info mixed'], 'and leaves the notice');
  p.session.execute({ type: 'dismissNotice' });
  p.session.handleHostEvent({ type: 'hideNotice' });
  assert.deepEqual(p.listed(), ['info bare', 'info mixed']);
});

test('a mount\'s notices end with it: a handle kept from the old mount never touches the new mount\'s banner', (t) => {
  const p = page(t);
  const old = p.notices();
  p.view.unmount();
  p.view.mount(p.doc.body);
  p.ui().render();
  p.key('w');
  assert.equal(p.banner().kind, 'reducedRes');
  assert.equal(old.closeByUser(), false, 'the old handle closes nothing');
  old.close();
  old.hide();
  old.press({ label: 'Use full resolution', id: 'fullRes', close: true });
  assert.equal(old.show({ kind: 'error', text: 'from the old mount' }), false);
  assert.equal(old.showClipRefusal({}), false);
  old.setDismissals({ reducedRes: true });
  assert.equal(p.banner().kind, 'reducedRes', 'the new banner stays');
  assert.deepEqual(p.dismissals(), {}, 'nothing is saved');
  assert.deepEqual(p.posted('action'), [], 'nothing is posted');
  assert.equal(old.isOpen(), false);
});

test('a stale release or a newer attach ends only its own lease, even for the same mount options', () => {
  const sent = [];
  const center = new Session.NoticeCenter({ send: (c) => sent.push(c) });
  const mount = { onDismiss: () => {} };
  const a = center.attach(mount);
  const b = center.attach(mount);
  assert.equal(a.live, false, 'the newer attach ends the older lease');
  assert.equal(b.showClipRefusal({}), true);
  a.release();
  assert.equal(b.kind(), 'clipRefusal', 'the stale release leaves the newer banner');
  assert.equal(a.showClipRefusal({}), false);
  a.press({ label: 'Go', id: 'fullRes' });
  assert.deepEqual(sent, []);
  b.release();
  assert.deepEqual([b.live, b.isOpen(), b.show({ text: 'late' })], [false, false, false]);
  const c = center.attach(mount);
  center.dispose();
  assert.deepEqual([c.live, c.show({ text: 'late' }), center.attach(mount).live], [false, false, false], 'the owner\'s end ends its lease');
});

test('the session ending before the view revokes the banner: its buttons do nothing, its announcement is withdrawn', (t) => {
  const p = page(t);
  p.fromHost({ type: 'fullscreenConfirm', pending: true });
  const main = p.$('noticeAction');
  const x = p.$('noticeClose');
  p.session.dispose();
  assert.equal(p.banner(), null, 'the banner closes with the session');
  main.click();
  x.click();
  p.key('Escape');
  assert.deepEqual(p.posted('fullscreenAnswer'), [], 'no answer from a revoked notice');
  p.runTimers(50);
  assert.equal(p.$('live').textContent, '', 'a closed notice is not read out');
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  p.ui().onDecoderEnded({ natural: false, stopped: true });
  assert.equal(p.banner(), null, 'and nothing shows on it any more');
});

test('malformed notice parts: a size, a callback or a button of the wrong type is dropped, never thrown', (t) => {
  const p = page(t);
  const n = p.notices();
  p.fromHost({ type: 'slowPlayback', variant: 'setupFfmpeg', mb: { toString: null } });
  assert.equal(p.banner().kind, 'slowPlayback', 'an unreadable size falls back to the usual one');
  assert.match(p.$('noticeAction').title, /about 80 MB/);
  close(p);
  const q = page(t);
  q.fromHost({ type: 'slowPlayback', variant: 'autoEvery', offerSetup: true, mb: -3 });
  assert.match(q.$('noticeAction').title, /about 80 MB/);
  q.notices().hide();
  assert.equal(q.notices().maybeShowReducedRes({ nativeLossy: true, video: { width: { toString: null }, height: 9, depth: 'ten', pixFmt: 5 } }), true);
  assert.match(q.banner().text, /^Playing a reduced picture \(8-bit\) for smooth playback/, 'facts of the wrong type are left out');
  assert.equal(n.show({ text: 'broken', onClose: true, dismiss: 'no', action: 'yes', settings: { label: 7 }, hide: null }), true);
  assert.deepEqual(p.banner().buttons, []);
  close(p);
  assert.equal(p.banner(), null, '× closes it');
  n.show({ text: 'odd buttons', action: { label: 'Go', run: 'nope', id: 5, close: true } });
  p.$('noticeAction').click();
  assert.equal(p.banner(), null, 'a button with nothing to run still closes as it asks');
  assert.deepEqual(p.posted('action'), []);
  n.show({ text: 'throws', onClose() { throw new Error('boom'); } });
  n.showClipRefusal({});
  n.show({ kind: 'error', key: 'x', text: 'throws', onClose() { throw new Error('boom'); } });
  assert.throws(() => n.closeByUser(), /boom/);
  assert.equal(p.banner().kind, 'clipRefusal', 'a throwing callback still closes its notice; the next one shows');
});

test('listed notices: a late action of a replaced notice is ignored; nothing changes after the session ends', (t) => {
  const p = page(t);
  const list = (id, text, action) => p.session.receive({ type: 'notice', notice: { id, text, actions: [{ id: action, label: action }] } });
  list('n', 'first', 'first');
  list('n', 'second', 'second');
  p.session.execute({ type: 'noticeAction', id: 'n', actionId: 'first' });
  assert.deepEqual(p.session.chrome.value.notices.map((x) => x.text), ['second'], 'the replacement stays');
  assert.deepEqual(p.posted('action'), [], 'and the old action is not posted');
  p.session.execute({ type: 'noticeAction', id: 'n', actionId: 'second' });
  assert.deepEqual(p.posted('action'), [{ type: 'action', id: 'second', noticeId: 'n' }]);
  list('m', 'kept', 'go');
  const owner = p.session.notices;
  p.session.dispose();
  assert.equal(owner.act('m', 'go'), false);
  assert.equal(owner.dismiss('m'), false);
  assert.equal(owner.unlist('m'), false);
  owner.list({ id: 'late', text: 'late', priority: 'info', actions: [], dismissible: true });
  assert.deepEqual(owner.listed.value.map((x) => x.id), ['m'], 'the list is left as it was');
  assert.equal(p.posted('action').length, 1);
});

test('kinds named like object members rank as unknown kinds and are never taken as dismissed', (t) => {
  const p = page(t);
  const n = p.notices();
  for (const kind of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    n.show({ kind: 'error', text: 'an error' });
    assert.equal(n.show({ kind, text: kind }), false, `${kind} waits behind an error`);
    assert.equal(p.banner().kind, 'error');
    close(p);
    assert.equal(p.banner() && p.banner().text, kind, `${kind} shows next: it is not dismissed`);
    close(p);
  }
  assert.deepEqual(p.dismissals(), {});
});
