'use strict';
// The Svelte player over the page (#cfg ui: 'svelte', media/page/SvelteShell.ts): it mounts into #vpe-svelte over the
// same session and surfaces as the legacy view, its overlays own the keys they claim, only it reports tile sizes, and it
// ends before the legacy view. Without its bundle the page shows the legacy view again.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('page svelte: all tests ran'));
const PUI = require('../../media/player-ui');
const S = require('../../media/player-state');
const { watchTeardown } = require('../lib/teardown');
const { withPage, stubPlayer } = require('./unified-page-fixture');

/** A VpeSvelteUi that records its mounts and disposals; it owns the keys in `owned`. */
function fakeSvelteUi(events) {
  const mounts = [];
  const owned = new Set();
  const api = {
    createSvelteMount: (options) => (ctx) => {
      mounts.push({ options, ctx });
      events.push('svelte mount');
      return { dispose: () => events.push('svelte dispose') };
    },
    ownsPlayerKey: (event) => owned.has(event.key),
  };
  return { api, mounts, owned };
}

/** A uiApi that keeps the legacy view's context and logs its mount and dispose. */
function legacySpy(events) {
  const contexts = [];
  const api = {
    ...PUI,
    mountDesktop: (legacy) => (ctx) => {
      contexts.push(ctx);
      events.push('legacy mount');
      const handle = PUI.mountDesktop(legacy)(ctx);
      return { api: handle.api, dispose: () => { events.push('legacy dispose'); handle.dispose(); } };
    },
  };
  return { api, contexts };
}

const svelteCfg = { ui: 'svelte' };

test('the Svelte player mounts into #vpe-svelte over the page session and surfaces, after the legacy view', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  const legacy = legacySpy(events);
  withPage(({ app, $ }) => {
    assert.deepEqual(events, ['legacy mount', 'svelte mount']);
    const [{ ctx, options }] = svelte.mounts;
    assert.equal(ctx.root, $('vpe-svelte'));
    assert.equal(ctx.session, app.playerSession);
    assert.equal(ctx.platform, app.platform);
    assert.equal(ctx.surfaces, legacy.contexts[0].surfaces, 'one set of surfaces for both views');
    assert.equal(ctx.scope, legacy.contexts[0].scope);
    assert.equal(typeof options.subtitles?.adjustSize, 'function', "the legacy view's subtitle look");
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, uiApi: legacy.api });
});

test('only the Svelte stage reports tile sizes', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  const legacy = legacySpy(events);
  withPage(({ app, posted }) => {
    const before = posted.length;
    legacy.contexts[0].platform.reportTileSize({ tiles: [{ clipId: 'A', w: 10, h: 10 }], fast: false });
    assert.equal(posted.length, before, 'the hidden legacy stage reports nothing');
    assert.equal(typeof legacy.contexts[0].platform.ready, 'function', 'the rest of the platform is there');
    assert.notEqual(legacy.contexts[0].platform.reportTileSize, app.platform.reportTileSize);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, uiApi: legacy.api });
});

test('a key a Svelte overlay owns never reaches the player hotkeys', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, doc, send }) => {
    send({ type: 'open' });
    const playing = () => S.getTab(app.ui.getState()).playing;
    const was = playing();
    svelte.owned.add('k');
    doc.fire('keydown', { key: 'k', bubbles: true, cancelable: true });
    assert.equal(playing(), was, 'owned: no play toggle');
    svelte.owned.clear();
    doc.fire('keydown', { key: 'k', bubbles: true, cancelable: true });
    assert.equal(playing(), !was, 'not owned: K toggles play');
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('dispose ends the Svelte player before the legacy view and leaves the page as it was', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  const legacy = legacySpy(events);
  let watch = null;
  withPage(({ app }) => {
    app.dispose();
    assert.deepEqual(events, ['legacy mount', 'svelte mount', 'svelte dispose', 'legacy dispose']);
  }, {
    cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, uiApi: legacy.api,
    beforeBoot: (dom) => { watch = watchTeardown(dom); },
  });
  watch.assertClean('the page is as it was before the boot');
});

test('without the Svelte bundle the page shows the legacy view and says why', () => {
  withPage(({ doc, $, posted }) => {
    assert.equal(doc.body.classList.contains('vpe-svelte'), false, 'the legacy view is no longer hidden');
    assert.equal($('vpe-svelte'), null);
    assert.ok(posted.some((m) => m.type === 'log' && /svelte ui: media\/dist\/vpe-ui\.js is missing/.test(m.msg)));
  }, { cfg: svelteCfg, beforeBoot: (dom) => dom.doc.body.classList.add('vpe-svelte') });
});

