'use strict';
// The page's VS Code lifecycle as src/ sees it: the messages it posts (byte for byte, as JSON) and the webview state
// it saves, for the ready handshake, shared and live prefs, the folder rail handoff, frame links, hiding and pagehide.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const HANDOFF_EARLY = {
  reason: 'the Svelte page reports its clip ready to the folder handoff at boot (SveltePageView.seedClip), before the decoder opened it',
  matches: (e) => /not before the clip is ready|railAdopted/.test(String(e && e.message)),
};
const { test, done } = createRunner('platform_sim', {
  'next clip: a folder rail handoff before the clip is ready waits; ready applies it once and answers': HANDOFF_EARLY,
  'next clip: railHandoffCancel drops only the matching waiting handoff': HANDOFF_EARLY,
});

const clip = (id, fps = 30, frames = 90) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
const A = clip('A');
const TAG = { page: 7, boot: 1 };
/** What the page posted since the last call, without log lines. */
const take = (page) => page.posted.splice(0).filter((m) => m.type !== 'log');
const takePrefs = (page) => take(page).filter((m) => m.type !== 'pos');
const saved = (page) => page.app.host.storage.getState();
const toastText = (page) => page.toasts[page.toasts.length - 1] || '';
const SESSION_PREFS = (o = {}) => ({ 'vpe.session.prefs': {
  rate: 1, volume: 0.85, muted: false, onEnd: 'off', picture: 'fit', transcode: 'auto', railWidth: 240, railColumns: 1,
  railLayout: 'list', subSize: 100, subBg: 'outline', ...o,
} });
const SUBS = { clip: 'A', sel: null, lastOn: null, delayMs: 0 };

test('ready: the boot posts the tiles, then one ready with the page origin, tagged with page and boot', () => {
  withPage('ready', { clips: [A] }, (page) => {
    assert.deepStrictEqual(take(page), [
      { type: 'tiles', tiles: ['A'], current: 'A', ...TAG },
      { type: 'rail', op: 'self', duration: 3, width: 1280, height: 720, codec: '', ...TAG },
      { type: 'ready', origin: 'vscode-webview://test', ...TAG },
    ]);
  });
});

test('open: nothing more to post once the boot seeded the rail; the snapshot is saved', () => {
  withPage('open', { clips: [A] }, (page) => {
    take(page);
    page.open().settle();
    assert.deepStrictEqual(take(page).filter((m) => m.type !== 'tileSize'), []);
    assert.deepStrictEqual(saved(page), {
      volume: 0.85, rate: 1, muted: false, timeMode: 0, stepSize: 'frame', subSize: 100, subBg: 'outline',
      clipId: 'A', time: 0, dismissals: {}, subs: SUBS, onEnd: 'off',
    });
  });
});

test('delayed prefs: shared prefs before the clip opened apply quietly, are saved, and are not posted back', () => {
  withPage('delayed-prefs', { clips: [A] }, (page) => {
    take(page);
    page.send({ type: 'playbackPrefs', prefs: { volume: 0.5, rate: 1.5, subSize: 120, bogus: 1 } });
    assert.deepStrictEqual(take(page), [], 'applied quietly');
    page.open().settle();
    const sent = take(page);
    assert.deepStrictEqual(sent.filter((m) => m.type === 'playbackPrefs' || m.type === 'rail'), [], 'no echo, no second seed');
    const p = page.ui.getPrefs();
    assert.deepStrictEqual([p.volume, p.rate, p.subSize], [0.5, 1.5, 120]);
    assert.deepStrictEqual({ ...saved(page), session: undefined }, {
      volume: 0.5, rate: 1.5, muted: false, timeMode: 0, stepSize: 'frame', subSize: 120, subBg: 'outline',
      clipId: 'A', time: 0, dismissals: {}, subs: SUBS, onEnd: 'off', session: undefined,
    });
  });
});

