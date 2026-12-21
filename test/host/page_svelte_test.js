'use strict';
// The Svelte player over the page (media/page/SvelteShell.ts): it mounts into #vpe-svelte over the page session and
// surfaces, its overlays own the keys they claim, and dispose puts the page back as it was. Without its bundle or its
// root the boot fails.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('page svelte: all tests ran'));
const S = require('../../media/dist/page-entry').WorkspaceModel;
const { watchTeardown } = require('../lib/teardown');
const { withPage, stubPlayer } = require('./unified-page-fixture');

/** A VpeSvelteUi that records its mounts and disposals; it owns the keys in `owned`. Its shell shows Media info
 * while `info.available`, counting each ask in `info.shown`. */
function fakeSvelteUi(events) {
  const mounts = [];
  const owned = new Set();
  const info = { available: true, shown: 0 };
  const api = {
    createSvelteMount: (options) => (ctx) => {
      mounts.push({ options, ctx });
      events.push('svelte mount');
      return {
        dispose: () => events.push('svelte dispose'),
        showMediaInfo: () => {
          if (!info.available) return false;
          info.shown += 1;
          return true;
        },
      };
    },
    ownsPlayerKey: (event) => owned.has(event.key),
  };
  return { api, mounts, owned, info };
}

test('the Svelte player mounts into #vpe-svelte over the page session and surfaces', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  withPage(({ app, $ }) => {
    assert.deepEqual(events, ['svelte mount']);
    const [{ ctx, options }] = svelte.mounts;
    assert.equal(ctx.root, $('vpe-svelte'));
    assert.equal(ctx.session, app.playerSession);
    assert.equal(ctx.platform, app.platform);
    assert.ok(ctx.surfaces && ctx.scope);
    assert.equal(typeof options.subtitles?.adjustSize, 'function', 'the subtitle look');
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the page holds only the Svelte root and the subtitle layer, so no other markup is in the accessibility tree', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ $ }) => {
    for (const id of ['bar', 'stage', 'sheet', 'ctxmenu']) assert.equal($(id), null, id);
    assert.ok($('vpe-svelte'));
    assert.ok($('subs'), 'the subtitle layer stays');
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the page engine gives the Svelte player real transcode, subtitles, inspector and thumbnails', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app }) => {
    const { engine } = app.playerSession;
    for (const name of ['transcode', 'subtitles', 'inspector', 'thumbnails']) assert.notEqual(engine[name] ?? null, null, name);
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('dispose ends the Svelte player and leaves the page as it was', () => {
  const events = [];
  const svelte = fakeSvelteUi(events);
  let watch = null;
  withPage(({ app }) => {
    app.dispose();
    assert.deepEqual(events, ['svelte mount', 'svelte dispose']);
  }, {
    extraWidgets: { VpeSvelteUi: svelte.api },
    beforeBoot: (dom) => { watch = watchTeardown(dom); },
  });
  watch.assertClean('the page is as it was before the boot');
});

test('a missing Svelte bundle fails the boot', () => {
  assert.throws(
    () => withPage(() => {}, { extraWidgets: { VpeSvelteUi: undefined } }),
    /svelte ui: media\/dist\/vpe-ui\.js is missing/,
  );
});

test('a missing #vpe-svelte root fails the boot too', () => {
  const svelte = fakeSvelteUi([]);
  assert.throws(
    () => withPage(() => {}, {
      extraWidgets: { VpeSvelteUi: svelte.api },
      beforeBoot: (dom) => { dom.doc.getElementById('vpe-svelte')?.remove(); },
    }),
    /svelte ui: #vpe-svelte is missing/,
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api }, createPlayer: trackPlayer });
});

test('transcode controls post the host messages and follow host prefs', () => {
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
    assert.equal(scopes.made.length, 0, 'the page builds no scopes panel of its own');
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
    assert.equal(typeof xray.made[0].seek, 'function', 'a click on the strip is the page\'s paused seek');
    assert.equal(xray.made[0].ui, undefined, 'no seek row of its own');
    xray.made[0].onChapters([{ start: 2, title: 'Two' }]);
    assert.deepEqual(inspection.chapters.value, [{ start: 2, title: 'Two' }]);
    strip.dispose();
    strip.dispose();
    assert.equal(xray.disposed, 1, 'dispose ends the strip once');
    assert.deepEqual(inspection.chapters.value, []);
    xray.made[0].onChapters([{ start: 3 }]);
    assert.deepEqual(inspection.chapters.value, [], 'a late answer from a released strip is dropped');
  }, { extraWidgets: { VpeSvelteUi: svelte.api, VpeScopes, createXray } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('a folder rail carried open across navigation opens the session sidebar instead of being closed by it', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, send }) => {
    send({ type: 'open' });
    const { folder } = svelte.mounts[0].options;
    assert.deepEqual([folder.view.value.open, app.playerSession.chrome.value.rail.open], [true, true]);
  }, { cfg: { railCarry: { open: true, width: 260, onEnd: 'next' } }, extraWidgets: { VpeSvelteUi: svelte.api } });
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
  }, { extraWidgets: { VpeSvelteUi: api } });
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
  }, { extraWidgets: { VpeSvelteUi: svelte.api }, createPlayer: thumbPlayer });
});

