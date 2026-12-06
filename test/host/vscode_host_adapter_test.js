'use strict';
// node test/run.js unit --grep vscode_host_adapter: the session's VS Code host (media/session/VsCodeHostAdapter.ts)
// through IPlatformHost: HostCommands out as the wire messages src/unified-session.js reads, the host's wire
// messages in as HostEvents, the webview's saved state as storage. Also: a SessionController over it.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { VsCodeHostAdapter, VSCODE_DESKTOP, PageMediaEngineAdapter, SessionController } = require('../../media/dist/session-core');
const { createVirtualClock } = require('../lib/virtual-clock');

/** A wire port that records what was posted, with a webview state like vscode.getState / setState. */
function port(state) {
  const posted = [];
  let saved = state;
  return {
    posted,
    saved: () => saved,
    post: (m) => posted.push(m),
    storage: { getState: () => saved, setState: (s) => { saved = JSON.parse(JSON.stringify(s)); } },
  };
}

function setup(o = {}) {
  const p = port(o.state);
  const host = new VsCodeHostAdapter({ port: p, ...o });
  const events = [];
  host.subscribe((e) => events.push(e));
  return { p, host, events };
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('capabilities: the VS Code desktop by default, overridable, frozen', () => {
  assert.deepStrictEqual({ ...setup().host.capabilities }, { ...VSCODE_DESKTOP });
  const { host } = setup({ capabilities: { folderRail: false, maxVideos: 4 } });
  assert.deepStrictEqual({ ...host.capabilities }, { ...VSCODE_DESKTOP, folderRail: false, maxVideos: 4 });
  assert.ok(Object.isFrozen(host.capabilities));
});

test('every HostCommand goes out as its wire message, once', () => {
  const { p, host } = setup();
  const commands = [
    [{ type: 'ready' }, { type: 'ready' }],
    [{ type: 'tiles', tiles: ['a', 'b'], current: 'b' }, { type: 'tiles', tiles: ['a', 'b'], current: 'b' }],
    [{ type: 'pickVideo', exclude: ['a'] }, { type: 'pickVideo', exclude: ['a'] }],
    [{ type: 'tileOrder', order: ['b', 'a'], current: 'a' }, { type: 'tileOrder', order: ['b', 'a'], current: 'a' }],
    [{ type: 'replaceVideo', oldId: 'a', exclude: ['a', 'b'] }, { type: 'replaceVideo', oldId: 'a', exclude: ['a', 'b'] }],
    [{ type: 'capture', on: true }, { type: 'capture', on: true }],
    [{ type: 'leaveCompare', keepId: 'b', t: 2.5 }, { type: 'leaveCompare', keepId: 'b', t: 2.5 }],
    [{ type: 'neighbour', direction: -1, auto: false }, { type: 'neighbour', d: -1, auto: false }],
    [{ type: 'fullscreen' }, { type: 'fullscreen' }],
    [{ type: 'transcodePref', mode: 'always' }, { type: 'transcodePref', mode: 'always' }],
    [{ type: 'setupFfmpeg' }, { type: 'action', id: 'setupFfmpeg' }],
    [{ type: 'copyText', text: 'A 0:01.000' }, { type: 'copyText', text: 'A 0:01.000' }],
    [{ type: 'noticeAction', noticeId: 'slow', actionId: 'setupFfmpeg' }, { type: 'action', id: 'setupFfmpeg', noticeId: 'slow' }],
    [{ type: 'position', clipId: 'a', seconds: 3, duration: 10 }, { type: 'pos', clipId: 'a', t: 3, d: 10 }],
  ];
  for (const [command] of commands) host.send(command);
  assert.deepStrictEqual(p.posted, commands.map(([, wire]) => wire));
});

test('a sent list is a copy: changing the command afterwards changes nothing', () => {
  const { p, host } = setup();
  const tiles = ['a'];
  host.send({ type: 'tiles', tiles, current: 'a' });
  tiles.push('b');
  assert.deepStrictEqual(p.posted[0].tiles, ['a']);
});

test("ready: 'page' leaves the page's own ready alone (no second one)", () => {
  const { p, host } = setup({ ready: 'page' });
  host.send({ type: 'ready' });
  host.send({ type: 'capture', on: false });
  assert.deepStrictEqual(p.posted, [{ type: 'capture', on: false }]);
});

test('the host messages the session reads come in as HostEvents', () => {
  const { host, events } = setup();
  const clip = { clipId: 'b', label: 'b.mp4', fps: 25, frames: 250, duration: 10, width: 640, height: 360, hasAudio: false, codec: 'h264', size: 9 };
  const wire = [
    [{ type: 'sessionState', clips: [{ clipId: 'a', label: 'a.mp4', fps: 0 }, clip], order: ['b', 'a'], capture: true, maxVideos: 6, sourceKind: 'file' },
      { type: 'sessionState', clips: [{ id: 'a', name: 'a.mp4', fps: 0 }, { id: 'b', name: 'b.mp4', fps: 25, frames: 250, duration: 10, width: 640, height: 360, hasAudio: false, codec: 'h264' }],
        order: ['b', 'a'], capture: true, maxVideos: 6 }],
    [{ type: 'openVideo', clipId: 'b', label: 'B', clip, compare: true }, { type: 'openVideo', clip: { id: 'b', name: 'B', fps: 25, frames: 250, duration: 10, width: 640, height: 360, hasAudio: false, codec: 'h264' }, compare: true }],
    [{ type: 'openVideo', clipId: 'c' }, { type: 'openVideo', clip: { id: 'c', name: 'c' }, compare: false }],
    [{ type: 'replaceTile', oldId: 'a', newId: 'c', label: 'c.mp4', autoPlay: true }, { type: 'replaceTile', oldId: 'a', clip: { id: 'c', name: 'c.mp4' }, autoPlay: true, reload: false }],
    [{ type: 'removeVideo', clipId: 'b' }, { type: 'removeVideo', clipId: 'b' }],
    [{ type: 'capture', on: false }, { type: 'capture', on: false }],
    [{ type: 'toast', text: 'Hi', ms: 2000 }, { type: 'toast', text: 'Hi', ms: 2000 }],
    [{ type: 'toast', text: 'Hi' }, { type: 'toast', text: 'Hi' }],
    [{ type: 'notice', notice: { id: 'n', priority: 'warning', text: 'Slow', actions: [{ id: 'x', label: 'X' }, { id: 7 }] } },
      { type: 'notice', notice: { id: 'n', priority: 'warning', text: 'Slow', actions: [{ id: 'x', label: 'X' }], dismissible: true } }],
    [{ type: 'hideNotice', id: 'n' }, { type: 'hideNotice', id: 'n' }],
    [{ type: 'fullscreen', active: true }, { type: 'fullscreen', active: true }],
    [{ type: 'goto', clipId: 'a', frame: 13 }, { type: 'goto', clipId: 'a', frame: 12 }],
    [{ type: 'goto', frame: 4 }, { type: 'goto', frame: 3 }],
    [{ type: 'prefs', prefs: { rate: 2, picMode: 'fill', transcodeMode: 'off', stepSize: '1' } }, { type: 'prefs', prefs: { rate: 2, picture: 'fill', transcode: 'off' } }],
    [{ type: 'playbackPrefs', prefs: { volume: 0.5, muted: false } }, { type: 'prefs', prefs: { volume: 0.5, muted: false } }],
  ];
  for (const [m, want] of wire) assert.deepStrictEqual(host.receive(m), want, m.type);
  assert.deepStrictEqual(events, wire.map(([, want]) => want));
});

test('goto: a link names frames from 1 (frame 1 is the first, session frame 0); a time-only link waits for the page', () => {
  const { host } = setup();
  assert.deepStrictEqual(host.receive({ type: 'goto', frame: 1 }), { type: 'goto', frame: 0 });
  assert.deepStrictEqual(host.receive({ type: 'goto', clipId: 'a', frame: 13 }), { type: 'goto', clipId: 'a', frame: 12 });
  assert.strictEqual(host.receive({ type: 'goto', frame: 0 }), null, 'no frame 0 in a link');
  assert.strictEqual(host.receive({ type: 'goto', frame: 2.5 }), null);
  // Seconds need the clip's frame rate, which the page knows: not a session event (yet).
  assert.strictEqual(host.receive({ type: 'goto', mode: 't', t: 3 }), null);
});

test('everything else is not a session event: null, and no listener hears it', () => {
  const { host, events } = setup();
  for (const m of [null, 'x', {}, { type: 'rail', op: 'list' }, { type: 'openVideo' }, { type: 'replaceTile', oldId: 'a' },
    { type: 'capture' }, { type: 'toast', text: '' }, { type: 'goto', t: 3 }, { type: 'prefs', prefs: { stepSize: 1 } },
    { type: 'notice', notice: { id: 'n' } }, { type: 'removeVideo', clipId: 4 }]) {
    assert.strictEqual(host.receive(m), null, JSON.stringify(m));
  }
  assert.deepStrictEqual(events, []);
});

test("storage: the session's keys sit in their own field of the webview state, the page's fields stay", () => {
  const { p, host } = setup({ state: { clipId: 'a', time: 4, session: { old: 1 } } });
  assert.strictEqual(host.storage.read('old'), 1);
  assert.strictEqual(host.storage.read('nope'), undefined);
  host.storage.write('vpe.session.prefs', { rate: 2, muted: false });
  assert.deepStrictEqual(p.saved(), { clipId: 'a', time: 4, session: { old: 1, 'vpe.session.prefs': { rate: 2, muted: false } } });
  assert.deepStrictEqual(host.storage.read('vpe.session.prefs'), { rate: 2, muted: false });
});

test('storage: no saved state, or one that throws, reads nothing and never throws', () => {
  const none = new VsCodeHostAdapter({ port: { post() {} } });
  assert.strictEqual(none.storage.read('k'), undefined);
  none.storage.write('k', 1);
  const broken = new VsCodeHostAdapter({ port: { post() {}, storage: { getState() { throw new Error('gone'); }, setState() { throw new Error('gone'); } } } });
  assert.strictEqual(broken.storage.read('k'), undefined);
  broken.storage.write('k', 1);
});

test('a port that throws (the panel is closing) never throws back', () => {
  const host = new VsCodeHostAdapter({ port: { post() { throw new Error('closed'); } } });
  host.send({ type: 'capture', on: true });
});

test('dispose: nothing goes out or comes in afterwards; unsubscribe stops one listener', () => {
  const { p, host, events } = setup();
  const other = [];
  const off = host.subscribe((e) => other.push(e));
  off();
  host.receive({ type: 'capture', on: true });
  assert.strictEqual(other.length, 0);
  assert.strictEqual(events.length, 1);
  host.dispose();
  host.send({ type: 'capture', on: false });
  assert.strictEqual(host.receive({ type: 'capture', on: false }), null);
  assert.deepStrictEqual(p.posted, []);
  assert.strictEqual(events.length, 1);
  host.subscribe((e) => other.push(e))();
});

test('a session over it: host messages drive Compare, its commands reach the wire once', () => {
  const p = port({});
  const host = new VsCodeHostAdapter({ port: p, ready: 'page' });
  const s = new SessionController({ engine: new PageMediaEngineAdapter({ setAudioRouting: () => {}, planChanged: () => {} }), host, scheduler: createVirtualClock() });
  host.receive({ type: 'sessionState', clips: [{ clipId: 'a', label: 'a.mp4', fps: 25, frames: 250 }], order: ['a'], capture: false, maxVideos: 8 });
  host.receive({ type: 'openVideo', clipId: 'b', label: 'b.mp4', clip: { fps: 25, frames: 250 }, compare: true });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['a', 'b']);
  assert.strictEqual(s.chrome.value.toast.text, 'Added b.mp4 (2 videos)');
  s.execute({ type: 'swapSides' });
  s.execute({ type: 'toggleCapture' });
  s.execute({ type: 'showToast', text: 'Copied', ms: 60000 });
  assert.deepStrictEqual(s.chrome.value.toast, { id: s.chrome.value.toast.id, text: 'Copied', ms: 10000 });
  assert.deepStrictEqual(p.posted, [
    { type: 'tiles', tiles: ['a'], current: 'a' },
    { type: 'tiles', tiles: ['a', 'b'], current: 'a' },
    { type: 'tileOrder', order: ['b', 'a'], current: 'a' },
    { type: 'tiles', tiles: ['b', 'a'], current: 'a' },
    { type: 'capture', on: true },
  ]);
  s.dispose();
});

let failed = 0;
for (const c of cases) {
  try {
    c.fn();
    console.log(`ok   ${c.name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${c.name}\n${err && err.stack}`);
  }
}
if (failed) {
  console.error(`${failed} of ${cases.length} adapter cases failed`);
  process.exitCode = 1;
} else {
  finish(`vscode_host_adapter: ${cases.length} cases passed`);
}