test('live prefs: a settings change applies without a message back; an empty one changes nothing', () => {
  withPage('live-prefs', { clips: [A] }, (page) => {
    page.open().settle();
    take(page);
    page.send({ type: 'prefs', prefs: { autoplay: true, transcode: 'always', stepButtons: 'jump' } });
    page.send({ type: 'prefs', prefs: {} });
    page.advance(1000);
    assert.deepStrictEqual(take(page), []);
    const p = page.ui.getPrefs();
    assert.deepStrictEqual([p.autoplay, p.transcodeMode], [true, 'always']);
  });
});

test('publish: a volume change posts the shared prefs once and saves them at once', () => {
  withPage('publish', { clips: [A] }, (page) => {
    page.open().settle();
    takePrefs(page);
    page.act('volume', 0.3);
    assert.deepStrictEqual(takePrefs(page), [{
      type: 'playbackPrefs', volume: 0.3, rate: 1, timeMode: 0, subSize: 100, subBg: 'outline', stepSize: 'frame', ...TAG,
    }]);
    assert.strictEqual(saved(page).volume, 0.3);
    page.act('volume', 0.3);
    assert.deepStrictEqual(takePrefs(page), [], 'the same volume posts nothing');
    page.act('volume', 0);
    assert.deepStrictEqual(takePrefs(page), [{
      type: 'playbackPrefs', volume: 0, rate: 1, timeMode: 0, muted: true, subSize: 100, subBg: 'outline',
      stepSize: 'frame', ...TAG,
    }], 'volume 0 mutes, and only then is muted posted');
  });
});

test('next clip: a folder rail handoff before the clip is ready waits; ready applies it once and answers', () => {
  withPage('handoff', { clips: [A] }, (page) => {
    take(page);
    page.send({ type: 'railHandoff', id: 3, rail: { folder: 'x' }, onEnd: 'next', fromAutoNext: true });
    assert.deepStrictEqual(take(page).filter((m) => m.type === 'railAdopted'), [], 'not before the clip is ready');
    page.open();
    page.advance(200);
    const adopted = take(page).filter((m) => m.type === 'railAdopted');
    assert.deepStrictEqual(adopted, [{ type: 'railAdopted', id: 3, ok: true, ...TAG }]);
    assert.strictEqual(page.ui.getPrefs().onEnd, 'next', 'the carried end action');
    assert.strictEqual(page.tab().playing, true, 'Autoplay next plays the new clip from the start');
    page.send({ type: 'railHandoff', id: 4, rail: { folder: 'x' }, fromAutoNext: false });
    assert.deepStrictEqual(take(page).filter((m) => m.type === 'railAdopted'), [{ type: 'railAdopted', id: 4, ok: true, ...TAG }],
      'a ready clip answers at once');
  });
});

test('next clip: railHandoffCancel drops only the matching waiting handoff', () => {
  withPage('handoff-cancel', { clips: [A] }, (page) => {
    page.send({ type: 'railHandoff', id: 5, rail: { folder: 'x' }, fromAutoNext: false });
    page.send({ type: 'railHandoffCancel', id: 4 });
    page.send({ type: 'railHandoffCancel', id: 5 });
    page.open().settle();
    assert.deepStrictEqual(take(page).filter((m) => m.type === 'railAdopted'), []);
    assert.strictEqual(page.ui.getPrefs().onEnd, 'off');
  });
});

test('stale messages: a message for another page or boot changes nothing', () => {
  withPage('stale', { clips: [A] }, (page) => {
    page.open().settle();
    take(page);
    page.dom.win.fire('message', { data: { type: 'playbackPrefs', prefs: { volume: 0.2 }, page: 7, boot: 2 } });
    page.dom.win.fire('message', { data: { type: 'goto', frame: 40, page: 8, boot: 1 } });
    page.settle();
    assert.deepStrictEqual(take(page), []);
    assert.strictEqual(page.ui.getPrefs().volume, 0.85);
    assert.strictEqual(page.tab().frame, 0);
  });
});

