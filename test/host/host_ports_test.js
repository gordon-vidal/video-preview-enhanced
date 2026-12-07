'use strict';
// The Svelte player's ports over the legacy view (media/session/HostPorts.ts): each publishes only a change, the track
// controls bind the subtitle session once the view made it, step the delay in the session's own units and let go of
// every subscription on dispose.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('host ports: all tests ran'));
const { PolledValue, TranscodePort, TrackPort, ToolListPort, QuickActionListPort, SubtitleSession, SubtitleSettings, SUB_DELAY_STEP_MS, languageBadge } =
  require('../../media/dist/session-core');

const subtitleSession = () => new SubtitleSession({
  decoders: { selectEmbedded() {} }, feedback: { toast() {}, log() {} }, settings: new SubtitleSettings(), uiLocale: 'en',
});

function audioSource() {
  const listeners = new Set();
  const src = {
    list: [{ id: '1', label: 'English', short: 'EN' }, { id: '2', label: 'Deutsch', short: 'DE' }],
    activeId: '1',
    picked: [],
    audioTracks: () => ({ list: src.list, activeId: src.activeId }),
    pickAudio: (id) => { src.picked.push(id); src.activeId = String(id); for (const fn of listeners) fn(); return true; },
    onAudioChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    listeners,
  };
  return src;
}

test('a polled value publishes only a change', () => {
  let n = 0;
  let v = { a: 1 };
  const polled = new PolledValue(() => v, (x, y) => x.a === y.a);
  const off = polled.state.subscribe(() => { n++; });
  polled.refresh();
  polled.refresh();
  assert.equal(n, 1, 'the first call only');
  v = { a: 2 };
  polled.refresh();
  assert.equal(n, 2);
  assert.equal(polled.state.value.a, 2);
  off();
});

test('the transcode port forwards each control and re-reads the status after it', () => {
  const calls = [];
  let status = { active: false, height: 0, resolution: 0, defaultResolution: 0, sourceHeight: 2160, maxBitrateMbps: 0 };
  const port = new TranscodePort({
    status: () => status,
    setResolution: (h) => { calls.push(['res', h]); status = { ...status, resolution: h }; },
    saveDefaultResolution: (h) => { calls.push(['save', h]); status = { ...status, defaultResolution: h }; },
    setMaxBitrate: (m) => { calls.push(['mbps', m]); status = { ...status, maxBitrateMbps: m }; },
    useOriginal: () => calls.push(['original']),
  });
  port.setResolution(1080);
  port.saveDefaultResolution(720);
  port.setMaxBitrate(12);
  port.useOriginal();
  assert.deepEqual(calls, [['res', 1080], ['save', 720], ['mbps', 12], ['original']]);
  assert.deepEqual(port.state.value, { ...status });
  const before = port.state.value;
  port.refresh();
  assert.equal(port.state.value, before, 'the same status keeps its object');
  status = { ...status, active: true, height: 1080, pipeline: 'NVENC H.264 · 1080p' };
  port.refresh();
  assert.equal(port.state.value.pipeline, 'NVENC H.264 · 1080p');
});

test('track controls: audio and subtitles in one state, a subtitle session made later is bound on refresh', () => {
  const audio = audioSource();
  let subs = null;
  const port = new TrackPort({ audio, subtitles: () => subs });
  assert.deepEqual(port.state.value.subtitles, [], 'no subtitle session yet: nothing, and no throw');
  port.selectSubtitle('x');
  port.adjustSubtitleDelay(1);
  port.resetSubtitleDelay();
  assert.equal(port.state.value.activeAudioId, '1');
  port.selectAudio('2');
  assert.deepEqual(audio.picked, ['2']);
  assert.equal(port.state.value.activeAudioId, '2', 'the audio change reached the state');

  subs = subtitleSession();
  port.refresh();
  subs.setClip('A');
  subs.onEmbeddedTracks('A', [{ id: 4, codec: 'subrip', lang: 'eng', kind: 'text' }]);
  const rows = port.state.value.subtitles;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, 'English');
  assert.equal(rows[0].short, 'EN', 'the CC badge: the track language, short');
  port.selectSubtitle(rows[0].id);
  assert.equal(port.state.value.activeSubtitleId, rows[0].id);
  port.selectSubtitle(null);
  assert.equal(port.state.value.activeSubtitleId, null);

  port.adjustSubtitleDelay(0.1);
  assert.equal(subs.state.value.delayMs, 100, `${0.1 * 1000 / SUB_DELAY_STEP_MS} steps of ${SUB_DELAY_STEP_MS} ms`);
  assert.equal(port.state.value.subtitleDelaySec, 0.1);
  port.adjustSubtitleDelay(-0.05);
  assert.equal(port.state.value.subtitleDelaySec, 0.05);
  port.adjustSubtitleDelay(0.01);
  assert.equal(port.state.value.subtitleDelaySec, 0.05, 'under one step: no change');
  port.resetSubtitleDelay();
  assert.equal(port.state.value.subtitleDelaySec, 0);
  subs.dispose();
  port.dispose();
});