test('without ui: svelte nothing of it is there', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ $ }) => {
    assert.equal($('vpe-svelte'), null);
    assert.equal(svelte.mounts.length, 0);
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

/** A stub decoder with media/engine.js's track API: two sound streams and one text subtitle stream. */
function trackPlayer(clip, host, hooks) {
  const p = stubPlayer(clip, host, hooks);
  Object.assign(p, {
    info: { tracks: true }, audioId: 1, subId: null,
    audioTracks: [
      { id: 1, codec: 'aac', lang: 'eng', title: 'English stereo', channels: 2, default: true },
      { id: 2, codec: 'ac3', lang: 'jpn', channels: 6 },
    ],
    subTracks: [{ id: 4, codec: 'subrip', lang: 'eng', default: true, kind: 'text' }],
    tracks() { return { audio: p.audioTracks, sub: p.subTracks, audioId: p.audioId, subId: p.subId }; },
    selectSub(id) { p.subId = id; hooks.onTracks(p); return Promise.resolve(p.tracks()); },
    selectAudio(id) { p.audioId = id; hooks.onTracks(p); return Promise.resolve(p.tracks()); },
  });
  return p;
}
const flush = () => new Promise((r) => setImmediate(r));
/** The page's messages of `type`, without the page envelope. */
const sentOf = (posted, type) => posted.filter((m) => m.type === type).map(({ page: _p, boot: _b, ...m }) => m);

test('track controls: the sound tile\'s audio with language badges, the subtitle session\'s rows, delay and file pick', async () => {
  const svelte = fakeSvelteUi([]);
  await withPage(async ({ send, made, posted }) => {
    send({ type: 'open' });
    const p = made[0];
    p.hooks.onTracks(p);
    const { tracks } = svelte.mounts[0].options;
    const st = () => tracks.state.value;
    assert.deepEqual(st().audio.map((a) => [a.id, a.short]), [['1', 'EN'], ['2', 'JA']]);
    assert.equal(st().activeAudioId, '1');
    tracks.selectAudio('2');
    await flush();
    assert.equal(p.audioId, 2);
    assert.equal(st().activeAudioId, '2', 'the switch reached the Svelte state');
    assert.ok(st().subtitles.length >= 1, 'the embedded subtitle stream is listed');
    tracks.adjustSubtitleDelay(0.25);
    assert.equal(st().subtitleDelaySec, 0.25);
    tracks.resetSubtitleDelay();
    assert.equal(st().subtitleDelaySec, 0);
    tracks.loadSubtitleFile();
    assert.deepEqual(sentOf(posted, 'loadSubs'), [{ type: 'loadSubs', clipId: 'A' }]);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, createPlayer: trackPlayer });
});

test('transcode controls post the legacy view\'s host messages and follow host prefs', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send, posted }) => {
    send({ type: 'open' });
    const { transcode } = svelte.mounts[0].options;
    assert.equal(transcode.state.value.active, false);
    assert.equal(transcode.state.value.sourceHeight, 720);
    const sent = (type) => sentOf(posted, type);
    transcode.setResolution(1080);
    assert.deepEqual(sent('transcodeResolution'), [{ type: 'transcodeResolution', clipId: 'A', height: 1080 }]);
    assert.equal(transcode.state.value.resolution, 1080);
    assert.equal(transcode.state.value.defaultResolution, 0, 'a per-video pick leaves the saved global default alone');
    transcode.setMaxBitrate(12);
    assert.deepEqual(sent('transcodePref').at(-1), { type: 'transcodePref', maxBitrateMbps: 12 });
    assert.equal(transcode.state.value.maxBitrateMbps, 12);
    transcode.saveDefaultResolution(720);
    assert.deepEqual(sent('transcodePref').at(-1), { type: 'transcodePref', resolution: 720 });
    assert.equal(transcode.state.value.defaultResolution, 720, 'saving writes the global default');
    assert.equal(transcode.state.value.resolution, 1080, 'and the picked height stays');
    transcode.useOriginal();
    assert.deepEqual(sent('originalTile'), [{ type: 'originalTile', clipId: 'A' }]);
    send({ type: 'prefs', prefs: { transcodeMaxBitrate: 30 } });
    assert.equal(transcode.state.value.maxBitrateMbps, 30, 'a host pref change reaches the Svelte state');
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('Inspect rows follow the inspection keys; Quick Actions run the view\'s frame actions', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ doc, send, posted }) => {
    send({ type: 'open' });
    const { extraTools, extraQuickActions } = svelte.mounts[0].options;
    const active = () => Object.fromEntries(extraTools.value.map((t) => [t.id, !!t.active]));
    assert.deepEqual(active(), { scopes: false, 'pixel-inspector': false, stats: false, xray: false });
    doc.fire('keydown', { key: 'w', bubbles: true, cancelable: true });
    assert.equal(active().scopes, true, 'W turned the scopes on: the row shows it');
    doc.fire('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    assert.equal(active().scopes, false);
    extraTools.value.find((t) => t.id === 'scopes').run();
    assert.equal(active().scopes, true, 'the row itself');
    const ids = extraQuickActions.value.map((a) => a.id);
    for (const id of ['copy-frame', 'save-frame', 'copy-time', 'copy-link', 'export-frames-ab', 'export-clip-ab', 'ffmpeg-ab']) {
      assert.ok(ids.includes(id), id);
    }
    extraQuickActions.value.find((a) => a.id === 'copy-link').run();
    assert.equal(posted.filter((m) => m.type === 'copyLink').length, 1);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});
