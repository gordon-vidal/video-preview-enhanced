'use strict';
// The Svelte player over the page (#cfg ui: 'svelte', media/page/SvelteShell.ts): it mounts into #vpe-svelte over the
// same session and surfaces as the legacy view, its overlays own the keys they claim, only it reports tile sizes, and it
// ends before the legacy view. Without its bundle the page shows the legacy view again outside test mode, and fails loudly in it (cfg.debug, VPE_LOG).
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

test('outside test mode, without the Svelte bundle the page shows the legacy view and says why', () => {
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

test('in test mode a missing Svelte bundle fails the boot instead of showing the legacy view', () => {
  assert.throws(
    () => withPage(() => {}, { cfg: { ...svelteCfg, debug: true }, beforeBoot: (dom) => dom.doc.body.classList.add('vpe-svelte') }),
    /svelte ui: media\/dist\/vpe-ui\.js is missing \(test mode/,
  );
});

test('in test mode a missing #vpe-svelte root fails the boot too', () => {
  const svelte = fakeSvelteUi([]);
  assert.throws(
    () => withPage(() => {}, {
      cfg: { ...svelteCfg, debug: true }, extraWidgets: { VpeSvelteUi: svelte.api },
      beforeBoot: (dom) => { dom.doc.getElementById('vpe-svelte')?.remove(); },
    }),
    /#vpe-svelte is missing \(test mode/,
  );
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

test('Live transcode is available on the VS Code page: the mode reaches the host', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, send, posted }) => {
    send({ type: 'open' });
    const session = app.playerSession;
    assert.equal(session.capabilities.liveTranscode, true);
    assert.equal(session.chrome.value.available.transcode, true, 'the ⚙ panel shows its Live transcode rows');
    session.execute({ type: 'setTranscodeMode', mode: 'always' });
    assert.deepEqual(sentOf(posted, 'transcodePref').at(-1), { type: 'transcodePref', mode: 'always' });
    assert.equal(session.chrome.value.transcode, 'always');
    session.execute({ type: 'setTranscodeMode', mode: 'off' });
    assert.deepEqual(sentOf(posted, 'transcodePref').at(-1), { type: 'transcodePref', mode: 'off' });
    assert.equal(session.chrome.value.transcode, 'off');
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

test('native inspection: the mount gets the page inspection surface; keys, switches and the stats sink reach its state', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    const { inspection } = svelte.mounts[0].options;
    assert.ok(inspection, 'the Svelte player gets an InspectionPort');
    for (const fn of ['createScopes', 'createXray', 'picture', 'probe', 'gridAllowed']) assert.equal(typeof inspection[fn], 'function', fn);
    assert.equal(inspection.state.value.scopes, null);
    doc.fire('keydown', { key: 'w', bubbles: true, cancelable: true });
    assert.equal(inspection.state.value.scopes, 'waveform', 'W reaches the Svelte state');
    inspection.setScopes('vector');
    assert.equal(inspection.state.value.scopes, 'vector');
    inspection.setScopes(null);
    assert.equal(inspection.state.value.scopes, null);
    assert.equal(inspection.state.value.multi, false);
    assert.equal(inspection.gridAllowed(), true);
    assert.equal(inspection.pickAt(1, 1), false, 'no copy while the inspector is off');
    inspection.setInspector('readout');
    assert.equal(inspection.state.value.inspector, 'readout');
    inspection.setInspector(null);
    assert.equal(inspection.chapters.value.length, 0);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('native inspection: only the scopes and X-ray of the Svelte overlays draw, headless and without their own keys', () => {
  const svelte = fakeSvelteUi([]);
  const scopes = { made: [], modes: [], ticks: 0, disposed: 0 };
  const VpeScopes = {
    create: (env) => {
      scopes.made.push(env);
      return {
        setMode: (m) => scopes.modes.push(m), tick: () => { scopes.ticks++; }, dispose: () => { scopes.disposed++; },
        mode: () => scopes.modes.at(-1) ?? null, analysis: () => null, perf: () => null,
      };
    },
  };
  const xray = { made: [], disposed: 0 };
  const createXray = (env) => {
    let shown = false;
    xray.made.push(env);
    return { isShown: () => shown, toggle: (on) => { shown = on ?? !shown; }, dispose: () => { xray.disposed++; }, _state: () => null };
  };
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    const { inspection } = svelte.mounts[0].options;
    doc.fire('keydown', { key: 'w', bubbles: true, cancelable: true });
    assert.equal(inspection.state.value.scopes, 'waveform');
    assert.equal(scopes.made.length, 0, 'the hidden legacy view builds no scopes panel of its own');
    const view = doc.createElement('canvas');
    const source = doc.createElement('canvas');
    const handle = inspection.createScopes(view, source);
    assert.equal(scopes.made.length, 1);
    const env = scopes.made[0];
    assert.equal(env.panel, null, 'headless: no panel, title or close button');
    assert.equal(env.view, view);
    assert.equal(env.canvas, source);
    assert.deepEqual(scopes.modes, ['waveform'], 'the adopted scopes start in the wanted mode');
    inspection.setScopes('histogram');
    assert.equal(scopes.modes.at(-1), 'histogram');
    handle.tick(16);
    assert.equal(scopes.ticks, 1);
    handle.dispose();
    assert.equal(scopes.disposed, 1);

    const parts = { canvas: doc.createElement('canvas'), legend: doc.createElement('div'), tip: doc.createElement('div'), hoverTarget: doc.createElement('div') };
    const strip = inspection.createXray(parts);
    assert.equal(xray.made.length, 1);
    assert.equal(xray.made[0].parts, parts, 'X-ray draws into the strip the Svelte bar lends');
    assert.equal(xray.made[0].keys, false, 'the controller routes Shift+X: xray.js hears no keys');
    assert.equal(xray.made[0].ui, undefined, 'no seek row of the legacy view');
    xray.made[0].onChapters([{ start: 2, title: 'Two' }]);
    assert.deepEqual(inspection.chapters.value, [{ start: 2, title: 'Two' }]);
    strip.dispose();
    strip.dispose();
    assert.equal(xray.disposed, 1, 'dispose ends the strip once');
    assert.deepEqual(inspection.chapters.value, []);
    xray.made[0].onChapters([{ start: 3 }]);
    assert.deepEqual(inspection.chapters.value, [], 'a late answer from a released strip is dropped');
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api, VpeScopes, createXray } });
});

test('Media info, Quality and Source ports read the open file and post the host messages', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send, posted }) => {
    send({ type: 'open' });
    const { mediaInfo, quality, sourceActions } = svelte.mounts[0].options;
    assert.ok(mediaInfo && quality && sourceActions);
    const info = mediaInfo.state.value;
    assert.equal(typeof info.facts.title, 'string');
    assert.ok(Array.isArray(info.facts.rows));
    assert.equal(info.tabs, null, 'one video: no A/B tabs');
    assert.equal(info.transcoded, false);
    mediaInfo.copy();
    assert.equal(sentOf(posted, 'copyText').length, 1, 'Copy posts the facts as text');
    assert.equal(quality.state.value, null, 'a file has no stream variants');
    sourceActions.openUrl();
    sourceActions.openExternal();
    assert.equal(sentOf(posted, 'openUrl').length, 1);
    assert.equal(sentOf(posted, 'external').length, 1);
    quality.pick(2);
    assert.deepEqual(sentOf(posted, 'quality').at(-1), { type: 'quality', clipId: sentOf(posted, 'quality').at(-1).clipId, pick: 2 });
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('theater fullscreen: the host\'s confirm shows in the Svelte banner, its buttons answer the host, and it closes', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send, posted }) => {
    send({ type: 'open' });
    const { notices } = svelte.mounts[0].options;
    assert.equal(notices.current.value, null);
    const answers = () => sentOf(posted, 'fullscreenAnswer');
    send({ type: 'fullscreenConfirm', pending: true });
    const shown = notices.current.value;
    assert.equal(shown.kind, 'fullscreen');
    assert.match(shown.text, /^Theater hides tabs/);
    assert.deepEqual([shown.action.label, shown.settings.label], ['Enter fullscreen', 'Once']);
    notices.press(shown.action);
    assert.deepEqual(answers(), [{ type: 'fullscreenAnswer', answer: 'remember' }]);
    assert.equal(notices.current.value, null, 'the pressed notice closes');
    send({ type: 'fullscreenConfirm', pending: true });
    notices.press(notices.current.value.settings);
    assert.deepEqual(answers().at(-1), { type: 'fullscreenAnswer', answer: 'once' });
    send({ type: 'fullscreenConfirm', pending: true });
    assert.equal(notices.closeByUser(), true);
    assert.deepEqual(answers().at(-1), { type: 'fullscreenAnswer', answer: 'cancel' }, '× says no');
    send({ type: 'fullscreenConfirm', pending: true });
    send({ type: 'fullscreenConfirm', pending: false });
    assert.equal(notices.current.value, null, 'the host took the question back');
    assert.equal(answers().length, 3);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the session opening the sidebar opens the folder rail, which then asks the host for its listing', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, send, posted }) => {
    send({ type: 'open' });
    const { folder } = svelte.mounts[0].options;
    const openClose = () => posted.filter((m) => m.type === 'rail' && (m.op === 'open' || m.op === 'close')).map((m) => m.op);
    assert.equal(folder.view.value.open, false);
    app.playerSession.execute({ type: 'toggleRail' });
    assert.equal(folder.view.value.open, true);
    assert.deepEqual(openClose(), ['open']);
    app.playerSession.execute({ type: 'toggleRail' });
    assert.equal(folder.view.value.open, false);
    assert.deepEqual(openClose(), ['open', 'close']);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the host showing the folder rail opens the session sidebar too, and closing the rail closes it', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, send }) => {
    send({ type: 'open' });
    const { folder } = svelte.mounts[0].options;
    assert.equal(app.playerSession.chrome.value.rail.open, false);
    send({ type: 'rail', op: 'show', open: true });
    assert.equal(folder.view.value.open, true);
    assert.equal(app.playerSession.chrome.value.rail.open, true, 'the Svelte sidebar follows the rail');
    folder.setOpen(false);
    assert.equal(app.playerSession.chrome.value.rail.open, false);
    app.playerSession.execute({ type: 'toggleRail' });
    assert.deepEqual([app.playerSession.chrome.value.rail.open, folder.view.value.open], [true, true], 'one toggle, no echo');
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('a folder rail carried open across navigation opens the session sidebar instead of being closed by it', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, send }) => {
    send({ type: 'open' });
    const { folder } = svelte.mounts[0].options;
    assert.deepEqual([folder.view.value.open, app.playerSession.chrome.value.rail.open], [true, true]);
  }, { cfg: { ...svelteCfg, railCarry: { open: true, width: 260, onEnd: 'next' } }, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the rail stops following the session as the Svelte mount ends, while the session still lives', () => {
  const seen = [];
  const api = {
    createSvelteMount: (options) => (ctx) => ({
      dispose: () => {
        ctx.session.execute({ type: 'toggleRail' });
        seen.push([ctx.session.chrome.value.rail.open, options.folder.view.value.open]);
      },
    }),
    ownsPlayerKey: () => false,
  };
  withPage(({ app, send }) => {
    send({ type: 'open' });
    app.dispose();
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: api } });
  assert.deepEqual(seen, [[true, false]], 'the session opened its sidebar; the rail no longer heard it');
});

