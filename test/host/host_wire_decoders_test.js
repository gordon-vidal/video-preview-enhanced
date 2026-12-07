'use strict';
// node test/run.js unit --grep host_wire_decoders: the session's decoders for what src/ posts to the page (the page
// platform's messages, the Compare tile messages, the page root's own) and the one route each composition root sends
// a raw message down.
// A well-formed message becomes its typed event; a malformed one (wrong types, missing fields, Object keys, non-finite
// numbers, oversized arrays) is ignored or safely defaulted, and nothing throws.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const {
  PLATFORM_WIRE_TYPES, platformWireOf, TILE_MESSAGE_TYPES, tileMessageOf, SESSION_MESSAGE_TYPES, routeHostMessage,
  PAGE_ROOT_TYPES, pageRootMessageOf,
} = require('../../media/dist/session-core');

after(() => finish('host wire decoders: all tests ran'));

const PROTO = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'];
const NOT_RECORDS = [null, undefined, 0, 1, '', 'rail', true, [], [{ type: 'rail' }], () => ({ type: 'rail' })];
const BAD_NUMBERS = [NaN, Infinity, -Infinity, '3', null, {}, [1]];
const owned = (m) => platformWireOf(m);
const wireOf = (m) => {
  const r = platformWireOf(m);
  assert.equal(r.owned, true, JSON.stringify(m));
  return r.wire;
};
const eventOf = (m) => {
  const w = wireOf(m);
  return w && w.type === 'event' ? w.event : null;
};

test('platform: the decoder owns exactly its types, by own key only', () => {
  assert.deepEqual([...PLATFORM_WIRE_TYPES].sort(), [
    'abQuery', 'error', 'exportEnd', 'exportGrab', 'frameCache', 'fullscreenConfirm', 'goto', 'hideReducedResNotice',
    'hideSlowPlaybackNotice', 'pauseForTest', 'playbackPrefs', 'prefs', 'rail', 'railHandoff', 'railHandoffCancel',
    'setVisible', 'status', 'subs',
  ]);
  assert.ok(Object.isFrozen(PLATFORM_WIRE_TYPES));
  for (const type of PROTO) assert.deepEqual(owned({ type }), { owned: false }, type);
  for (const m of NOT_RECORDS) assert.deepEqual(owned(m), { owned: false });
  assert.deepEqual(owned(Object.create({ type: 'status', text: 'x' })), { owned: false }, 'an inherited type is no type');
  for (const type of ['toast', 'openVideo', 'block', 'sessionState', 'notice']) assert.deepEqual(owned({ type }), { owned: false });
});

test('platform: every type, malformed, is owned and goes nowhere; nothing throws', () => {
  const junk = [{}, { prefs: 'x' }, { frame: NaN }, { id: Infinity, frame: 1 }, { pending: 'yes' }, { visible: 1 },
    { text: 7 }, { message: {} }, { files: 'x' }, { tracks: {} }, { op: 'nope' }, { op: 'members' }, { op: 'meta' },
    { id: '' }, { id: NaN }];
  for (const type of PLATFORM_WIRE_TYPES) {
    for (const extra of junk) {
      const m = { ...extra, type };
      assert.doesNotThrow(() => platformWireOf(m), `${type} ${JSON.stringify(extra)}`);
      assert.equal(platformWireOf(m).owned, true);
    }
  }
  for (const m of [{ type: 'status' }, { type: 'error' }, { type: 'subs' }, { type: 'setVisible' }, { type: 'fullscreenConfirm' },
    { type: 'exportGrab' }, { type: 'railHandoff' }, { type: 'railHandoffCancel' }, { type: 'goto' }, { type: 'rail' },
    { type: 'playbackPrefs' }, { type: 'prefs' }, { type: 'exportEnd' }, { type: 'frameCache' }]) {
    assert.equal(wireOf(m), null, `missing fields: ${m.type}`);
  }
});