test('dispose lets go of the audio listener and the subtitle subscription, and ignores later calls', () => {
  const audio = audioSource();
  const subs = subtitleSession();
  let loads = 0;
  const port = new TrackPort({ audio, subtitles: () => subs, loadSubtitleFile: () => { loads++; } });
  port.loadSubtitleFile();
  assert.equal(audio.listeners.size, 1);
  port.dispose();
  assert.equal(audio.listeners.size, 0);
  const before = port.state.value;
  subs.adjustDelay(4);
  port.selectAudio('2');
  port.loadSubtitleFile();
  assert.equal(port.state.value, before, 'no update after dispose');
  assert.deepEqual(audio.picked, []);
  assert.equal(loads, 1);
  port.dispose();
  subs.dispose();
});

test('the tool list publishes a row change (active flag) but not a fresh closure', () => {
  let on = false;
  const port = new ToolListPort(() => [{ id: 'scopes', label: 'Scopes', shortcut: 'W', active: on, run: () => {} }]);
  const first = port.state.value;
  port.refresh();
  assert.equal(port.state.value, first);
  on = true;
  port.refresh();
  assert.equal(port.state.value[0].active, true);
});

test('language badges: ISO 639-2 and region tags become the two-letter code', () => {
  assert.equal(languageBadge('eng'), 'EN');
  assert.equal(languageBadge('jpn'), 'JA');
  assert.equal(languageBadge('en-US'), 'EN');
  assert.equal(languageBadge('und'), '');
  assert.equal(languageBadge(null), '');
});

test('quick action rows are re-read on refresh and publish only a change', () => {
  let single = true;
  const port = new QuickActionListPort(() => [
    { id: 'copy-frame', group: 'Frame', label: 'Copy frame', run: () => {} },
    ...(single ? [{ id: 'export-clip-ab', group: 'A–B range', label: 'Export A–B clip…', run: () => {} }] : []),
  ]);
  const first = port.state.value;
  port.refresh();
  assert.equal(port.state.value, first, 'same rows (new closures): no publish');
  single = false;
  port.refresh();
  assert.deepEqual(port.state.value.map((a) => a.id), ['copy-frame']);
});

test('inspection state: switches re-read the tools, the stats sink publishes only new text and hides', () => {
  const { InspectionStatePort } = require('../../media/dist/session-core');
  const calls = [];
  let view = { scopes: null, inspector: null, stats: false, xray: false, xrayAvailable: true, multi: false };
  const tools = {
    view: () => view,
    setScopes: (m) => { calls.push(['setScopes', m]); view = { ...view, scopes: m }; },
    setInspector: (m) => { calls.push(['setInspector', m]); view = { ...view, inspector: m }; },
    toggleStats: () => { calls.push(['toggleStats']); view = { ...view, stats: !view.stats }; },
    toggleXray: () => { calls.push(['toggleXray']); view = { ...view, xray: !view.xray }; },
    stepKey: (d) => calls.push(['stepKey', d]),
    pickAt: (x, y) => { calls.push(['pickAt', x, y]); return !!view.inspector; },
  };
  let source = null;
  const port = new InspectionStatePort(() => source);
  assert.equal(port.state.value.scopes, null, 'no tools yet: all off');
  assert.equal(port.pickAt(1, 2), false);
  port.setScopes('parade');
  assert.deepEqual(calls, [], 'no tools: nothing to call');
  source = tools;
  let n = 0;
  const off = port.state.subscribe(() => { n++; });
  port.setScopes('parade');
  port.setInspector('loupe');
  port.toggleStats();
  port.toggleXray();
  port.stepKey(-1);
  assert.equal(port.pickAt(3, 4), true);
  assert.deepEqual(port.state.value, { scopes: 'parade', inspector: 'loupe', stats: true, xray: true, xrayAvailable: true, multi: false });
  const published = n;
  port.refresh();
  assert.equal(n, published, 'an unchanged view is not published again');
  let texts = 0;
  const offText = port.statsText.subscribe(() => { texts++; });
  port.set('frame 1');
  port.set('frame 1');
  port.set('frame 2');
  assert.equal(port.statsText.value, 'frame 2');
  assert.equal(texts, 3, 'the first read, then two changes');
  port.hide();
  assert.equal(port.statsText.value, '');
  off();
  offText();
  assert.deepEqual(calls.map((c) => c[0]), ['setScopes', 'setInspector', 'toggleStats', 'toggleXray', 'stepKey', 'pickAt']);
});