/** A stub decoder with media/engine.js's hover thumbnails: it answers when the test says. */
function thumbPlayer(clip, host, hooks) {
  const p = stubPlayer(clip, host, hooks);
  Object.assign(p, {
    asked: [], left: [],
    thumbnail(seconds, give) { p.asked.push({ seconds, give }); return true; },
    thumbnailLeave(immediate) { p.left.push(immediate); },
  });
  return p;
}

test('the seek preview asks the clock clip\'s decoder for its thumbnail and drops it once the preview closed', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send, made, doc }) => {
    send({ type: 'open' });
    const { surfaces } = svelte.mounts[0].ctx;
    const p = made[0];
    const canvas = doc.createElement('canvas');
    assert.equal(surfaces.drawPreview(canvas, 'A', 2), true);
    assert.deepEqual(p.asked.map((a) => a.seconds), [2]);
    assert.equal(surfaces.drawPreview(canvas, 'nope', 2), false, 'a clip not shown has no preview');
    assert.equal(surfaces.drawPreview(canvas, 'A', Number.NaN), false);
    surfaces.leavePreview(true);
    assert.deepEqual(p.left, [true]);
    let painted = false;
    canvas.getContext = () => { painted = true; return null; };
    p.asked[0].give({ close() {} });
    assert.equal(painted, false, 'a picture decoded after the preview closed never lands');
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api }, createPlayer: thumbPlayer });
});