test('platform: frameCache takes auto or a finite MB, nothing else', () => {
  assert.deepEqual(eventOf({ type: 'frameCache', mb: 'auto' }), { type: 'frameCache', mb: 'auto' });
  assert.deepEqual(eventOf({ type: 'frameCache', mb: 512 }), { type: 'frameCache', mb: 512 });
  for (const mb of [...BAD_NUMBERS, 'Auto', '', true]) assert.equal(wireOf({ type: 'frameCache', mb }), null, JSON.stringify(mb));
});

test('platform: view lifecycle messages take only their own shapes', () => {
  assert.deepEqual(eventOf({ type: 'fullscreenConfirm', pending: true }), { type: 'fullscreenConfirm', pending: true });
  assert.deepEqual(eventOf({ type: 'fullscreenConfirm', pending: false }), { type: 'fullscreenConfirm', pending: false });
  for (const pending of ['yes', 1, 0, '', null, {}, []]) assert.equal(wireOf({ type: 'fullscreenConfirm', pending }), null);
  assert.deepEqual(eventOf({ type: 'setVisible', visible: false }), { type: 'visibility', visible: false, active: true });
  assert.deepEqual(eventOf({ type: 'setVisible', visible: true, active: false }), { type: 'visibility', visible: true, active: false });
  for (const visible of ['false', 0, 1, null]) assert.equal(wireOf({ type: 'setVisible', visible }), null);
  assert.deepEqual(eventOf({ type: 'hideReducedResNotice' }), { type: 'noticeDismissed', kind: 'reducedRes' });
  assert.deepEqual(eventOf({ type: 'hideSlowPlaybackNotice', kind: 'reducedRes' }), { type: 'noticeDismissed', kind: 'slowPlayback' });
  assert.deepEqual(eventOf({ type: 'status', text: '' }), { type: 'openStatus', text: '' });
  assert.deepEqual(eventOf({ type: 'error', message: 'Boom', hint: 7, action: 'setupFfmpeg' }),
    { type: 'openError', message: 'Boom', hint: '', action: { id: 'setupFfmpeg', label: null } });
  assert.deepEqual(eventOf({ type: 'error', message: 'Boom', hint: 'h', action: { id: 'x', label: 'Do' } }),
    { type: 'openError', message: 'Boom', hint: 'h', action: { id: 'x', label: 'Do' } });
  for (const action of ['', {}, { id: '' }, { id: 7, label: 'x' }, [], { label: 'x' }]) {
    assert.equal(eventOf({ type: 'error', message: 'm', action }).action, null, JSON.stringify(action));
  }
  assert.deepEqual(eventOf({ type: 'error', message: 'm', action: { id: 'x', label: {} } }).action, { id: 'x', label: null });
  const proto = JSON.parse('{"type":"error","message":"m","__proto__":{"hint":"inherited","action":"setupFfmpeg"}}');
  assert.deepEqual(eventOf(proto), { type: 'openError', message: 'm', hint: '', action: null }, 'own keys only');
});

test('platform: export, handoff and prefs messages', () => {
  assert.deepEqual(eventOf({ type: 'exportGrab', id: 3, frame: 40, clipId: 'b' }), { type: 'exportGrab', id: 3, frame: 40, clipId: 'b' });
  assert.deepEqual(eventOf({ type: 'exportGrab', id: 3, frame: 40, clipId: 7 }).clipId, null);
  for (const n of BAD_NUMBERS) {
    assert.equal(wireOf({ type: 'exportGrab', id: n, frame: 1 }), null);
    assert.equal(wireOf({ type: 'exportGrab', id: 1, frame: n }), null);
  }
  for (const then of [undefined, 'nope', 'constructor', '__proto__', 'toString', 7]) {
    assert.deepEqual(eventOf({ type: 'abQuery', then }), { type: 'abQuery', then: 'exportRange' }, String(then));
  }
  assert.deepEqual(eventOf({ type: 'abQuery', then: 'ffmpeg' }), { type: 'abQuery', then: 'ffmpegRange' });
  assert.deepEqual(wireOf({ type: 'railHandoff', id: 'h1', onEnd: 'loop', rail: { open: true }, fromAutoNext: 'yes' }),
    { type: 'handoff', id: 'h1', carry: { onEnd: 'loop', rail: { open: true } }, fromAutoNext: false });
  assert.deepEqual(wireOf({ type: 'railHandoff', id: 0, onEnd: 'constructor', rail: [1] }),
    { type: 'handoff', id: 0, carry: null, fromAutoNext: false });
  for (const id of ['', NaN, Infinity, null, {}, true]) {
    assert.equal(wireOf({ type: 'railHandoff', id }), null);
    assert.equal(wireOf({ type: 'railHandoffCancel', id }), null);
  }
  assert.deepEqual(wireOf({ type: 'railHandoffCancel', id: 4 }), { type: 'handoffCancel', id: 4 });
  assert.equal(wireOf({ type: 'playbackPrefs', prefs: { rate: 'fast', __proto__: { rate: 2 } } }), null);
  assert.equal(wireOf({ type: 'goto', frame: Infinity }), null);
});