test('media info: Compare tabs, select and Use original re-read; Copy gets the facts shown', () => {
  const { MediaInfoPort } = require('../../media/dist/session-core');
  const facts = [
    { title: 'a.mp4', sub: '1080p', rows: [['Video', 'H.264']] },
    { title: 'b.mkv', sub: '720p', rows: [['Video', 'HEVC']] },
  ];
  let sel = 0;
  let transcoded = true;
  const copied = [];
  const port = new MediaInfoPort({
    read: () => ({ facts: { ...facts[sel], rows: facts[sel].rows.map((r) => [...r]) }, tabs: ['A', 'B'], sel, transcoded }),
    select: (i) => { sel = i; },
    copy: (f) => copied.push(f.title),
    useOriginal: () => { transcoded = false; },
  });
  let n = 0;
  const off = port.state.subscribe(() => { n++; });
  port.refresh();
  assert.equal(n, 1, 'fresh rows with the same values are no change');
  port.select(1);
  assert.equal(port.state.value.facts.title, 'b.mkv');
  assert.deepEqual(port.state.value.tabs, ['A', 'B']);
  port.copy();
  assert.deepEqual(copied, ['b.mkv']);
  port.useOriginal();
  assert.equal(port.state.value.transcoded, false);
  assert.equal(n, 3);
  off();
});

test('quality: the stream variants publish on change; a pick re-reads; a file has none', () => {
  const { QualityPort } = require('../../media/dist/session-core');
  let q = null;
  const picks = [];
  const port = new QualityPort({ read: () => q, pick: (p) => { picks.push(p); if (q) q = { ...q, pick: p }; } });
  assert.equal(port.state.value, null);
  q = { variants: [{ id: 0, height: 360, bandwidth: 9e5 }, { id: 1, height: 720, bandwidth: 3e6 }], current: 1, pick: 'auto' };
  port.refresh();
  const first = port.state.value;
  q = { ...q, variants: q.variants.map((v) => ({ ...v })) };
  port.refresh();
  assert.equal(port.state.value, first, 'the same variants in new objects: no publish');
  port.pick(0);
  assert.deepEqual(picks, [0]);
  assert.equal(port.state.value.pick, 0);
});

test('source actions: open URL and system player go to the host; the external row follows the file', () => {
  const { SourcePort } = require('../../media/dist/session-core');
  let local = true;
  const sent = [];
  const port = new SourcePort({ canExternal: () => local, openUrl: () => sent.push('openUrl'), openExternal: () => sent.push('external') });
  assert.equal(port.canExternal.value, true);
  local = false;
  port.refresh();
  assert.equal(port.canExternal.value, false);
  port.openUrl();
  port.openExternal();
  assert.deepEqual(sent, ['openUrl', 'external']);
});

test('legacy transcode: one video picks for its clip, Compare for every transcoded tile; the saved default stays apart', () => {
  const { LegacyTranscode } = require('../../media/dist/session-core');
  const prefs = { transcodeMode: 'auto', transcodeMaxBitrate: 0, transcodeRes: 0 };
  let tiles = ['a'];
  let info = { a: { clipId: 'a', transcode: { h: 720, label: 'NVENC' }, stream: { sourceHeight: 2160 } } };
  const sent = [];
  let changed = 0;
  const tc = new LegacyTranscode({
    prefs, tiles: () => tiles, clockId: () => tiles[0], post: (m) => sent.push(m), changed: () => { changed++; }, toast() {},
    transcodeInfo: (id) => (id === undefined ? Object.values(info)[0] ?? null : info[id] ?? null), clipHeight: () => 1080,
  });
  assert.deepEqual(tc.status(), { active: true, height: 720, resolution: 0, defaultResolution: 0, sourceHeight: 2160, maxBitrateMbps: 0, pipeline: 'NVENC' });
  tc.setResolution(1080);
  assert.deepEqual(sent.at(-1), { type: 'transcodeResolution', clipId: 'a', height: 1080 });
  assert.equal(tc.view().resolution, 1080);
  assert.equal(prefs.transcodeRes, 0, 'a pick leaves the saved default alone');
  tiles = ['a', 'b'];
  assert.equal(tc.view().resolution, 0, "another tile set does not inherit the single video's pick");
  tc.setResolution(480);
  assert.deepEqual(sent.at(-1), { type: 'transcodeResolution', height: 480 }, 'a Compare pick names no clip');
  info = { b: { clipId: 'b', transcode: { h: 480 }, stream: { sourceHeight: 1080 } } };
  assert.equal(tc.liveClipId(), 'b', 'the clock tile plays the original: any transcoded tile shows');
  tc.saveResolution(720);
  assert.equal(prefs.transcodeRes, 720);
  assert.deepEqual(sent.at(-1), { type: 'transcodePref', resolution: 720 });
  tc.useOriginal(null);
  assert.equal(sent.length, 3, 'no clip, no message');
  assert.equal(changed, 3);
});