test('the ? key opens the Svelte shortcuts overlay, not the hidden legacy sheet', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, doc, $, send }) => {
    send({ type: 'open' });
    const overlay = () => app.playerSession.chrome.peek().overlay;
    assert.equal(overlay(), null);
    doc.fire('keydown', { key: '?', bubbles: true, cancelable: true });
    assert.equal(overlay(), 'shortcuts');
    assert.equal($('sheet').hidden, true, 'the legacy sheet stays shut');
    doc.fire('keydown', { key: '?', bubbles: true, cancelable: true });
    assert.equal(overlay(), null, 'the key toggles');
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the legacy right-click menu never opens under the Svelte player, and does not steal Escape', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, doc, $, send }) => {
    send({ type: 'open' });
    const ctx = $('ctxmenu');
    $('stage').fire('contextmenu', { clientX: 30, clientY: 40 });
    assert.equal(ctx.hidden, true);
    assert.equal(app.ui.ctxMenu.isOpen(), false);
    doc.fire('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    assert.equal(ctx.hidden, true);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the legacy right-click menu still opens without the Svelte player', () => {
  withPage(({ $, send }) => {
    send({ type: 'open' });
    $('stage').fire('contextmenu', { clientX: 30, clientY: 40 });
    assert.equal($('ctxmenu').hidden, false);
  });
});

test('the Svelte player gets the subtitle look, the seek jumps and the frame actions the legacy view owns', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send, posted }) => {
    send({ type: 'open' });
    const { options } = svelte.mounts[0];
    assert.equal(typeof options.subtitles.setBackground, 'function');
    assert.deepEqual(options.jump, { arrow: 5, shift: 1, ctrl: 'frame' });
    const { actions } = options;
    for (const name of ['copyFrame', 'saveFrame', 'copyTimestamp', 'copyTileFrame', 'copyTileTime', 'openExtensionSettings']) {
      assert.equal(typeof actions[name], 'function', name);
    }
    const before = posted.length;
    actions.openExtensionSettings();
    assert.equal(posted.slice(before).filter((m) => m.type === 'openSettings').length, 1);
  }, { cfg: svelteCfg, extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('user jump settings reach the Svelte player', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send }) => {
    send({ type: 'open' });
    assert.deepEqual(svelte.mounts[0].options.jump, { arrow: 10, shift: 'frame', ctrl: 30 });
  }, { cfg: { ...svelteCfg, prefs: { jump: { arrow: 10, shift: 'frame', ctrl: 30 } } }, extraWidgets: { VpeSvelteUi: svelte.api } });
});