test('platform: rail and subs keep their bounds', () => {
  const wire = wireOf({ type: 'rail', op: 'pos', index: 2, count: 5 });
  assert.deepEqual(wire, { type: 'rail', event: { type: 'pos', index: 2, count: 5 } });
  assert.equal(wireOf({ type: 'rail', op: 'constructor' }), null);
  const many = Array.from({ length: 5000 }, (_, i) => ({ name: `s${i}.srt`, data: 'x' }));
  const subs = eventOf({ type: 'subs', files: many });
  assert.equal(subs.type, 'subtitleFiles');
  assert.ok(Array.isArray(subs.files));
  const junkFiles = eventOf({ type: 'subs', files: [null, 7, 'x', { name: 7 }, { name: 'a.srt', data: {} }, { toString: 1 }] });
  assert.deepEqual(junkFiles.files, [], 'no file without a name and text');
  assert.deepEqual(eventOf({ type: 'subs', files: [], select: true }).origin, 'loaded');
  assert.deepEqual(eventOf({ type: 'subs', files: [], restore: true }).origin, 'restored');
  assert.deepEqual(eventOf({ type: 'subs', files: [], clipId: 7 }).clipId, null);
});

test('tiles: openVideo, replaceTile and removeVideo carry the session event and what the view reads', () => {
  assert.deepEqual([...TILE_MESSAGE_TYPES].sort(), ['openVideo', 'removeVideo', 'replaceTile']);
  assert.deepEqual(tileMessageOf({ type: 'openVideo', clipId: 'b', label: 'b.mp4', compare: true, clip: { fps: 25 } }), {
    type: 'openVideo', label: 'b.mp4', replace: false, forceNewTab: false,
    event: { type: 'openVideo', clip: { id: 'b', name: 'b.mp4', fps: 25 }, compare: true },
  });
  const r = tileMessageOf({ type: 'replaceTile', oldId: 'a', newId: 'c', autoPlay: true, reload: 'yes' });
  assert.deepEqual(r, {
    type: 'replaceTile', label: null, event: { type: 'replaceTile', oldId: 'a', clip: { id: 'c', name: 'c' }, autoPlay: true, reload: false },
  });
  assert.deepEqual(tileMessageOf({ type: 'removeVideo', clipId: 'a' }), { type: 'removeVideo', event: { type: 'removeVideo', clipId: 'a' } });
  assert.deepEqual(tileMessageOf({ type: 'openVideo', clipId: 'b', replace: 'yes', forceNewTab: 1, compare: 1 }), {
    type: 'openVideo', label: null, replace: false, forceNewTab: false,
    event: { type: 'openVideo', clip: { id: 'b', name: 'b' }, compare: false },
  });
});