test('the ? key toggles the Svelte shortcuts overlay', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, doc, send }) => {
    send({ type: 'open' });
    const overlay = () => app.playerSession.chrome.peek().overlay;
    assert.equal(overlay(), null);
    doc.fire('keydown', { key: '?', bubbles: true, cancelable: true });
    assert.equal(overlay(), 'shortcuts');
    doc.fire('keydown', { key: '?', bubbles: true, cancelable: true });
    assert.equal(overlay(), null, 'the key toggles');
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('I opens Media info once through the page hotkeys, and only for an unmodified, unowned, fresh key', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    const press = (init) => doc.fire('keydown', { bubbles: true, cancelable: true, ...init });
    let e = press({ key: 'i' });
    assert.equal(svelte.info.shown, 1, 'I asks the shell once');
    assert.equal(e.defaultPrevented, true, 'I is handled, so VS Code does not get it');
    press({ key: 'I' });
    assert.equal(svelte.info.shown, 2, 'Caps Lock I is the same key');
    e = press({ key: 'i', repeat: true });
    assert.equal(svelte.info.shown, 2, 'a held key does not toggle the sidebar again');
    assert.equal(e.defaultPrevented, false, 'the held key passes through unclaimed');
    press({ key: 'I', shiftKey: true });
    assert.equal(svelte.info.shown, 2, 'Shift+I is the stats overlay, not Media info');
    for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
      e = press({ key: 'i', [mod]: true });
      assert.equal(svelte.info.shown, 2, `${mod}+I is left to VS Code`);
      assert.equal(e.defaultPrevented, false, `${mod}+I is not handled`);
    }
    const input = doc.createElement('input');
    doc.body.appendChild(input);
    e = input.fire('keydown', { key: 'i', bubbles: true, cancelable: true });
    assert.equal(svelte.info.shown, 2, 'typing i in a text field types it');
    assert.equal(e.defaultPrevented, false);
    svelte.owned.add('i');
    press({ key: 'i' });
    assert.equal(svelte.info.shown, 2, 'a Svelte dialog or menu that owns the key keeps it');
    svelte.owned.clear();
    svelte.info.available = false;
    e = press({ key: 'i' });
    assert.equal(e.defaultPrevented, false, 'without Media info the key goes on to VS Code');
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('Ctrl+Alt+I and Alt+I stay VS Code\'s even when the browser reports AltGr', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    const altGr = (k) => k === 'AltGraph';
    for (const mods of [{ ctrlKey: true, altKey: true }, { altKey: true }, { ctrlKey: true }]) {
      const e = doc.fire('keydown', { key: 'i', ...mods, getModifierState: altGr, bubbles: true, cancelable: true });
      assert.equal(e.defaultPrevented, false, `${Object.keys(mods).join('+')}+I with AltGr is not handled`);
    }
    assert.equal(svelte.info.shown, 0, 'no modified I opens Media info');
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('I that an earlier handler already took is left alone', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    doc.addEventListener('keydown', (e) => e.preventDefault(), true);
    doc.fire('keydown', { key: 'i', bubbles: true, cancelable: true });
    assert.equal(svelte.info.shown, 0, 'a prevented I does not toggle the sidebar');
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('a held I never toggles or claims: each repeat passes through, whatever the first press did', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    const press = (repeat, init = {}) =>
      doc.fire('keydown', { key: 'i', repeat, bubbles: true, cancelable: true, ...init });
    svelte.info.available = false;
    assert.equal(press(false).defaultPrevented, false, 'without Media info the first press goes on to VS Code');
    assert.equal(press(true).defaultPrevented, false, 'so do its repeats');
    svelte.info.available = true;
    assert.equal(press(true).defaultPrevented, false, 'a repeat never opens Media info on its own');
    assert.equal(svelte.info.shown, 0);
    assert.equal(press(false).defaultPrevented, true, 'a fresh press opens it');
    for (let n = 0; n < 3; n++) assert.equal(press(true).defaultPrevented, false, 'its repeats pass through');
    assert.equal(svelte.info.shown, 1, 'holding the key toggles once');
    const altGr = { ctrlKey: true, altKey: true, getModifierState: (k) => k === 'AltGraph' };
    assert.equal(press(true, altGr).defaultPrevented, false, 'an AltGr repeat after a handled press is VS Code\'s');
    assert.equal(press(false, altGr).defaultPrevented, false, 'and so is a fresh AltGr press');
    assert.equal(svelte.info.shown, 1);
    assert.equal(press(false).defaultPrevented, true, 'the next plain press toggles again');
    assert.equal(svelte.info.shown, 2);
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('a held I that moves focus keeps nothing: repeats in a field or back on the player do not toggle', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    const input = doc.createElement('input');
    doc.body.appendChild(input);
    assert.equal(doc.fire('keydown', { key: 'i', bubbles: true, cancelable: true }).defaultPrevented, true);
    input.focus();
    let e = input.fire('keydown', { key: 'i', repeat: true, bubbles: true, cancelable: true });
    assert.equal(e.defaultPrevented, false, 'the repeat types into the field');
    input.blur();
    e = doc.fire('keydown', { key: 'i', repeat: true, bubbles: true, cancelable: true });
    assert.equal(e.defaultPrevented, false, 'back on the player the repeat still passes through');
    assert.equal(svelte.info.shown, 1, 'only the first press toggled');
    input.focus();
    e = input.fire('keydown', { key: 'i', bubbles: true, cancelable: true });
    assert.equal(e.defaultPrevented, false, 'a fresh press in the field types');
    input.blur();
    assert.equal(doc.fire('keydown', { key: 'i', bubbles: true, cancelable: true }).defaultPrevented, true);
    assert.equal(svelte.info.shown, 2, 'a fresh press on the player toggles');
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('I reaches only the live page: a key held across dispose and remount neither toggles nor is claimed', () => {
  const first = fakeSvelteUi([]);
  let firstDoc = null;
  withPage(({ app, doc, send }) => {
    send({ type: 'open' });
    firstDoc = doc;
    assert.equal(doc.fire('keydown', { key: 'i', bubbles: true, cancelable: true }).defaultPrevented, true);
    assert.equal(first.info.shown, 1);
    app.dispose();
    const held = doc.fire('keydown', { key: 'i', repeat: true, bubbles: true, cancelable: true });
    assert.equal(held.defaultPrevented, false, 'a disposed page leaves the held key alone');
    doc.fire('keydown', { key: 'i', bubbles: true, cancelable: true });
    assert.equal(first.info.shown, 1, 'a disposed page no longer answers I');
  }, { extraWidgets: { VpeSvelteUi: first.api } });
  const second = fakeSvelteUi([]);
  withPage(({ doc, send }) => {
    send({ type: 'open' });
    const held = doc.fire('keydown', { key: 'i', repeat: true, bubbles: true, cancelable: true });
    assert.equal(held.defaultPrevented, false, 'the remounted page does not inherit the held key');
    assert.equal(second.info.shown, 0);
    assert.equal(doc.fire('keydown', { key: 'i', bubbles: true, cancelable: true }).defaultPrevented, true);
    assert.equal(second.info.shown, 1, 'the new mount opens Media info once');
    firstDoc.fire('keydown', { key: 'i', bubbles: true, cancelable: true });
    assert.equal(first.info.shown, 1, 'the old mount stays silent');
  }, { extraWidgets: { VpeSvelteUi: second.api } });
});

test('Escape under the Svelte player closes its overlay first', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ app, doc, send }) => {
    send({ type: 'open' });
    doc.fire('keydown', { key: '?', bubbles: true, cancelable: true });
    assert.equal(app.playerSession.chrome.peek().overlay, 'shortcuts');
    doc.fire('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    assert.equal(app.playerSession.chrome.peek().overlay, null);
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('the Svelte player gets the subtitle look, the seek jumps and the frame actions', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send, posted }) => {
    send({ type: 'open' });
    const { options } = svelte.mounts[0];
    assert.equal(typeof options.subtitles.setBackground, 'function');
    assert.deepEqual(options.jump, { arrow: 5, shift: 1, ctrl: 'frame', wheel: 'frame', wheelShift: 1 });
    const { actions } = options;
    for (const name of ['copyFrame', 'saveFrame', 'copyTimestamp', 'copyTileFrame', 'copyTileTime', 'openExtensionSettings']) {
      assert.equal(typeof actions[name], 'function', name);
    }
    const before = posted.length;
    actions.openExtensionSettings();
    assert.equal(posted.slice(before).filter((m) => m.type === 'openSettings').length, 1);
  }, { extraWidgets: { VpeSvelteUi: svelte.api } });
});

test('user jump settings reach the Svelte player', () => {
  const svelte = fakeSvelteUi([]);
  withPage(({ send }) => {
    send({ type: 'open' });
    assert.deepEqual(svelte.mounts[0].options.jump, { arrow: 10, shift: 'frame', ctrl: 30, wheel: 5, wheelShift: 'frame' });
  }, { cfg: { prefs: { jump: { arrow: 10, shift: 'frame', ctrl: 30, wheel: 5, wheelShift: 'frame' } } }, extraWidgets: { VpeSvelteUi: svelte.api } });
});