test('frame link: a goto message lands paused on its frame and says so; a #frame= fragment does on boot', () => {
  withPage('frame-link', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.send({ type: 'goto', frame: 31 });
    page.settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [30, false]);
    assert.match(toastText(page), /Frame 31/);
    page.dom.win.location = { origin: 'vscode-webview://test', hash: '#frame=61' };
    page.reboot().open().settle();
    assert.deepStrictEqual([page.tab().frame, page.tab().playing], [60, false]);
  });
});

test('hidden: a page that hides reports its position; one shown again does not', () => {
  withPage('hidden', { clips: [A] }, (page) => {
    page.open().settle();
    page.act('seek', 30);
    page.settle();
    take(page);
    page.doc.visibilityState = 'hidden';
    page.doc.fire('visibilitychange');
    page.doc.visibilityState = 'visible';
    page.doc.fire('visibilitychange');
    assert.deepStrictEqual(take(page), [{ type: 'pos', clipId: 'A', t: 1, d: 3, ...TAG }]);
  });
});

test('dispose before a pending save: pagehide saves the newest snapshot, posts the final position, then nothing', () => {
  withPage('pagehide-save', { clips: [A] }, (page) => {
    page.open().settle();
    page.act('volume', 0.3);
    page.act('seek', 45);
    page.settle();
    take(page);
    assert.strictEqual(saved(page).time, 1.5);
    page.act('seek', 60);
    page.frames(2);
    assert.strictEqual(saved(page).time, 1.5, 'the save waits');
    take(page);
    page.dom.win.fire('pagehide');
    assert.deepStrictEqual(take(page), [{ type: 'pos', clipId: 'A', t: 2, d: 3, ...TAG }]);
    assert.deepStrictEqual(saved(page), {
      volume: 0.3, rate: 1, muted: false, timeMode: 0, stepSize: 'frame', subSize: 100, subBg: 'outline',
      clipId: 'A', time: 2, dismissals: {}, subs: SUBS, onEnd: 'off', session: SESSION_PREFS({ volume: 0.3 }),
    });
    assert.ok(page.app.isDisposed());
    page.send({ type: 'goto', frame: 10 });
    page.send({ type: 'railHandoff', id: 9, rail: {}, fromAutoNext: false });
    page.dom.win.fire('pagehide');
    page.advance(1000);
    assert.deepStrictEqual(take(page), []);
    assert.deepStrictEqual({ timers: page.clock.pending(), frames: page.clock.pendingFrames() }, { timers: 0, frames: 0 });
  });
});

const Session = require('../../media/dist/session-core');
/** Boot env changes that note each part's dispose in `order` (and the final position as 'pos'). */
const spyDisposes = (order, o = {}) => (env) => {
  const spy = (part, name) => { const end = part.dispose.bind(part); part.dispose = () => { order.push(name); end(); }; return part; };
  return {
    ...env,
    vscode: { ...env.vscode, postMessage: (m) => { if (m.type === 'pos') order.push('pos'); env.vscode.postMessage(m); } },
    widgets: {
      ...env.widgets,
      VpeSvelteUi: {
        ...env.widgets.VpeSvelteUi,
        createSvelteMount: (options) => (ctx) => {
          ctx.scope.onDispose(() => order.push('scope'));
          if (o.mountFails && o.mountFails()) throw new Error('mount failed');
          return spy(env.widgets.VpeSvelteUi.createSvelteMount(options)(ctx), 'view');
        },
      },
      VpeSession: {
        ...Session,
        PageSession: class extends Session.PageSession {
          constructor(deps) { super(deps); if (o.sessions) o.sessions.push(this); }
          dispose() { order.push('session'); super.dispose(); }
        },
        VsCodePagePlatform: class extends Session.VsCodePagePlatform { dispose() { order.push('platform'); super.dispose(); } },
        VsCodeWebviewPort: class extends Session.VsCodeWebviewPort { dispose() { order.push('port'); super.dispose(); } },
      },
    },
  };
};