test('tiles: malformed messages are no tile message, and nothing throws', () => {
  for (const m of NOT_RECORDS) assert.equal(tileMessageOf(m), null);
  for (const type of PROTO) assert.equal(tileMessageOf({ type, clipId: 'a' }), null);
  for (const m of [
    { type: 'openVideo' }, { type: 'openVideo', clipId: '' }, { type: 'openVideo', clipId: 7 },
    { type: 'replaceTile', newId: 'b' }, { type: 'replaceTile', oldId: 'a' }, { type: 'replaceTile', oldId: {}, newId: 'b' },
    { type: 'removeVideo' }, { type: 'removeVideo', clipId: '' }, { type: 'removeVideo', clipId: ['a'] },
    { type: 'toast', text: 'x' }, { type: 'sessionState', clips: [] }, { type: 'capture', on: true },
  ]) assert.equal(tileMessageOf(m), null, JSON.stringify(m));
  const t = tileMessageOf({ type: 'openVideo', clipId: 'a', label: {}, clip: { fps: NaN, frames: Infinity, width: '9' } });
  assert.deepEqual([t.label, t.event.clip], [null, { id: 'a', name: 'a' }], 'non-finite numbers and a non-string label drop');
  const proto = JSON.parse('{"type":"openVideo","clipId":"a","__proto__":{"label":"inherited","compare":true}}');
  assert.deepEqual([tileMessageOf(proto).label, tileMessageOf(proto).event.compare], [null, false]);
});

test('route: the platform, then the session\'s own types, then the view hears tile messages, decoded', () => {
  assert.deepEqual([...SESSION_MESSAGE_TYPES].sort(), ['capture', 'fullscreen', 'toast']);
  const got = [];
  const to = {
    platform: { receive: (m) => { got.push(['platform', m.type]); return m.type === 'status'; } },
    session: { receive: (m) => { got.push(['session', m.type]); } },
    view: { onTileMessage: (t) => { got.push(['view', t.type]); } },
  };
  routeHostMessage({ type: 'status', text: 'x' }, to);
  routeHostMessage({ type: 'toast', text: 'x' }, to);
  routeHostMessage({ type: 'removeVideo', clipId: 'a' }, to);
  routeHostMessage({ type: 'removeVideo', clipId: 7 }, to);
  for (const type of PROTO) routeHostMessage({ type }, to);
  for (const m of NOT_RECORDS) routeHostMessage(m, to);
  routeHostMessage(Object.create({ type: 'toast' }), to);
  assert.deepEqual(got, [
    ['platform', 'status'], ['platform', 'toast'], ['session', 'toast'], ['platform', 'removeVideo'], ['view', 'removeVideo'],
    ['platform', 'removeVideo'], ...PROTO.map((type) => ['platform', type]),
  ]);
});

test('page root: sessionState keeps the host order, at most 16 clips, own keys only', () => {
  assert.deepEqual([...PAGE_ROOT_TYPES].sort(), ['exactFrame', 'frame', 'libav', 'open', 'sessionState', 'stream']);
  const clips = Array.from({ length: 40 }, (_, i) => ({ clipId: `c${i}`, label: `c${i}.mp4`, fps: 25 }));
  const s = pageRootMessageOf({ type: 'sessionState', clips, order: ['c3', 'zz', 'c3', 7, 'c1'], capture: 'yes', maxVideos: 4.5 });
  assert.equal(s.clips.length, 16, 'no more clips than the page has tile keys');
  assert.deepEqual(s.ids.slice(0, 3), ['c3', 'c1', 'c0']);
  assert.deepEqual([s.capture, s.maxVideos], [null, null]);
  assert.deepEqual(s.clips[0], { clipId: 'c0', label: 'c0.mp4', clip: { clipId: 'c0', label: 'c0.mp4', fps: 25 } });
  const junk = pageRootMessageOf({ type: 'sessionState', clips: [null, 'A', { clipId: '' }, { id: 7 }, { clipId: 'A' }, { clipId: 'A' },
    JSON.parse('{"clipId":"B","__proto__":{"polluted":1},"constructor":{"x":1}}')], order: 'A', maxVideos: Infinity });
  assert.deepEqual(junk.clips.map((c) => c.clipId), ['A', 'B'], 'no id, no clip; a repeated id once');
  assert.deepEqual(Object.keys(junk.clips[1].clip), ['clipId'], 'no key that reaches a prototype');
  assert.equal(({}).polluted, undefined);
  assert.deepEqual(pageRootMessageOf({ type: 'sessionState' }).clips, []);
  const odd = pageRootMessageOf({ type: 'sessionState', clips: [{ clipId: 'A', frames: { toString: 0 }, fps: '25', width: 640 }] });
  assert.deepEqual(odd.clips[0].clip, { clipId: 'A', width: 640 }, 'a number src/ sends is a finite number or nothing');
  assert.doesNotThrow(() => Number(odd.clips[0].clip.frames ?? 0));
  assert.deepEqual(pageRootMessageOf({ type: 'sessionState', goto: { frame: 3 }, savedPos: 1 }).start, { goto: { frame: 3 }, savedPos: 1 });
});

