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
const { mountDesktopView } = require('./fakes/desktop-view');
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
  if (o.realStore) {
    let stored = { ...(o.saved || {}) };
    platform.state = new Session.VsCodePagePlatform({
      port: { post() {}, storage: { getState: () => stored, setState: (next) => { stored = next; } } },
      timers: { setTimeout: (fn, ms) => win.setTimeout(fn, ms), clearTimeout: (h) => win.clearTimeout(h) },
    }).state;
  }
  const session = createPageSession({ host, engine, win });
  ends.push(() => session.dispose());
  const view = mountDesktopView(VpePlayerUi, {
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
  const rev = (id) => session.chrome.value.notices.find((n) => n.id === id)?.revision;
  return {
    ...dom, view, ui, host, session, platform, picture, watch, fromHost, banner, live, posted, dismissals, key,
    listed, rev, runTimers, notices: () => ui().parts.notices,
  };
}

const close = (p) => p.$('noticeClose').click();
const signals = () => globalThis[Symbol.for('vpe.preact-signals-core@1')];
const end = (notices) => notices.dispose();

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

test('session boundary: listed notices by priority then age, replaced in place, × only when dismissible, actions to the host', (t) => {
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
  const slow = p.rev('slow');
  p.session.execute({ type: 'noticeAction', id: 'slow', actionId: 'go', revision: slow });
  assert.deepEqual(p.posted('action').pop(), { type: 'action', id: 'go', noticeId: 'slow' });
  p.session.execute({ type: 'noticeAction', id: 'slow', actionId: 'go', revision: slow });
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
  const listedRev = p.rev('n');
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
  p.session.execute({ type: 'noticeAction', id: 'n', actionId: 'go', revision: listedRev });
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
  n.markDismissed(7);
  n.markDismissed('');
  assert.deepEqual(n.getDismissals(), {}, 'only a kind is taken');

  const event = (notice) => p.session.handleHostEvent({ type: 'notice', notice });
  event(null);
  event('tip');
  event({ text: 'no id', priority: 'info', actions: [], dismissible: true });
  event({ id: '', text: 'empty id', priority: 'info', actions: [], dismissible: true });
  event({ id: 'quiet', priority: 'info', actions: [], dismissible: true });
  event({ id: 'bare', text: 'only an id and a text' });
  event({ id: 'mixed', text: 'some actions are broken', priority: 'loud', actions: [null, { id: 'go' }, { id: 'ok', label: 'OK' }] });
  p.session.receive({ type: 'notice', notice: { text: 'a wire notice without an id' } });
  const [bare, mixed] = p.session.chrome.value.notices;
  assert.ok(mixed.revision > bare.revision, 'each listing gets a newer revision');
  assert.deepEqual(p.session.chrome.value.notices.map(({ revision, ...n }) => n), [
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
  old.markDismissed('reducedRes');
  assert.equal(p.banner().kind, 'reducedRes', 'the new banner stays');
  assert.deepEqual(p.dismissals(), {}, 'nothing is saved');
  assert.deepEqual(p.posted('action'), [], 'nothing is posted');
  assert.equal(old.isOpen(), false);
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

test('session boundary: a late action of a replaced notice is ignored; nothing changes after the session ends', (t) => {
  const p = page(t);
  const list = (id, text, action) => p.session.receive({ type: 'notice', notice: { id, text, actions: [{ id: action, label: action }] } });
  list('n', 'first', 'first');
  list('n', 'second', 'second');
  p.session.execute({ type: 'noticeAction', id: 'n', actionId: 'first', revision: p.rev('n') });
  assert.deepEqual(p.session.chrome.value.notices.map((x) => x.text), ['second'], 'the replacement stays');
  assert.deepEqual(p.posted('action'), [], 'and the old action is not posted');
  p.session.execute({ type: 'noticeAction', id: 'n', actionId: 'second', revision: p.rev('n') });
  assert.deepEqual(p.posted('action'), [{ type: 'action', id: 'second', noticeId: 'n' }]);
  list('m', 'kept', 'go');
  const owner = p.session.notices;
  const kept = p.rev('m');
  assert.ok(kept > 0);
  p.session.dispose();
  assert.equal(owner.act('m', 'go', kept), false, 'not even with the revision it was shown with');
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

test('session boundary: a late action of a replaced notice with the same action id is ignored', (t) => {
  const p = page(t);
  const list = (text) => p.session.receive({ type: 'notice', notice: { id: 'decoder', text, actions: [{ id: 'retry', label: 'Retry' }] } });
  list('Retry A');
  const shownA = p.session.chrome.value.notices[0];
  list('Retry B');
  p.session.execute({ type: 'noticeAction', id: 'decoder', actionId: 'retry', revision: shownA.revision });
  assert.deepEqual(p.session.chrome.value.notices.map((x) => x.text), ['Retry B'], 'the replacement stays');
  assert.deepEqual(p.posted('action'), []);
  p.session.execute({ type: 'noticeAction', id: 'decoder', actionId: 'retry' });
  assert.deepEqual(p.posted('action'), [], 'an action without the revision it was shown with is ignored');
  p.session.execute({ type: 'noticeAction', id: 'decoder', actionId: 'retry', revision: p.session.chrome.value.notices[0].revision });
  assert.deepEqual(p.posted('action'), [{ type: 'action', id: 'retry', noticeId: 'decoder' }]);
  assert.deepEqual(p.listed(), []);
});

test('announcements: closing the banner cancels only its own; a replacement cancels the one it replaced', (t) => {
  const p = page(t);
  p.notices().show({ kind: 'error', text: 'Cannot decode' });
  p.fromHost({ type: 'error', message: 'Cannot decode' });
  p.notices().hide();
  p.runTimers(50);
  assert.equal(p.$('live').textContent, 'Cannot decode', 'the error screen still says it');
  const q = page(t);
  q.fromHost({ type: 'fullscreenConfirm', pending: true });
  q.notices().show({ kind: 'fullscreen', text: '' });
  q.session.dispose();
  q.runTimers(50);
  assert.equal(q.$('live').textContent, '', 'the replaced prompt is not read out');
});

test('the shown notice is inert data: a kept button runs nothing once its mount ended', (t) => {
  const p = page(t);
  p.fromHost({ type: 'fullscreenConfirm', pending: true });
  const shown = p.notices().current.peek();
  p.session.dispose();
  assert.equal(typeof shown.action.run, 'undefined');
  assert.equal(typeof shown.onClose, 'undefined');
  p.notices().press(shown.action);
  assert.deepEqual(p.posted('fullscreenAnswer'), []);
});

test('a closing button closes only its own notice, even when its action answers at once', (t) => {
  const p = page(t);
  p.notices().show({ kind: 'info', key: 'tip', text: 'a tip' });
  p.fromHost({ type: 'fullscreenConfirm', pending: true });
  assert.equal(p.banner().kind, 'fullscreen');
  p.$('noticeSettings').click();
  assert.deepEqual(p.posted('fullscreenAnswer'), [{ type: 'fullscreenAnswer', answer: 'once' }]);
  assert.equal(p.banner() && p.banner().text, 'a tip', 'the host closed the prompt at once; the tip behind it stays');
});

test('malformed buttons and mounts: a blank label is no button, a mount without onDismiss saves nothing', (t) => {
  const p = page(t);
  p.notices().show({ text: 'blank', action: { label: '', id: 'setupFfmpeg' }, settings: { label: '  ', id: 'x' } });
  assert.deepEqual(p.banner().buttons, []);
  const own = p.session.notices.open({ onDismiss: true, dismissals: 'no' });
  assert.equal(own.maybeShowReducedRes(LOSSY), true);
  assert.doesNotThrow(() => own.closeByUser());
  assert.deepEqual(own.getDismissals(), { reducedRes: true });
});


test('each mount\'s notices are its own: opening another or ending one leaves the other; the session\'s end ends all', () => {
  const sent = [];
  const center = new Session.NoticeCenter({ send: (c) => sent.push(c) });
  const mount = { onDismiss: () => {} };
  const a = center.open(mount);
  const b = center.open(mount);
  assert.equal(a.live.peek(), true, 'a newer mount does not end an older one');
  assert.equal(b.showClipRefusal({}), true);
  assert.equal(a.kind(), null, 'nor share its banner');
  end(a);
  end(a);
  assert.equal(b.kind(), 'clipRefusal', 'ending one leaves the other');
  assert.equal(a.showClipRefusal({}), false);
  a.press({ label: 'Go', id: 'fullRes' });
  assert.deepEqual(sent, []);
  const c = center.open(mount);
  center.dispose();
  assert.deepEqual([b.live.peek(), c.live.peek(), c.show({ text: 'late' }), center.open(mount).live.peek()], [false, false, false, false]);
});

test('teardown keeps a fresh dismissal: the session ending before the view, inside the save delay', (t) => {
  const p = page(t, { realStore: true });
  p.key('w');
  close(p);
  assert.equal(p.platform.state.pending, true, 'the dismissal waits for the save delay');
  assert.deepEqual(p.dismissals(), {});
  p.session.dispose();
  p.view.dispose();
  assert.deepEqual(p.dismissals(), { reducedRes: true }, 'the final save keeps it');
  assert.equal(p.platform.state.pending, false);
});

test('teardown keeps a fresh dismissal: an older view ending after a newer mount\'s dismissal waits', (t) => {
  const p = page(t, { realStore: true });
  const newer = p.session.notices.open({
    dismissals: {}, onDismiss: (kind, d) => p.platform.state.saveSoon({ ...p.platform.state.load(), dismissals: d }),
  });
  newer.maybeShowReducedRes(LOSSY);
  newer.closeByUser();
  assert.equal(p.platform.state.pending, true);
  p.fromHost({ type: 'hideSlowPlaybackNotice' });
  p.view.unmount();
  assert.deepEqual(p.dismissals(), { reducedRes: true, slowPlayback: true }, 'the old view\'s final save carries the newer choice');
  p.runTimers(300);
  assert.deepEqual(p.dismissals(), { reducedRes: true, slowPlayback: true });
  end(newer);
});

test('a second banner on the same #notice takes it over at once, even inside one signal batch', (t) => {
  const p = page(t);
  const Ui = require('../../media/dist/webview-ui');
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  const life = new AbortController();
  t.after(() => life.abort());
  signals().batch(() => {
    p.notices().show({ kind: 'error', text: 'Old' });
    const second = p.session.notices.open({ onDismiss() {} });
    second.show({ kind: 'info', text: 'Second' });
    new Ui.NoticeBanner({ el: p.$('notice'), notices: second, returnFocus: () => p.$('play'), announce: () => {}, signal: life.signal });
  });
  assert.deepEqual(p.banner(), { kind: 'info', text: 'Second', buttons: [] }, 'the old banner never writes over it');
  p.view.unmount();
  assert.deepEqual(p.banner(), { kind: 'info', text: 'Second', buttons: [] }, 'nor does the old view\'s end');
  life.abort();
  assert.equal(p.$('notice').hidden, true);
  assert.equal(p.$('noticeText').textContent, '', 'and the page markup is back');
});

test('a mount aborted by its first announcement leaves no banner, announcement or effect behind', (t) => {
  const p = page(t);
  const Ui = require('../../media/dist/webview-ui');
  const el = p.doc.createElement('div');
  el.hidden = true;
  p.$('stage').appendChild(el);
  const own = p.session.notices.open({ onDismiss() {} });
  t.after(() => end(own));
  own.show({ kind: 'info', text: 'first' });
  const life = new AbortController();
  let cancelled = 0;
  let said = 0;
  new Ui.NoticeBanner({
    el, notices: own, returnFocus: () => null, signal: life.signal,
    announce: () => { said++; life.abort(); return () => { cancelled++; }; },
  });
  assert.equal(el.hidden, true, 'the banner is closed');
  assert.equal(cancelled, 1, 'its announcement is cancelled');
  own.show({ kind: 'info', key: 'next', text: 'next' });
  assert.deepEqual([el.hidden, said], [true, 1], 'and nothing follows the notices any more');
});

test('an ended mount stays ended: its live state cannot be set back, and an observer that throws cannot stop the end', (t) => {
  const p = page(t);
  const n = p.notices();
  p.session.dispose();
  try { n.live.value = true; } catch { /* read-only */ }
  assert.equal(n.live.peek(), false);
  assert.equal(n.maybeShowReducedRes(LOSSY), false);
  const shown = n.current.peek();
  if (shown && shown.action) n.press(shown.action);
  assert.deepEqual(p.posted('action'), [], 'no fullRes from a revived mount');

  const center = new Session.NoticeCenter({ send() {} });
  const b = center.open({ onDismiss() {} });
  b.show({ kind: 'error', text: 'shown' });
  b.show({ kind: 'info', text: 'waiting' });
  const stop = signals().effect(() => { if (!b.live.value) throw new Error('observer'); });
  t.after(stop);
  assert.throws(() => end(b), /observer/);
  assert.deepEqual([b.isOpen(), b.pendingKinds(), b.show({ text: 'late' })], [false, [], false], 'the end happened all the same');
  assert.doesNotThrow(() => end(b), 'a second end is a no-op');
  assert.doesNotThrow(() => center.dispose(), 'and the owner no longer holds it');
});

test('closing a notice whose callback shows another keeps the new one; the waiting one stays waiting', (t) => {
  const p = page(t);
  const n = p.notices();
  n.show({ kind: 'info', key: 'tip', text: 'a tip' });
  n.show({ kind: 'error', text: 'error 1', dismiss: () => n.show({ kind: 'error', key: 'e2', text: 'error 2' }) });
  close(p);
  assert.equal(p.banner().text, 'error 2');
  close(p);
  assert.equal(p.banner().text, 'a tip');
});

test('session boundary: a revision from another session\'s list never acts on this one\'s', () => {
  const sent = [];
  const first = new Session.NoticeCenter({ send: (c) => sent.push(c) });
  first.list({ id: 'n', text: 'first', actions: [{ id: 'go', label: 'Go' }] });
  const kept = first.listed.value[0].revision;
  first.dispose();
  const second = new Session.NoticeCenter({ send: (c) => sent.push(c) });
  second.list({ id: 'n', text: 'second', actions: [{ id: 'go', label: 'Go' }] });
  assert.equal(second.act('n', 'go', kept), false);
  assert.deepEqual([second.listed.value.map((x) => x.text), sent], [['second'], []]);
  second.dispose();
});

test('session boundary: a listed action whose label is only spaces is dropped', (t) => {
  const p = page(t);
  p.session.receive({ type: 'notice', notice: { id: 'w', text: 'blank action', actions: [{ id: 'go', label: '   ' }, { id: 'ok', label: 'OK' }] } });
  assert.deepEqual(p.session.chrome.value.notices[0].actions, [{ id: 'ok', label: 'OK' }]);
});

test('page route (today): host notice and hideNotice messages reach the view, not the session\'s list', (t) => {
  const p = page(t);
  const seen = [];
  const view = { onHostMessage: (m) => { seen.push(m.type); p.ui().onHostMessage(m); } };
  const route = (m) => VpePlayerUi.routeHostMessage(m, { platform: p.ui().parts.platform, session: p.session, view });
  route({ type: 'notice', notice: { id: 'n', text: 'via the page route', priority: 'info' } });
  assert.deepEqual([seen, p.listed()], [['notice'], []], 'the view boundary gets it; the session\'s list does not');
  p.session.receive({ type: 'notice', notice: { id: 'n', text: 'at the session boundary', priority: 'info' } });
  route({ type: 'hideNotice', id: 'n' });
  assert.deepEqual([seen, p.listed()], [['notice', 'hideNotice'], ['info n']]);
});

test('announcements as on main: a notice closed within the delay while its mount lives is still read out', (t) => {
  const p = page(t);
  p.fromHost({ type: 'slowPlayback', variant: 'every' });
  const text = p.banner().text;
  close(p);
  assert.equal(p.banner(), null);
  assert.equal(p.live(), text);
});

test("a banner's end lets go of #notice before it cancels its announcement: a banner mounted from that cancel stays", (t) => {
  const p = page(t);
  const Ui = require('../../media/dist/webview-ui');
  const el = p.$('notice');
  const a = p.session.notices.open({ onDismiss() {} });
  const b = p.session.notices.open({ onDismiss() {} });
  t.after(() => { end(a); end(b); });
  const lifeA = new AbortController();
  const lifeB = new AbortController();
  t.after(() => lifeB.abort());
  const mountB = signals().signal(false);
  const stop = signals().effect(() => {
    if (!mountB.value) return;
    new Ui.NoticeBanner({ el, notices: b, returnFocus: () => null, announce: () => {}, signal: lifeB.signal });
  });
  t.after(stop);
  b.show({ kind: 'info', text: 'B' });
  a.show({ kind: 'info', text: 'A' });
  new Ui.NoticeBanner({
    el, notices: a, returnFocus: () => null, signal: lifeA.signal,
    announce: () => () => { mountB.value = true; },
  });
  assert.equal(p.banner().text, 'A');
  lifeA.abort();
  assert.deepEqual(p.banner(), { kind: 'info', text: 'B', buttons: [] });
});

test('a banner whose mount already ended takes nothing over', (t) => {
  const p = page(t);
  const Ui = require('../../media/dist/webview-ui');
  p.key('w');
  const shown = p.banner();
  const dead = new AbortController();
  dead.abort();
  new Ui.NoticeBanner({ el: p.$('notice'), notices: p.notices(), returnFocus: () => null, announce: () => {}, signal: dead.signal });
  const ended = p.session.notices.open({ onDismiss() {} });
  end(ended);
  new Ui.NoticeBanner({ el: p.$('notice'), notices: ended, returnFocus: () => null, announce: () => {}, signal: new AbortController().signal });
  assert.deepEqual(p.banner(), shown);
  close(p);
  assert.equal(p.banner(), null, "the view's banner still answers its notices");
});

test('a dismissal is recorded before anyone sees the banner close, even one who ends the session and view then', (t) => {
  const p = page(t, { realStore: true });
  const n = p.notices();
  p.key('w');
  let armed = true;
  const stop = signals().effect(() => {
    if (n.current.value !== null || !armed) return;
    armed = false;
    p.session.dispose();
    p.view.dispose();
  });
  t.after(stop);
  close(p);
  assert.equal(armed, false);
  assert.deepEqual(p.dismissals(), { reducedRes: true });
});

test("the session's end ends every mount before any observer runs; opening after it changes nothing", () => {
  const center = new Session.NoticeCenter({ send() {} });
  const a = center.open({ onDismiss() {} });
  const b = center.open({ onDismiss() {} });
  let ran = 0;
  b.show({ text: 'B', action: { label: 'Go', run: () => { ran++; } } });
  const kept = b.current.peek().action;
  const stop = signals().effect(() => { if (!a.live.value) b.press(kept); });
  center.dispose();
  stop();
  assert.equal(ran, 0, "B was already ended when A's end was seen");
  center.open({ onDismiss() {}, dismissals: { reducedRes: true } });
  assert.deepEqual(center.dismissals.value, {});
});

test('malformed toast text is never thrown on', (t) => {
  const p = page(t);
  assert.equal(Session.shouldSuppressToast({ toString: null }), true);
  assert.equal(p.notices().shouldSuppressToast({ toString: null }), true);
  assert.equal(Session.shouldSuppressToast('hello', { noticeText: { toString: null } }), false);
});