test('dispose: the final position, then the view, its scope, the session, the platform and the port', () => {
  const order = [];
  withPage('dispose-order', { clips: [A], bootEnv: spyDisposes(order) }, (page) => {
    page.open().settle();
    page.act('seek', 30);
    page.settle();
    order.length = 0;
    page.dom.win.fire('pagehide');
    assert.deepStrictEqual(order, ['pos', 'view', 'scope', 'session', 'platform', 'port']);
    assert.deepStrictEqual(page.listenerDiff(), []);
  });
});

test('a boot that throws: the session it made is disposed, and the platform and port listen to nothing', () => {
  const order = [];
  const sessions = [];
  let boots = 0;
  withPage('boot-throws', { clips: [A], bootEnv: spyDisposes(order, { sessions, mountFails: () => ++boots === 2 }) }, (page) => {
    page.open().settle();
    order.length = 0;
    assert.throws(() => page.reboot(), /mount failed/);
    assert.deepStrictEqual(order.filter((x) => x !== 'pos'),
      ['view', 'scope', 'session', 'platform', 'port', 'platform', 'scope', 'session', 'platform', 'port'],
      'the old page, then the platform of the failed boot (a page that never started saves nothing), then the rest newest first');
    assert.strictEqual(sessions[1].receive({ type: 'toast', text: 'late' }), null, 'the session of the failed boot is disposed');
    assert.deepStrictEqual(page.listenerDiff(), [], 'no pagehide, visibilitychange or message listener is left');
    take(page);
    page.send({ type: 'goto', frame: 10 });
    page.dom.win.fire('pagehide');
    assert.deepStrictEqual(take(page), []);
  });
});

/** Boot env changes that make the second boot throw in its platform's constructor, its host connect or its ready. */
const failAt = (at, order, boots) => (env) => {
  const e = spyDisposes(order)(env);
  const second = ++boots.n === 2;
  const Base = e.widgets.VpeSession;
  const boom = () => { throw new Error(`${at} failed`); };
  return {
    ...e,
    widgets: {
      ...e.widgets,
      VpeSession: {
        ...Base,
        VsCodePagePlatform: class extends Base.VsCodePagePlatform {
          constructor(o) { if (second && at === 'platform') boom(); super(o); }
          ready() { if (second && at === 'ready') boom(); super.ready(); }
        },
        VsCodeWebviewPort: class extends Base.VsCodeWebviewPort {
          connect(l) { if (second && at === 'connect' && l) boom(); super.connect(l); }
        },
      },
    },
  };
};

test('a boot that throws anywhere: nothing runs on, nothing listens, the saved position stays', () => {
  for (const at of ['platform', 'connect', 'ready']) {
    const order = [];
    const boots = { n: 0 };
    withPage(`boot-throws-${at}`, { clips: [clip('A', 30, 300)], bootEnv: failAt(at, order, boots) }, (page) => {
      page.open().settle();
      page.act('seek', 120);
      page.settle();
      const storage = page.app.host.storage;
      order.length = 0;
      assert.throws(() => page.reboot(), new RegExp(`${at} failed`));
      assert.strictEqual(order[order.length - 1], 'port', `${at}: the failed boot's port goes last: ${order}`);
      assert.strictEqual(storage.getState().time, 4, `${at}: a page that never finished starting saves nothing`);
      assert.deepStrictEqual(page.listenerDiff(), [], `${at}: no listener is left`);
      page.advance(1000);
      assert.deepStrictEqual({ timers: page.clock.pending(), frames: page.clock.pendingFrames() }, { timers: 0, frames: 0 },
        `${at}: no timer or frame runs on`);
    });
  }
});