test('page root: frame, libav, exactFrame and stream drop what their readers cannot use', () => {
  const data = new Uint8Array([1, 2]);
  assert.deepEqual(pageRootMessageOf({ type: 'frame', key: 'S', index: 3, data, req: 9 }), { type: 'frame', key: 'S', index: 3, data, req: 9 });
  for (const bad of [{ index: -1, data }, { index: 1.5, data }, { index: Infinity, data }, { index: '3', data }, { index: 3 },
    { index: 3, data: 'jpeg' }, { index: 3, data: [1, 2] }, { index: 3, data: { length: 1e9 } }]) {
    assert.equal(pageRootMessageOf({ type: 'frame', ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(pageRootMessageOf({ type: 'frame', index: 0, data: data.buffer }).data.byteLength, 2, 'an ArrayBuffer reads as bytes');
  assert.equal(pageRootMessageOf({ type: 'frame', index: 0, data, req: NaN }).req, null);
  assert.deepEqual(pageRootMessageOf({ type: 'libav', clipId: 7, key: 'K', index: -2, meta: {} }),
    { type: 'libav', key: 'K', index: null, meta: {} });
  for (const meta of [undefined, [1], 'x']) assert.equal(pageRootMessageOf({ type: 'libav', meta }), null, 'src/ always sends a meta');
  const meta = pageRootMessageOf({ type: 'libav', meta: JSON.parse('{"native":true,"__proto__":{"url":true}}') }).meta;
  assert.deepEqual([meta.native, meta.url], [true, undefined]);
  for (const reqId of [undefined, 1.5, NaN, '1', Infinity]) assert.equal(pageRootMessageOf({ type: 'exactFrame', reqId }), null);
  assert.deepEqual(pageRootMessageOf({ type: 'exactFrame', clipId: 'A', reqId: 2, png: 'x' }).reply,
    { type: 'exactFrame', clipId: 'A', reqId: 2, png: 'x' });
  const variants = Array.from({ length: 500 }, (_, id) => ({ id, width: 1, height: 1, bandwidth: 1, codecs: 'x'.repeat(200) }));
  const q = pageRootMessageOf({ type: 'stream', clipId: 'A', quality: { pick: 'nope', current: -1, variants } }).quality;
  // No cap of its own on the list: the host posts every variant; codecs as the host cuts them (80).
  assert.deepEqual([q.pick, q.current, q.variants.length, q.variants[0].codecs.length], [null, null, 500, 80]);
  assert.equal(pageRootMessageOf({ type: 'stream' }).quality, null, 'no quality: the stream has one variant again');
  for (const quality of [[], 'x', { variants: 'x' }, { variants: {} }]) assert.equal(pageRootMessageOf({ type: 'stream', quality }).quality, null);
  for (const m of NOT_RECORDS) assert.equal(pageRootMessageOf(m), null);
  for (const type of PROTO) assert.equal(pageRootMessageOf({ type }), null);
  assert.equal(pageRootMessageOf(Object.create({ type: 'open' })), null);
});