test('a decoder whose host throws on release leaves the others released, at dispose and when its tile goes', () => {
  const failingHost = (env) => ({ ...env, createPlayer: (...a) => {
    const p = env.createPlayer(...a);
    if (p.clip && p.clip.id === 'A') p.engineHost = { dispose() { throw new Error('host gone'); } };
    return p;
  } });
  withPage('dispose-host-throws', { clips: [clip('A'), clip('B')], tiles: ['A', 'B'], bootEnv: failingHost }, (page) => {
    page.open().settle();
    const [a, b] = [page.player('A'), page.player('B')];
    page.send({ type: 'removeVideo', clipId: 'A' });
    page.settle();
    assert.deepStrictEqual([page.tab().tiles, a.disposed, b.disposed], [['B'], true, false], 'A goes, B plays on');
    assert.doesNotThrow(() => page.app.dispose());
    assert.deepStrictEqual([a.disposed, b.disposed], [true, true], 'both decoders are released');
    assert.ok(page.posted.some((m) => m.type === 'log' && /engine host A: host gone/.test(m.msg)), 'and the failure is logged');
    assert.deepStrictEqual(page.listenerDiff(), []);
  });
});

test('restore: the saved time belongs to the clock clip, also when it is not the first tile', () => {
  withPage('saved-clock', { clips: [clip('A', 30, 300), clip('B', 25, 250)], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.act('setClock', 'B');
    page.act('seek', 50);
    page.settle();
    page.dom.win.fire('pagehide');
    const s = page.app.host.storage.getState();
    assert.deepStrictEqual([s.clipId, s.time], ['B', 2], 'the clock clip and its time');
  });
});

test('restore: a 0.14.1 snapshot of a Compare page (keyed by the first tile, then its clock) still resumes', () => {
  const state = { volume: 0.85, rate: 1, muted: false, clipId: 'A', time: 2, dismissals: {} };
  withPage('saved-0.14.1-compare', { clips: [clip('A', 30, 300), clip('B', 25, 250)], tiles: ['A', 'B'], state }, (page) => {
    page.open().settle();
    assert.deepStrictEqual([page.clockId(), page.tab().frame], ['A', 60]);
    assert.match(toastText(page), /Resumed at 0:02/);
  });
});

test('restore: a new page reads the saved prefs and resumes at the saved time', () => {
  withPage('restore', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.act('volume', 0.4);
    page.act('seek', 120);
    page.settle();
    page.reboot().open().settle();
    assert.strictEqual(page.ui.getPrefs().volume, 0.4);
    assert.strictEqual(page.tab().frame, 120);
    assert.match(toastText(page), /Resumed at/);
  });
});

test('restore: the webview state 0.14.1 saved, as it wrote it, restores its prefs and resumes at its time', () => {
  const state = {
    volume: 0.4, rate: 1.5, muted: true, timeMode: 2, stepSize: 'frame', subSize: 120, subBg: 'box',
    clipId: 'A', time: 4, dismissals: { reducedRes: true }, subs: { clip: 'A', sel: null, lastOn: null, delayMs: 250 },
    session: { 'vpe.session.prefs': {
      rate: 1.5, volume: 0.4, muted: true, onEnd: 'off', picture: 'fit', transcode: 'auto', railWidth: 240, railColumns: 1,
      railLayout: 'list', subSize: 120, subBg: 'box',
    } },
  };
  withPage('restore-0.14.1', { clips: [clip('A', 30, 300)], state }, (page) => {
    page.open().settle();
    const p = page.ui.getPrefs();
    assert.deepStrictEqual([p.volume, p.rate, p.muted, p.timeMode, p.subSize, p.subBg], [0.4, 1.5, true, 2, 120, 'box']);
    assert.strictEqual(page.tab().frame, 120);
    assert.match(toastText(page), /Resumed at/);
  });
});

test('pauseForTest: pauses a playing page with a toast; a paused one stays quiet', () => {
  withPage('pause-for-test', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.send({ type: 'pauseForTest' });
    assert.doesNotMatch(toastText(page), /ffmpeg is tested/);
    page.act('playPause');
    page.advance(200);
    page.send({ type: 'pauseForTest' });
    assert.strictEqual(page.tab().playing, false);
    assert.match(toastText(page), /Paused while ffmpeg is tested/);
  });
});

done();
