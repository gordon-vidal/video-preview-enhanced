'use strict';
// node test/run.js unit --grep unified_viewer: the unified viewer's host (src/ts/viewer) without VS Code,
// over a fake panel and real files in a temp folder: what a clip is prepared with, the page it renders (no file
// path in it), file blocks by clip id, a second video joining through the registry's capture routing (1 -> 2 -> 1
// in the same panel), duplicates, stale pages and dispose.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUnifiedRegistry } = require('../../src/unified-session');
const { createUnifiedViewer, prepareClip, sourceClip, isViewable, clipIdOf, ENTRY_SCRIPT } = require('../../src/unified-viewer');

const ROOT = path.join(__dirname, '..', '..');
const comparePick = require('../../src/comparepick');
const Grid = require('../../media/dist/playback-core').compareGrid;
const pageAssets = require('../../src/page-assets');

const { Uri, fakePanel, vscode, deps, logs, cfgOf, context } = require('./unified-viewer-fixture');
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
// A reload stats and reads the file on the libuv pool: a fixed number of ticks is too short on a busy machine.
async function until(ready, why, ms = 10000) {
  const end = Date.now() + ms;
  while (!ready()) {
    assert.ok(Date.now() < end, `${why} (waited ${ms} ms)`);
    await tick();
  }
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-unified-viewer-'));
  const write = (name, bytes) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.from(bytes));
    return Uri.file(p);
  };
  const a = write('a.mp4', [1, 2, 3, 4, 5, 6, 7, 8]);
  const b = write('b.mp4', [9, 8, 7]);

  try {
    { // The pure helpers the viewer keeps once src/compare.js and src/player-html.js are gone (Wave B2).
      assert.strictEqual(comparePick.TILE_KEYS, Grid.TILE_KEYS, 'comparepick repeats the grid tile letters');
      assert.strictEqual(comparePick.MAX_TILES, Grid.MAX_VIDEOS);
      assert.deepStrictEqual(['A', 'P', 'sA', 'sB', 'sC', 'AB', '', 7, null].map(comparePick.fileOfKey),
        [0, 15, 0, 1, -1, -1, -1, -1, -1], 'tile and scan keys map to files; a malformed key never means file A');
      const hook = async () => null;
      comparePick.setPickHook(hook);
      assert.strictEqual(comparePick.getPickHook(), hook);
      comparePick.setPickHook(null);
      assert.strictEqual(comparePick.getPickHook(), null);
      const tags = pageAssets.assetTags({
        uri: (f) => `https://w/${f}`, nonce: 'n', cssFiles: ['a.css'], scriptFiles: ['x.js', 'y.js'],
        inlineScripts: { 'x.js': 'a</script>b' },
      });
      assert.strictEqual(tags.styles, '<link rel="stylesheet" href="https://w/a.css">');
      assert.ok(tags.scripts.includes('<script nonce="n" data-src="x.js">a<\\/script>b</script>'), 'inlined, escaped');
      assert.ok(tags.scripts.includes('<script nonce="n" src="https://w/y.js"></script>'));
      assert.deepStrictEqual(pageAssets.frameSourcesOf({ framePort: 9, transport: 'ws', debug: false }), ['ws://127.0.0.1:9']);
      const inl = pageAssets.inlineAssetsFor(path.join(ROOT, 'media'), { cssFiles: ['player.css'], scriptFiles: ['compare-compositor.js'], inlineScripts: true });
      assert.ok(inl.inlineCss.length === 1 && typeof inl.inlineScripts['compare-compositor.js'] === 'string', 'reads media/ files');
    }
    { // Which videos the lane takes: files on disk, local or remote; never a URL or a virtual file.
      assert.strictEqual(isViewable(a), true);
      assert.strictEqual(isViewable(new Uri('vscode-remote', '/v/a.mp4', 'ssh-remote+box')), true);
      assert.strictEqual(isViewable(new Uri('https', '/v/a.mp4', 'example.org')), false);
      assert.strictEqual(isViewable(new Uri('git', '/v/a.mp4')), false);
      assert.strictEqual(isViewable(null), false);
    }

    { // A prepared clip: the file's size, a stable id that names no path, and the native decision.
      const c = await prepareClip(a, {});
      assert.strictEqual(c.size, 8);
      assert.strictEqual(c.label, 'a.mp4');
      assert.strictEqual(c.id, clipIdOf(a));
      assert.ok(/^c[0-9a-f]{16}$/.test(c.id), c.id);
      assert.strictEqual(c.native, false);
      assert.strictEqual(c.decision, null);
      assert.notStrictEqual(clipIdOf(a), clipIdOf(b));

      const asked = [];
      const probed = { video: { width: 1920, height: 1080, fps: 25 }, duration: 12 };
      const native = await prepareClip(a, {
        rotationOf: async () => 90, transport: () => 'http',
        nativeFor: async (file, transport) => {
          asked.push([file, transport]);
          return { tools: {}, method: 'cpu', maxHeight: 1080, probed };
        },
      });
      assert.deepStrictEqual(asked, [[a.fsPath, 'http']]);
      assert.strictEqual(native.native, true);
      assert.strictEqual(native.rotation, 90);
      assert.deepStrictEqual([native.width, native.height, native.fps, native.duration], [1920, 1080, 25, 12]);
      // Live transcode is not this lane's: such a file plays through the built-in decoder.
      const stream = await prepareClip(a, { nativeFor: async () => ({ tools: {}, stream: {}, probed }) });
      assert.strictEqual(stream.native, false);
      // No ffmpeg, or a failed check: the built-in decoder.
      assert.strictEqual((await prepareClip(a, { nativeFor: async () => null })).native, false);
      const failing = await prepareClip(a, { nativeFor: async () => { throw new Error('probe failed'); } });
      assert.strictEqual(failing.native, false);
      await assert.rejects(prepareClip(Uri.file(path.join(dir, 'missing.mp4')), {}));
    }

    { // One panel: the page, blocks by clip id, a captured second video, and back to one.
      const registry = createUnifiedRegistry();
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry, deps: deps() });
      assert.deepStrictEqual(registry.sessions, [viewer.session]);
      viewer.show();

      // The page: the unified shell with the boot script last, and a config that names the clip by id only.
      const html = panel.webview.html;
      // The fixture's asWebviewUri keeps the file name only (test/host/unified-viewer-fixture.js).
      const entry = `/${path.basename(ENTRY_SCRIPT)}"`;
      assert.ok(html.includes(entry), 'the boot script is loaded');
      assert.ok(!html.includes('/player-ui.js"'), 'the retired classic UI script is not loaded');
      for (const where of [dir, dir.replace(/\\/g, '/'), JSON.stringify(dir).slice(1, -1)]) {
        assert.ok(!html.includes(where), 'the page never learns where the file is');
      }
      const cfg = cfgOf(html);
      assert.strictEqual(cfg.page, 1);
      assert.deepStrictEqual(cfg.tiles, [clipA.id]);
      assert.deepStrictEqual(cfg.clips.map((c) => [c.id, c.clipId, c.name, c.size, c.native]),
        [[clipA.id, clipA.id, 'a.mp4', 8, false]]);
      assert.strictEqual(panel.title, 'a.mp4');
      assert.deepStrictEqual(panel.webview.options.localResourceRoots.map((u) => u.fsPath), [path.join(ROOT, 'media')]);

      // A message of another page (a document VS Code replaced) is not ours.
      await handlers.message({ type: 'ready', page: 7 });
      assert.strictEqual(posts.length, 0);

      await handlers.message({ type: 'ready', page: 1 });
      const state = posts.shift();
      assert.strictEqual(state.type, 'sessionState');
      assert.strictEqual(state.page, 1, 'every post carries the page');
      assert.deepStrictEqual(state.order, [clipA.id]);
      assert.strictEqual(state.maxVideos, 3);

      // The decoder's blocks: by clip id, tagged for the page's routing; an unknown clip gets no answer.
      await handlers.message({ type: 'readBlock', page: 1, clipId: clipA.id, key: clipA.id, pos: 2, len: 4 });
      const block = posts.shift();
      assert.deepStrictEqual([block.type, block.clipId, block.key, block.pos, [...block.data]],
        ['block', clipA.id, clipA.id, 2, [3, 4, 5, 6]]);
      await handlers.message({ type: 'readBlock', page: 1, clipId: 'c-not-ours', pos: 0, len: 4 });
      await handlers.message({ type: 'readBlock', page: 1, clipId: a.fsPath, pos: 0, len: 4 });
      assert.strictEqual(posts.length, 0);

      // Capture off: a newly opened video is not routed here (the caller opens a tab).
      const clipB = await prepareClip(b, {});
      assert.deepStrictEqual(registry.routeOpen(clipB), { captured: false });

      // Capture on (the page's toggle): the next video joins this panel, in place.
      await handlers.message({ type: 'capture', page: 1, on: true });
      const routed = registry.routeOpen(clipB);
      assert.strictEqual(routed.captured, true);
      assert.strictEqual(routed.added, true);
      assert.strictEqual(routed.session, viewer.session);
      const open = posts.shift();
      assert.deepStrictEqual([open.type, open.clipId, open.label, open.clip.size, open.compare],
        ['openVideo', clipB.id, 'b.mp4', 3, true]);
      assert.strictEqual(panel.title, 'a.mp4 ↔ b.mp4');
      assert.strictEqual(html, panel.webview.html, 'no new page: the panel grew in place');
      await handlers.message({ type: 'readBlock', page: 1, clipId: clipB.id, pos: 0, len: 16 });
      assert.deepStrictEqual([...posts.shift().data], [9, 8, 7]);

      // The same video again: not added, the page says so. A URL is never this lane's.
      assert.strictEqual(await viewer.addUri(b), false);
      assert.deepStrictEqual(posts.shift().text, 'b.mp4 is in compare already');
      assert.strictEqual(await viewer.addUri(new Uri('https', '/x.mp4', 'example.org')), false);

      // Back to one video: the kept clip stays, capture ends, the other clip's blocks stop.
      await handlers.message({ type: 'leaveCompare', page: 1, keepId: clipB.id });
      assert.strictEqual(panel.title, 'b.mp4');
      assert.strictEqual(viewer.session.capture, false);
      // The page keeps its own capture flag on leaving Compare: the host says it ended.
      assert.deepStrictEqual(posts.shift(), { type: 'capture', on: false, page: 1 });
      assert.deepStrictEqual(registry.routeOpen(clipA), { captured: false });
      await handlers.message({ type: 'readBlock', page: 1, clipId: clipA.id, pos: 0, len: 4 });
      assert.strictEqual(posts.length, 0);

      // The panel hides: the page is told (auto-pause), the registry follows the active panel.
      panel.visible = false;
      panel.active = false;
      handlers.view();
      assert.deepStrictEqual(posts.shift(), { type: 'setVisible', visible: false, active: false, page: 1 });
      assert.strictEqual(viewer.session.active, false);

      // Closing the tab: out of the registry, no post after it.
      let disposed = 0;
      viewer.onDispose = () => { disposed++; };
      handlers.dispose();
      handlers.dispose();
      assert.strictEqual(disposed, 1);
      assert.strictEqual(viewer.disposed, true);
      assert.deepStrictEqual(registry.sessions, []);
      viewer.post({ type: 'toast', text: 'late' });
      await handlers.message({ type: 'readBlock', page: 1, clipId: clipB.id, pos: 0, len: 4 });
      assert.strictEqual(posts.length, 0);
    }

    { // Native ffmpeg failed for a clip: the same file takes its place under a new id, decoded in the page.
      const { panel, posts, handlers } = fakePanel();
      const decision = { tools: {}, method: 'cpu', maxHeight: 720, messageMaxHeight: 720, probed: { video: {} }, reason: 'test' };
      const clipA = { ...(await prepareClip(a, {})), native: true, decision };
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps() });
      viewer.show();
      assert.strictEqual(cfgOf(panel.webview.html).clips[0].native, true);
      await handlers.message({ type: 'ready', page: 1 });
      posts.length = 0;
      // What the decoder's onFail does, through the session it was given.
      const builtIn = { ...clipA, id: clipIdOf(a, 'b'), native: false, decision: null };
      assert.strictEqual(viewer.session.replaceClip(clipA.id, builtIn), true);
      const swap = posts.shift();
      assert.deepStrictEqual([swap.type, swap.oldId, swap.newId, swap.clip.native],
        ['replaceTile', clipA.id, clipIdOf(a, 'b'), false]);
      assert.strictEqual(panel.title, 'a.mp4');
      handlers.dispose();
    }

    { // A vanished file error stays in the host log and never discloses an absolute path in the webview toast.
      const { panel, posts, handlers } = fakePanel();
      const missingPath = path.join(dir, 'vanished-secret-dir', 'gone.mp4');
      const clipA = await prepareClip(a, {});
      const d = deps();
      d.pick = async () => [Uri.file(missingPath)];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: d });
      viewer.show();
      await handlers.message({ type: 'ready', page: 1 });
      posts.length = 0;
      await handlers.message({ type: 'pickVideo', page: 1 });
      const toastMsg = posts.find((m) => m.type === 'toast');
      assert.ok(toastMsg, 'error posts a user-facing toast');
      assert.strictEqual(toastMsg.text, 'gone.mp4 cannot be opened.', 'the toast names the file only');
      assert.ok(!toastMsg.text.includes(dir) && !toastMsg.text.includes('vanished-secret-dir'),
        `toast must not leak filesystem path: ${toastMsg.text}`);
      assert.ok(logs.some((l) => /\] cannot open gone\.mp4: .*ENOENT/.test(l)), 'the real fs.stat ENOENT stays in the host log');
      assert.ok(!posts.some((m) => m.type === 'openVideo'), 'and no tile is added');
      handlers.dispose();
    }
    // ---- host feature parity (src/extension.js Session, src/compare.js) ----
    /** A vscode whose clipboard and commands record what they get. */
    const recVscode = () => {
      const copied = [];
      const commands = [];
      return {
        copied, commands,
        api: { Uri, env: { clipboard: { writeText: async (t) => { copied.push(t); } } }, commands: { executeCommand: async (...a) => { commands.push(a); } } },
      };
    };
    /** A host decoder that records its calls. */
    const fakeDecoder = (more = {}) => {
      const d = {
        handled: [], resizes: [], disposed: false, hidden: [], resolution: [], bitrate: [], outputs: [], quality: [],
        handle(m) { d.handled.push(m); },
        dispose() { d.disposed = true; },
        resize(h, mh) { const changed = d.lastH !== h; d.lastH = h; d.resizes.push([h, mh]); return changed; },
        lossy: () => true,
        setHidden(on) { d.hidden.push(on); },
        setResolution(h) { d.resolution.push(h); },
        setMaxBitrateMbps(m) { d.bitrate.push(m); },
        setCompareOutput(h, kbps) { d.outputs.push([h, kbps]); return d.outputs.length > 1; },
        setQuality(p) { d.quality.push(p); },
        ...more,
      };
      return d;
    };
    const video = { width: 1920, height: 1080, fps: 25, pixFmt: 'yuv420p' };
    const nativeDecision = { tools: { ffmpeg: 'x' }, method: 'cpu', maxHeight: 1080, messageMaxHeight: 720, probed: { video, duration: 10 }, reason: 'test' };
    const open = async (handlers, n = 1) => { await handlers.message({ type: 'ready', page: n }); };
    const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

    { // Subtitles: sidecars on ready for each file clip, "Load subtitles…" selects, and both come back for an added clip.
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const asked = [];
      const sub = (name) => ({ id: `file:///${name}`, name, data: new Uint8Array([1]) });
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps({
        findSidecars: async (uri) => { asked.push(path.basename(uri.fsPath)); return uri.fsPath.endsWith('a.mp4') ? [sub('a.srt')] : []; },
        loadSubtitles: async (c) => (c ? [sub('extra.vtt')] : []),
      }) });
      viewer.show();
      await open(handlers);
      await settle();
      const subs = posts.filter((m) => m.type === 'subs');
      assert.deepStrictEqual(subs.map((m) => [m.clipId, m.key, m.tracks.map((t) => t.name), m.files === m.tracks]),
        [[clipA.id, clipA.id, ['a.srt'], true]]);
      posts.length = 0;
      await handlers.message({ type: 'loadSubs', page: 1, clipId: clipA.id });
      assert.deepStrictEqual(posts.map((m) => [m.type, m.clipId, m.select, m.tracks[0].name]), [['subs', clipA.id, true, 'extra.vtt']]);
      posts.length = 0;
      // A new page (the document reloaded): sidecars again, the loaded file restored.
      await open(handlers);
      await settle();
      assert.deepStrictEqual(posts.filter((m) => m.type === 'subs').map((m) => [m.tracks[0].name, !!m.restore]),
        [['a.srt', false], ['extra.vtt', true]]);
      posts.length = 0;
      assert.ok(await viewer.addUri(b));
      await settle();
      assert.deepStrictEqual(asked.slice(-1), ['b.mp4'], 'an added clip is searched too');
      handlers.dispose();
    }

    { // Save frame, frame links, A-B export (range, grabbed frames, abQuery), and the page's exact frames.
      const rv = recVscode();
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const calls = [];
      let decoder = null;
      const viewer = createUnifiedViewer({ vscode: rv.api, context, panel, clip: { ...clipA, native: true, decision: nativeDecision }, registry: null, deps: deps({
        saveFrame: (c, m) => { calls.push(['saveFrame', c.id, m.frame]); },
        copyLink: async (c, at) => `vscode://x/open#frame=${at.frame}`,
        exportAb: (kind, c, m) => { calls.push([kind, c && c.id, m.range]); },
        createNative: () => (decoder = fakeDecoder()),
        grabExactFrame: async ({ clip: c, decoder: d, t, isCurrent }) => {
          calls.push(['exact', c.id, d === decoder, t, isCurrent()]);
          return { png: Buffer.from([137, 80]), w: 2, h: 1, matrix: 'bt709' };
        },
      }) });
      viewer.show();
      await open(handlers);
      await settle();
      posts.length = 0;
      await handlers.message({ type: 'saveFrame', page: 1, frame: 4, data: new Uint8Array(1) });
      await handlers.message({ type: 'copyLink', page: 1, frame: 3, t: 0.12 });
      await handlers.message({ type: 'copyLink', page: 1, frame: -2 });
      assert.deepStrictEqual(rv.copied, ['vscode://x/open#frame=3']);
      assert.deepStrictEqual(posts.splice(0).map((m) => m.text), ['Link to frame 3 copied']);
      await handlers.message({ type: 'exportRange', page: 1, range: { a: 1, b: 9 } });
      await handlers.message({ type: 'clipRange', page: 1, clipId: 'c-gone', range: {} });
      await handlers.message({ type: 'ffmpegRange', page: 1, range: null });
      assert.deepStrictEqual(calls.splice(0), [['saveFrame', viewer.session.clips[0].id, 4],
        ['exportRange', clipA.id, { a: 1, b: 9 }], ['ffmpegRange', clipA.id, null]]);
      // The export asks the page for frames one by one.
      const grab = viewer.grabFrame(5);
      const ask = posts.pop();
      assert.deepStrictEqual([ask.type, ask.frame], ['exportGrab', 5]);
      await handlers.message({ type: 'exportFrame', page: 1, id: ask.id, frame: 5, data: new Uint8Array([7]) });
      assert.deepStrictEqual([...(await grab).data], [7]);
      const ac = new AbortController();
      const cancelled = viewer.grabFrame(6, ac.signal);
      ac.abort();
      assert.deepStrictEqual(await cancelled, { error: 'export cancelled' });
      const parked = viewer.grabFrame(7);
      panel.visible = false;
      handlers.view();
      assert.deepStrictEqual(await Promise.race([parked, Promise.resolve('still pending')]), { hidden: true });
      panel.visible = true;
      handlers.view();
      const pending = viewer.grabFrame(7);
      await open(handlers); // a new document: exports in flight end
      assert.deepStrictEqual(await pending, { error: 'export cancelled' });
      viewer.queryAb('clip');
      assert.deepStrictEqual(posts.pop(), { type: 'abQuery', then: 'clip', page: 1 });
      posts.length = 0;
      // Exact frames: only when the clip plays downscaled on the host.
      await handlers.message({ type: 'grabExactFrame', page: 1, reqId: 1, t: 2 });
      assert.deepStrictEqual([posts[0].type, posts[0].reqId, posts[0].error], ['exactFrame', 1, 'exact frames are for Live transcode or downscaled native ffmpeg of a video file']);
      posts.length = 0;
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      await handlers.message({ type: 'grabExactFrame', page: 1, clipId: clipA.id, reqId: 2, t: 2 });
      assert.deepStrictEqual(calls.splice(0), [['exact', clipA.id, true, 2, true]]);
      const ex = posts.pop();
      assert.deepStrictEqual([ex.type, ex.clipId, ex.reqId, ex.t, [...ex.png], ex.w, ex.matrix, Buffer.isBuffer(ex.png)],
        ['exactFrame', clipA.id, 2, 2, [137, 80], 2, 'bt709', false]);
      await handlers.message({ type: 'grabExactFrame', page: 1, reqId: 'x', t: 2 });
      assert.strictEqual(posts.length, 0, 'a request without an id gets no answer');
      handlers.dispose();
      assert.strictEqual(decoder.disposed, true);
    }

    { // Resume position and frame links: the first page opens there; positions stored as the shipped player does.
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const saved = [];
      const viewer = createUnifiedViewer({
        vscode, context, panel, clip: clipA, registry: null,
        openTarget: { goto: { frame: 12 }, savedPos: { t: 30, d: 100 }, railCarry: { open: true } },
        deps: deps({ savePos: (c, p) => { saved.push([c.fsPath, p.t]); } }),
      });
      viewer.show();
      const cfg = cfgOf(panel.webview.html);
      assert.deepStrictEqual([cfg.goto, cfg.savedPos, cfg.railCarry, cfg.sourceKind], [{ frame: 12 }, { t: 30, d: 100 }, { open: true }, 'file']);
      await open(handlers);
      const st = posts.shift();
      assert.deepStrictEqual([st.goto, st.savedPos], [{ frame: 12 }, { t: 30, d: 100 }]);
      viewer.show();
      assert.strictEqual(cfgOf(panel.webview.html).goto, undefined, 'a reloaded page does not jump again');
      await open(handlers, 2);
      posts.length = 0;
      assert.strictEqual(viewer.goto({ t: 4.5 }), true);
      assert.deepStrictEqual(posts.pop(), { type: 'goto', t: 4.5, page: 2 });
      for (const t of [10, 11, 50, 51]) await handlers.message({ type: 'pos', page: 2, t, d: 60 });
      assert.deepStrictEqual(saved, [[a.fsPath, 10], [a.fsPath, 50]], 'stored when it starts and jumps, not every second');
      handlers.dispose();
      assert.deepStrictEqual(saved.pop(), [a.fsPath, 51], 'and on close');
    }

    { // sizeFramesToView off (deps.fitTiles false): native ffmpeg keeps the decision's size, whatever the tile.
      const { panel, handlers } = fakePanel();
      const clipA = { ...(await prepareClip(a, {})), native: true, decision: nativeDecision };
      const decoders = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null,
        deps: deps({ fitTiles: () => false, createNative: (opts) => { const d = fakeDecoder(); d.opts = opts; decoders.push(d); return d; } }) });
      viewer.show();
      await open(handlers);
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 1920, h: 1080, cols: 2, rows: 1 } });
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      assert.strictEqual(decoders[0].opts.maxHeight, nativeDecision.maxHeight);
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 800, h: 450 } });
      assert.deepStrictEqual(decoders[0].resizes, [], 'never resized to the tile');
      handlers.dispose();
    }

    { // One video alone: a smaller picture waits for the next seek (logged), a larger one applies at once.
      const { panel, posts, handlers } = fakePanel();
      const clipA = { ...(await prepareClip(a, {})), native: true, decision: nativeDecision };
      const decoders = [];
      // A decoder that knows its frame size, as NativeDecoder does: resize() records the caps, the seek applies them.
      const sizing = () => {
        const d = fakeDecoder({
          w: 1280, h: 720, cap: 720,
          videoSize: () => ({ width: Math.round(d.cap * 16 / 9), height: d.cap }),
          resize(h) { d.resizes.push([h]); if (d.pending) { d.cap = h; return false; } d.cap = h; d.pending = d.cap !== d.h; return d.pending; },
        });
        return d;
      };
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null,
        deps: deps({ createNative: (opts) => { const d = sizing(); d.opts = opts; decoders.push(d); return d; } }) });
      viewer.show();
      await open(handlers);
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      logs.length = 0;
      posts.length = 0;
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 960, h: 540 } });
      assert.deepStrictEqual(posts.filter((m) => m.type === 'resize'), [], 'smaller frames wait for the next seek');
      assert.ok(logs.includes('[a.mp4] native: picture 960x540: frames 1280x720 -> 960x540 at the next seek'), `shrink: ${logs}`);
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 1920, h: 1080 } });
      assert.deepStrictEqual(posts.filter((m) => m.type === 'resize').length, 1, 'a larger picture applies at once, even with a smaller size waiting');
      handlers.dispose();
    }

    { // The log tells a lone video's decoder lines apart from a comparison's, and the tile count and adds as they happen.
      const { panel, handlers } = fakePanel();
      const clipA = { ...(await prepareClip(a, {})), native: true, decision: nativeDecision };
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null,
        deps: deps({ createNative: () => fakeDecoder() }) });
      viewer.show();
      await open(handlers);
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      assert.ok(logs.some((l) => l === '[a.mp4] native ffmpeg (cpu) at up to 1080p: test'), 'one video: "[name] native ffmpeg ..."');
      logs.length = 0;
      assert.ok(await viewer.addUri(b));
      assert.ok(logs.includes('[compare a.mp4 ↔ b.mp4] tiles: 2'), `tiles: ${logs}`);
      assert.ok(logs.includes('[compare a.mp4 ↔ b.mp4] add b.mp4'), `add: ${logs}`);
      handlers.dispose();
    }

    { // A large grid's native tiles take WebSockets: Chromium opens only 6 HTTP streams per origin.
      const { panel, handlers } = fakePanel();
      const clipA = { ...(await prepareClip(a, {})), native: true, decision: nativeDecision };
      const decoders = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null,
        deps: deps({ maxVideos: () => 8, nativeTransport: () => 'http', nativeFor: async () => nativeDecision,
          createNative: (opts) => { const d = fakeDecoder(); d.opts = opts; decoders.push(d); return d; } }) });
      viewer.show();
      await handlers.message({ type: 'ready', page: 1, origin: 'vscode-webview://abc' });
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      assert.strictEqual(decoders[0].opts.transport, 'http', 'one video: HTTP');
      for (const [i, n] of ['c', 'd', 'e', 'f'].entries()) assert.ok(await viewer.addUri(write(`${n}.mp4`, [i, 1, 2, 3])), n);
      const last = viewer.session.clips[4];
      await handlers.message({ type: 'nd', page: 1, clipId: last.id, m: { type: 'open' } });
      assert.strictEqual(decoders[decoders.length - 1].opts.transport, 'ws', 'the 5th tile: a WebSocket');
      handlers.dispose();
    }

    { // tileSize: native tiles get their new output size; a tile that must seek to apply it gets 'resize'.
      const { panel, posts, handlers } = fakePanel();
      const clipA = { ...(await prepareClip(a, {})), native: true, decision: nativeDecision };
      const decoders = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null,
        deps: deps({ createNative: (opts) => { const d = fakeDecoder(); d.opts = opts; decoders.push(d); return d; } }) });
      viewer.show();
      await open(handlers);
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 1920, h: 1080, cols: 2, rows: 1 } });
      assert.strictEqual(decoders.length, 0, 'no decoder yet: nothing to resize');
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      assert.deepStrictEqual([decoders[0].opts.maxHeight, decoders[0].opts.messageMaxHeight], [540, 540],
        'ffmpeg starts at the tile size the page already reported');
      posts.length = 0;
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 1920, h: 1080, cols: 2, rows: 1 } });
      assert.deepStrictEqual(decoders[0].resizes, [[540, 540]]);
      assert.deepStrictEqual(posts.splice(0), [{ type: 'resize', clipId: clipA.id, key: clipA.id, tiles: [clipA.id], page: 1 }]);
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 1920, h: 1080, cols: 2, rows: 1, factor: 4 } });
      assert.deepStrictEqual(decoders[0].resizes.pop(), [1080, 720], 'never above the source; messages capped');
      await handlers.message({ type: 'tileSize', page: 1, clipId: clipA.id, w: 400, h: 400 });
      assert.deepStrictEqual(decoders[0].resizes.pop(), [225, 225], 'a per-tile size is the cell');
      posts.length = 0;
      await handlers.message({ type: 'tileSize', page: 1, clipId: clipA.id, w: 400, h: 400 });
      assert.strictEqual(posts.length, 0, 'the same size: no seek');
      // Pixel tools want the file's own pixels: the built-in decoder, under a new id.
      await handlers.message({ type: 'action', page: 1, id: 'fullRes' });
      const swap = posts.pop();
      assert.deepStrictEqual([swap.type, swap.oldId, swap.clip.native], ['replaceTile', clipA.id, false]);
      assert.strictEqual(decoders[0].disposed, true);
      assert.strictEqual(viewer.decoderOf(clipA.id), null);
      handlers.dispose();
    }

    { // Live transcode: an EncodedStream per clip (when the caller can start one), its settings, and "Use original".
      const rv = recVscode();
      const { panel, posts, handlers } = fakePanel();
      const decision = { ...nativeDecision, stream: { encoder: 'h264_nvenc', remote: false } };
      const clipA = await prepareClip(a, { nativeFor: async () => decision, streams: true });
      assert.deepStrictEqual([clipA.native, clipA.transcode, clipA.decision === decision], [true, true, true]);
      const created = [];
      const prefs = [];
      const viewer = createUnifiedViewer({ vscode: rv.api, context, panel, clip: clipA, registry: null, deps: deps({
        createStream: (c, opts) => {
          const s = fakeDecoder({ views: [], setView(v) { s.views.push([v.w, v.h]); } });
          created.push({ c, opts, s });
          return s;
        },
        transcodePrefs: () => ({ transcodeMaxBitrate: 0 }),
        setTranscodePref: (m) => { prefs.push(m); },
      }) });
      viewer.show();
      assert.strictEqual(cfgOf(panel.webview.html).clips[0].native, true);
      await open(handlers);
      posts.length = 0;
      panel.visible = false;
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      const { opts, s } = created[0];
      assert.deepStrictEqual([opts.decision, opts.maxHeight, opts.hidden, created[0].c.id], [decision, 1080, true, clipA.id]);
      assert.ok(opts.maxKbps > 0, 'a bitrate cap');
      assert.deepStrictEqual(s.hidden, [true], 'a hidden panel: the stream waits');
      assert.deepStrictEqual(s.handled, [{ type: 'open' }]);
      panel.visible = true;
      opts.post({ type: 'packet', n: 1 });
      opts.post({ type: 'remoteNotice', text: 'slow link' });
      assert.deepStrictEqual(posts.splice(0).map((m) => [m.type, m.clipId, m.m && m.m.n, m.text]),
        [['nd', clipA.id, 1, undefined], ['toast', undefined, undefined, 'slow link']]);
      await handlers.message({ type: 'transcodeResolution', page: 1, clipId: clipA.id, height: 720 });
      await handlers.message({ type: 'transcodePref', page: 1, maxBitrateMbps: 8 });
      assert.deepStrictEqual([s.resolution, s.bitrate, prefs.length], [[720], [8], 1]);
      handlers.view();
      assert.deepStrictEqual(s.hidden, [true, false]);
      // One video, frames sized to the view (sizeFramesToView): the stream follows the picture (EncodedStream.setView
      // restarts or asks the page to refresh itself), never Compare's per-tile output and bitrate share.
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 1280, h: 720 } });
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 2560, h: 1440 } });
      assert.deepStrictEqual([s.views, s.outputs], [[[1280, 720], [2560, 1440]], []]);
      posts.length = 0;
      // ⚙ › "Use original video" (originalTile): the built-in decoder in the tile's place.
      await handlers.message({ type: 'originalTile', page: 1, clipId: clipA.id });
      assert.strictEqual(s.disposed, true);
      const swap = posts.pop();
      assert.deepStrictEqual([swap.type, swap.oldId, swap.clip.native], ['replaceTile', clipA.id, false]);
      opts.post({ type: 'packet', n: 2 });
      opts.onFail(new Error('late'));
      assert.strictEqual(posts.length, 0, 'the old stream is not heard any more');
      handlers.dispose();
    }

    { // sizeFramesToView off (deps.fitTiles false): one Live transcode video keeps its own size and bitrate cap.
      const { panel, handlers } = fakePanel();
      const decision = { ...nativeDecision, stream: { encoder: 'libx264', remote: false } };
      const clipA = await prepareClip(a, { nativeFor: async () => decision, streams: true });
      const created = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps({
        fitTiles: () => false, transcodePrefs: () => ({ transcodeMaxBitrate: 0 }),
        createStream: (c, opts) => {
          const s = fakeDecoder({ views: [], setView(v) { s.views.push([v.w, v.h]); } });
          created.push({ c, opts, s });
          return s;
        },
      }) });
      viewer.show();
      await open(handlers);
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      const { opts, s } = created[0];
      assert.deepStrictEqual([opts.maxHeight, opts.fitView], [1080, false]);
      await handlers.message({ type: 'tileSize', page: 1, tile: { w: 786, h: 442 } });
      assert.deepStrictEqual([s.views, s.outputs], [[], []], 'never resized to the picture or given a Compare tile output');
      handlers.dispose();
    }

    { // A failing stream falls back with a notice; Live transcode off ends the others; 'always' asks again.
      const { panel, posts, handlers } = fakePanel();
      const decision = { ...nativeDecision, stream: { encoder: 'libx264' } };
      let streaming = true;
      const nativeFor = async () => (streaming ? decision : null);
      const clipA = await prepareClip(a, { nativeFor, streams: true });
      const created = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps({
        nativeFor, createStream: (c, opts) => { const s = fakeDecoder(); created.push({ c, opts, s }); return s; },
        grabExactFrame: async () => ({ cancelled: true }),
      }) });
      viewer.show();
      await open(handlers);
      await handlers.message({ type: 'nd', page: 1, clipId: clipA.id, m: { type: 'open' } });
      posts.length = 0;
      await handlers.message({ type: 'grabExactFrame', page: 1, reqId: 3, t: 1 });
      assert.strictEqual(posts.length, 0, 'a superseded grab answers nothing');
      created[0].opts.onFail(new Error('encoder died'));
      assert.deepStrictEqual(posts.splice(0).map((m) => m.type === 'toast' ? m.text : m.type),
        ['replaceTile', 'Live transcode failed. Using the original video.']);
      const builtInId = viewer.session.clips[0].id;
      // Always: asked again; it streams now, so it reloads in place under a new id.
      await handlers.message({ type: 'transcodePref', page: 1, mode: 'always' });
      const back = posts.pop();
      assert.deepStrictEqual([back.type, back.oldId, back.reload, back.clip.native], ['replaceTile', builtInId, true, true]);
      await handlers.message({ type: 'nd', page: 1, clipId: back.newId, m: { type: 'open' } });
      assert.strictEqual(created.length, 2);
      await handlers.message({ type: 'transcodePref', page: 1, mode: 'off' });
      assert.strictEqual(created[1].s.disposed, true);
      assert.strictEqual(posts.pop().clip.native, false);
      streaming = false;
      handlers.dispose();
    }

    { // Toggling Always live reloads a local WebCodecs-playable H.264 (skipped in auto) into Live transcode.
      const policy = require('../../src/transcode_policy');
      const { panel, posts, handlers } = fakePanel();
      const h264 = { codec: 'h264', pixFmt: 'yuv420p', width: 1920, height: 1080, fps: 30, bitRate: 4e6 };
      let mode = 'auto';
      const nativeFor = async () => (policy.shouldTranscodeOnOpen({ mode, remote: undefined, video: h264 }).action === 'stream'
        ? { ...nativeDecision, probed: { video: h264, duration: 10 }, stream: { encoder: 'libx264' } } : null);
      const clipA = await prepareClip(a, { nativeFor, streams: true });
      assert.strictEqual(clipA.transcode, false, 'auto plays it directly on WebCodecs');
      const created = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps({
        nativeFor, createStream: (c, opts) => { const s = fakeDecoder(); created.push({ c, opts, s }); return s; },
      }) });
      viewer.show();
      await open(handlers);
      posts.length = 0;
      mode = 'always';
      await handlers.message({ type: 'transcodePref', page: 1, mode: 'always' });
      const back = posts.pop();
      assert.deepStrictEqual([back && back.type, back && back.oldId, back && back.clip.native], ['replaceTile', clipA.id, true]);
      await handlers.message({ type: 'nd', page: 1, clipId: back.newId, m: { type: 'open' } });
      assert.strictEqual(created.length, 1, 'the reloaded clip streams');
      handlers.dispose();
    }

    { // File changed on disk: the clip is prepared again and reloads in its tile (new id, same webview, same place).
      const { panel, posts, handlers } = fakePanel();
      const c = write('c.mp4', [1, 2, 3]);
      const clipC = await prepareClip(c, {});
      const watched = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipC, registry: null, deps: deps({
        watchDelayMs: 0,
        watchFile: (file, onChange) => { const w = { file, onChange, closed: false, close() { w.closed = true; } }; watched.push(w); return w; },
        findSidecars: async () => [],
        loadSubtitles: async () => [{ id: 'x.srt', name: 'x.srt', data: new Uint8Array(1) }],
      }) });
      viewer.show();
      await open(handlers);
      await settle();
      assert.deepStrictEqual(watched.map((w) => w.file), [c.fsPath]);
      await handlers.message({ type: 'loadSubs', page: 1 });
      await handlers.message({ type: 'pos', page: 1, t: 1.5, d: 3 });
      posts.length = 0;
      const html = panel.webview.html;
      watched[0].onChange();
      await settle();
      assert.strictEqual(posts.length, 0, 'the same mtime: no reload');
      fs.writeFileSync(c.fsPath, Buffer.from([1, 2, 3, 4, 5]));
      const later = new Date(Date.now() + 60000);
      fs.utimesSync(c.fsPath, later, later);
      watched[0].onChange();
      await until(() => posts.some((m) => m.type === 'replaceTile'), 'reloaded');
      const r = posts.find((m) => m.type === 'replaceTile');
      assert.deepStrictEqual([r.oldId, r.reload, r.clip.size, r.clip.savedPos], [clipC.id, true, 5, { t: 1.5, d: 3 }]);
      assert.notStrictEqual(r.newId, clipC.id);
      assert.strictEqual(panel.webview.html, html, 'no new page');
      assert.deepStrictEqual(viewer.session.order, [r.newId]);
      assert.strictEqual(watched[0].closed, true);
      assert.deepStrictEqual(watched.slice(1).map((w) => [w.file, w.closed]), [[c.fsPath, false]]);
      assert.ok(posts.some((m) => m.type === 'subs' && m.clipId === r.newId && m.restore), 'loaded subtitles come back');
      await handlers.message({ type: 'readBlock', page: 1, clipId: r.newId, pos: 0, len: 16 });
      assert.deepStrictEqual([...posts.pop().data], [1, 2, 3, 4, 5]);
      handlers.dispose();
      assert.strictEqual(watched[1].closed, true);
    }

    { // Transcode policy per viewing mode: one video in its own tab is no Compare; a video added beside others is.
      const seen = [];
      const nativeFor = async (file, transport, tile, o) => { seen.push([path.basename(file), o && o.compare]); return null; };
      const clipA = await prepareClip(a, { nativeFor });
      const single = fakePanel();
      const viewer = createUnifiedViewer({ vscode, context, panel: single.panel, clip: clipA, registry: null, deps: deps({ nativeFor }) });
      viewer.show();
      await viewer.addUri(b);
      const other = fakePanel();
      const clipB = await prepareClip(b, { nativeFor });
      const second = createUnifiedViewer({ vscode, context, panel: other.panel, clip: clipB, registry: null, deps: deps({ nativeFor }) });
      second.show();
      await second.addUri(a);
      assert.deepStrictEqual(seen, [['a.mp4', false], ['b.mp4', true], ['b.mp4', false], ['a.mp4', true]],
        'the same file: compare false when opened alone, true when it joins a Compare');
      single.handlers.dispose();
      other.handlers.dispose();
    }

    { // Folder ‹ / ›: Autoplay "Play next in folder" (auto) plays the next video; a manual Next does not force play.
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps({
        rail: { cache: null, probe: null, prefs: { get: () => ({}), set: () => {} }, layout: () => 'side', caseless: false },
      }) }).show();
      await open(handlers);
      await settle();
      posts.length = 0;
      await handlers.message({ type: 'neighbour', page: 1, d: 1, auto: true, rail: {} });
      const next = posts.find((m) => m.type === 'replaceTile');
      assert.deepStrictEqual([next.oldId, next.clip.label, next.autoPlay], [clipA.id, 'b.mp4', true], 'natural end: plays');
      assert.ok(posts.some((m) => m.type === 'rail' && m.op === 'pos' && m.index === 1), 'its place in the folder');
      posts.length = 0;
      await handlers.message({ type: 'neighbour', page: 1, d: -1 });
      const back = posts.find((m) => m.type === 'replaceTile');
      assert.deepStrictEqual([back.clip.label, 'autoPlay' in back], ['a.mp4', false], 'manual: play/pause as it was');
      handlers.dispose();
    }

    { // reloadAll (ffmpeg set up or changed) is one host transaction: no throwaway replaceTile per tile before the
      // refresh, the webview is set once, and the new page's sessionState carries every reloaded tile.
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps() });
      viewer.show();
      await open(handlers);
      assert.ok(await viewer.addUri(b));
      await settle();
      let sets = 0;
      let html = panel.webview.html;
      Object.defineProperty(panel.webview, 'html', { get: () => html, set: (v) => { sets++; html = v; }, configurable: true });
      posts.length = 0;
      await viewer.reloadAll('ffmpeg');
      assert.deepStrictEqual(posts.filter((m) => m.type === 'replaceTile'), [], 'no replaceTile before the refresh');
      assert.strictEqual(sets, 1, 'one webview refresh');
      await open(handlers, 2);
      const st = posts.find((m) => m.type === 'sessionState');
      assert.deepStrictEqual(st.clips.map((c) => c.label), ['a.mp4', 'b.mp4'], 'both tiles, in order');
      assert.ok(st.clips.every((c) => c.clipId !== clipA.id), 'under new ids (new decoders)');
      handlers.dispose();
    }

    { // onOpened (the "no ffmpeg" prompt): once per video this panel shows, not on the new page of a reload (reloadAll
      // renders a new page, which sends 'ready' again) or of a recreated document; a video joining in place counts as shown.
      const { panel, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const readies = [];
      const opened = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipA, registry: null, deps: deps({
        onReady: () => readies.push(1), onOpened: (v) => opened.push(v.session.clips.map((c) => c.label)),
      }) });
      viewer.show();
      await open(handlers);
      assert.deepStrictEqual(opened, [['a.mp4']]);
      await viewer.reloadAll('ffmpeg changed');
      await open(handlers, 2);
      assert.strictEqual(readies.length, 2, 'the reload made a new page');
      await open(handlers, 2);
      assert.strictEqual(readies.length, 3, 'VS Code recreated the document');
      assert.deepStrictEqual(opened, [['a.mp4']], 'not asked again for the same video');
      assert.ok(await viewer.addUri(b));
      await settle();
      await viewer.reloadAll('ffmpeg changed');
      await open(handlers, 3);
      assert.deepStrictEqual(opened, [['a.mp4']]);
      handlers.dispose();
    }

    { // Folder: latest request wins. A slow Next is overtaken by a later choice (here: the video already shown, a no-op);
      // the slow preparation finishing afterwards must not replace the tile.
      const sub = path.join(dir, 'rapid');
      fs.mkdirSync(sub);
      const w = (n) => { const p = path.join(sub, n); fs.writeFileSync(p, Buffer.from([1, 2, 3])); return Uri.file(p); };
      const x1 = w('x1.mp4');
      w('x2.mp4');
      w('x3.mp4');
      let hold = null;
      const nativeFor = async (file) => { if (hold && path.basename(file) === 'x2.mp4') await hold; return null; };
      const { panel, posts, handlers } = fakePanel();
      const clip1 = await prepareClip(x1, {});
      const replyOf = {};
      createUnifiedViewer({ vscode, context, panel, clip: clip1, registry: null, deps: deps({
        nativeFor,
        pick: async (title) => (replyOf[title] ? replyOf[title]() : undefined),
        rail: { cache: null, probe: null, prefs: { get: () => ({}), set: () => {} }, layout: () => 'side', caseless: false },
      }) }).show();
      await open(handlers);
      await settle();
      await handlers.message({ type: 'rail', page: 1, op: 'open' });
      await settle();
      const list = posts.filter((m) => m.type === 'rail' && m.op === 'list').pop();
      const idOf = (name) => list.entries.find((e) => e.name === name).id;
      posts.length = 0;
      let release;
      hold = new Promise((r) => { release = r; });
      const slow = handlers.message({ type: 'neighbour', page: 1, d: 1 }); // Next → x2.mp4, held in preparation
      await tick();
      await handlers.message({ type: 'rail', page: 1, op: 'activate', gen: list.gen, id: idOf('x1.mp4') }); // stay on x1
      release();
      await slow;
      await settle();
      assert.deepStrictEqual(posts.filter((m) => m.type === 'replaceTile').map((m) => m.clip.label), [], 'the stale Next is dropped');
      // A newer request that does replace still shows.
      hold = null;
      await handlers.message({ type: 'rail', page: 1, op: 'activate', gen: list.gen, id: idOf('x3.mp4') });
      await settle();
      assert.deepStrictEqual(posts.filter((m) => m.type === 'replaceTile').map((m) => m.clip.label), ['x3.mp4']);

      // Replace video: a second Replace on the same tile (here cancelled) makes the first, still preparing, stale.
      const shown = posts.filter((m) => m.type === 'replaceTile').pop().newId;
      posts.length = 0;
      hold = new Promise((r) => { release = r; });
      let calls = 0;
      replyOf['Replace x3.mp4'] = async () => (++calls === 1 ? [Uri.file(path.join(sub, 'x2.mp4'))] : undefined);
      const first = handlers.message({ type: 'replaceVideo', page: 1, clipId: shown });
      await tick();
      await handlers.message({ type: 'replaceVideo', page: 1, clipId: shown });
      release();
      await first;
      await settle();
      assert.strictEqual(calls, 2);
      assert.deepStrictEqual(posts.filter((m) => m.type === 'replaceTile'), [], 'the older Replace is dropped');
      handlers.dispose();
    }

    { // Folder ‹ / › with openFolderFile (Option B tab swap): delegates to host with rail state & fromAutoNext instead of replacing in place.
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const opened = [];
      const viewer = createUnifiedViewer({
        vscode, context, panel, clip: clipA, registry: null,
        openTarget: { railCarry: { open: true, width: 260, onEnd: 'next' }, railBrowse: path.dirname(a.fsPath), fromAutoNext: true },
        deps: deps({
          rail: { cache: null, probe: null, prefs: { get: () => ({}), set: () => {} }, layout: () => 'dock', caseless: false },
          openFolderFile: (_v, target, opts) => { opened.push({ target: path.basename(target), opts }); },
        }),
      });
      viewer.show();
      const cfg = cfgOf(panel.webview.html);
      assert.strictEqual(cfg.fromAutoNext, true, 'fromAutoNext carried to page cfg');
      assert.strictEqual(cfg.railCarry.onEnd, 'next', 'railCarry carried to page cfg');
      assert.strictEqual(viewer.railDir(), path.dirname(a.fsPath), 'railBrowse carried to viewer');
      await open(handlers);
      await settle();
      posts.length = 0;
      await handlers.message({ type: 'neighbour', page: 1, d: 1, auto: true, rail: { open: true, width: 260, onEnd: 'next' } });
      assert.deepStrictEqual(opened, [{ target: 'b.mp4', opts: { rail: { open: true, width: 260, onEnd: 'next' }, fromAutoNext: true } }]);
      assert.strictEqual(posts.find((m) => m.type === 'replaceTile'), undefined, 'tab swap does not replace in place');
      handlers.dispose();
    }

    { // A reload (file changed on disk) keeps the Live transcode resolution picked for the clip.
      const { panel, posts, handlers } = fakePanel();
      const e = write('e.mp4', [1, 2, 3]);
      const decision = { ...nativeDecision, stream: { encoder: 'libx264' } };
      const nativeFor = async () => decision;
      const clipE = await prepareClip(e, { nativeFor, streams: true });
      const created = [];
      const watched = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: clipE, registry: null, deps: deps({
        nativeFor, createStream: (c, opts) => { const s = fakeDecoder(); created.push({ c, opts, s }); return s; },
        watchDelayMs: 0,
        watchFile: (file, onChange) => { const w = { file, onChange, close() {} }; watched.push(w); return w; },
      }) });
      viewer.show();
      await open(handlers);
      await handlers.message({ type: 'nd', page: 1, clipId: clipE.id, m: { type: 'open' } });
      await handlers.message({ type: 'transcodeResolution', page: 1, clipId: clipE.id, height: 720 });
      assert.deepStrictEqual(created[0].s.resolution, [720]);
      fs.writeFileSync(e.fsPath, Buffer.from([1, 2, 3, 4]));
      const later = new Date(Date.now() + 60000);
      fs.utimesSync(e.fsPath, later, later);
      posts.length = 0;
      watched[0].onChange();
      await until(() => posts.some((m) => m.type === 'replaceTile'), 'reloaded under a new id');
      const r = posts.find((m) => m.type === 'replaceTile');
      assert.ok(r.reload, 'reloaded under a new id');
      await handlers.message({ type: 'nd', page: 1, clipId: r.newId, m: { type: 'open' } });
      assert.deepStrictEqual([created.length, created[1].c.id, created[1].opts.resolution], [2, r.newId, 720],
        'the recreated stream starts at the resolution the user picked');
      // A replaced tile does not inherit it.
      await viewer.session.replaceClip(r.newId, await prepareClip(b, { nativeFor, streams: true }));
      const swapped = viewer.session.clips[0];
      await handlers.message({ type: 'nd', page: 1, clipId: swapped.id, m: { type: 'open' } });
      assert.strictEqual(created[2].opts.resolution, undefined, 'another video: its own default');
      handlers.dispose();
    }

    { // A file rewritten right after it was opened still reloads: the watcher knows the mtime the clip was read at.
      const { panel, posts, handlers } = fakePanel();
      const g = write('g.mp4', [1, 2, 3]);
      const clipG = await prepareClip(g, {});
      const watched = [];
      // A slow disk (CI): the 4 libuv pool threads are busy, so the watcher's own stat runs after the rewrite.
      const busy = Array.from({ length: 4 }, () => new Promise((r) => require('crypto').pbkdf2('x', 's', 300000, 32, 'sha256', r)));
      createUnifiedViewer({ vscode, context, panel, clip: clipG, registry: null, deps: deps({
        watchDelayMs: 0,
        watchFile: (file, onChange) => { const w = { file, onChange, close() {} }; watched.push(w); return w; },
      }) }).show();
      fs.writeFileSync(g.fsPath, Buffer.from([1, 2, 3, 4]));
      const later = new Date(Date.now() + 60000);
      fs.utimesSync(g.fsPath, later, later);
      await Promise.all(busy);
      await open(handlers);
      posts.length = 0;
      watched[0].onChange();
      await until(() => posts.some((m) => m.type === 'replaceTile' && m.reload), 'reloaded');
      handlers.dispose();
    }

    { // Offers and settings: actions, whenSlow, notices, ffmpeg state, external player, Open URL, rail handoff.
      const rv = recVscode();
      const { panel, posts, handlers } = fakePanel();
      const clipA = await prepareClip(a, {});
      const calls = [];
      const viewer = createUnifiedViewer({ vscode: rv.api, context, panel, clip: clipA, registry: null, deps: deps({
        setupFfmpeg: async () => { calls.push('setupFfmpeg'); },
        setSetting: (k, v) => { calls.push([k, v]); },
        hiddenNotices: () => ['hideReducedResNotice', 'bogus'],
        ffmpegState: async () => ({ installed: false, offer: true, mb: 30 }),
        external: (c) => { calls.push(['external', c.id]); },
        openUrl: () => { calls.push('openUrl'); },
        onAction: (id) => { calls.push(['action', id]); },
        adoptMs: 30,
      }) });
      viewer.show();
      await open(handlers);
      await settle();
      assert.deepStrictEqual(posts.filter((m) => m.type !== 'sessionState').map((m) => [m.type, m.offer]),
        [['hideReducedResNotice', undefined], ['ffmpegState', true]]);
      posts.length = 0;
      for (const id of ['setupFfmpeg', 'transcodeSettings', 'nativeResolutionSettings', 'whenSlowSettings', 'useOriginalVideo']) {
        await handlers.message({ type: 'action', page: 1, id });
      }
      await handlers.message({ type: 'whenSlow', page: 1, value: 'skip' });
      await handlers.message({ type: 'whenSlow', page: 1, value: 'sometimes' });
      await handlers.message({ type: 'action', page: 1, id: 'hideSlowPlaybackNotice' });
      await handlers.message({ type: 'external', page: 1 });
      await handlers.message({ type: 'openUrl', page: 1 });
      assert.deepStrictEqual(calls, ['setupFfmpeg', ['action', 'useOriginalVideo'], ['whenSlow', 'skip'], ['external', clipA.id], 'openUrl']);
      assert.deepStrictEqual(rv.commands.map((c) => c[1]), ['@id:videoPreviewEnhanced.transcode',
        '@id:videoPreviewEnhanced.nativeMaxHeight', '@id:videoPreviewEnhanced.whenSlow']);
      assert.deepStrictEqual(posts.splice(0).map((m) => m.type), ['hideSlowPlaybackNotice'], 'no hideNotice dep: this page');
      // The folder rail moves to the tab that opens the next video.
      const adopted = viewer.railHandoff({ rail: { onEnd: 'next' }, fromAutoNext: true });
      const h = posts.pop();
      assert.deepStrictEqual([h.type, h.onEnd, h.fromAutoNext], ['railHandoff', 'next', true]);
      await handlers.message({ type: 'railAdopted', page: 1, id: h.id, ok: true });
      assert.strictEqual(await adopted, true);
      const timedOut = viewer.railHandoff({ rail: {} });
      assert.strictEqual(await timedOut, false);
      assert.strictEqual(posts.pop().type, 'railHandoffCancel');
      handlers.dispose();
    }

    { // URL and image-sequence clips: no file, no folder; their decoders come from the caller; HLS quality.
      const { panel, posts, handlers } = fakePanel();
      const urlClip = sourceClip('url', 'https://media.example/secret/a.m3u8', { label: 'a.m3u8', duration: 9 });
      assert.ok(/^u[0-9a-f]{16}$/.test(urlClip.id));
      const ios = [];
      let dec = null;
      const calls = [];
      const viewer = createUnifiedViewer({ vscode, context, panel, clip: urlClip, registry: null, deps: deps({
        rail: { cache: null, probe: null, prefs: { get: () => ({}), set: () => {} }, layout: () => 'side', caseless: false },
        openUrlStream: (c, io) => { ios.push(io); dec = fakeDecoder(); return dec; },
        copyLink: () => { calls.push('copyLink'); return 'never'; },
        external: (c) => { calls.push(['external', c.id]); },
        findSidecars: async () => { calls.push('sidecars'); return []; },
      }) });
      viewer.show();
      const html = panel.webview.html;
      assert.ok(!html.includes('media.example'), 'the URL stays on the host');
      const cfg = cfgOf(html);
      assert.deepStrictEqual([cfg.sourceKind, cfg.clips[0].sourceKind, cfg.clips[0].native, cfg.rail], ['url', 'url', true, null]);
      assert.strictEqual(panel.title, 'a.m3u8');
      await open(handlers);
      await settle();
      assert.strictEqual(posts.shift().sourceKind, 'url');
      posts.length = 0;
      await handlers.message({ type: 'readBlock', page: 1, clipId: urlClip.id, pos: 0, len: 4 });
      assert.strictEqual(posts.length, 0, 'no blocks for a URL');
      await handlers.message({ type: 'nd', page: 1, clipId: urlClip.id, m: { type: 'open' } });
      assert.deepStrictEqual(dec.handled, [{ type: 'open' }]);
      ios[0].post({ type: 'meta', n: 1 });
      assert.deepStrictEqual([posts[0].type, posts[0].clipId, posts[0].m.n], ['nd', urlClip.id, 1]);
      posts.length = 0;
      for (const pick of ['auto', 2, 'x', -1]) await handlers.message({ type: 'quality', page: 1, pick });
      assert.deepStrictEqual(dec.quality, ['auto', 2]);
      await handlers.message({ type: 'copyLink', page: 1, frame: 3 });
      assert.deepStrictEqual(posts.pop().text, 'Frame links work for video files only, not URLs');
      await handlers.message({ type: 'external', page: 1 });
      await handlers.message({ type: 'rail', page: 1, op: 'list' });
      assert.deepStrictEqual(calls, [['external', urlClip.id]], 'no sidecars, no link, no rail for a URL');
      ios[0].onFail(new Error('404'));
      assert.strictEqual(dec.disposed, true);
      assert.strictEqual(posts.pop().text, 'a.m3u8 cannot be played.');
      handlers.dispose();

      const seq = fakePanel();
      const seqClip = sourceClip('sequence', '/frames/img_%04d.png', { label: 'img_####.png' });
      let opened = 0;
      createUnifiedViewer({ vscode, context, panel: seq.panel, clip: seqClip, registry: null, deps: deps({
        openSequence: () => { opened++; return fakeDecoder(); },
      }) }).show();
      assert.strictEqual(cfgOf(seq.panel.webview.html).sourceKind, 'sequence');
      await open(seq.handlers);
      seq.posts.length = 0;
      await seq.handlers.message({ type: 'nd', page: 1, m: { type: 'open' } });
      assert.strictEqual(opened, 1);
      await seq.handlers.message({ type: 'copyLink', page: 1, frame: 1 });
      assert.strictEqual(seq.posts.pop().text, 'Links work for video files only');
      seq.handlers.dispose();
    }

    { // Native Compare transfer budget: at 2× speed on a 4×1080p grid, tiles scale down together to stay within 400 MB/s.
      const { panel, posts, handlers } = fakePanel();
      const dec1080 = {
        ...nativeDecision,
        maxHeight: 1080,
        messageMaxHeight: 720,
        probed: { video: { width: 1920, height: 1080, fps: 30, duration: 5 }, audio: [] },
      };
      const nativeFor = async () => dec1080;
      const clips = await Promise.all([a, b, write('c.mp4', [3]), write('d.mp4', [4])].map((u) => prepareClip(u, { nativeFor })));
      const created = [];
      const viewer = createUnifiedViewer({
        vscode, context, panel, clip: clips[0], registry: null,
        deps: deps({
          nativeFor,
          createNative: (opts) => {
            const d = fakeDecoder();
            d.w = Math.round(opts.maxHeight * 16 / 9);
            d.h = opts.maxHeight;
            d.resize = (h, mh) => {
              d.resizes.push([h, mh]);
              if (d.h === h) return false;
              d.h = h;
              d.w = Math.round(h * 16 / 9);
              return true;
            };
            created.push(d);
            return d;
          },
        }),
      });
      viewer.show();
      await open(handlers);
      for (const c of clips.slice(1)) await viewer.session.addClip(c);
      for (const c of clips) await handlers.message({ type: 'nd', page: 1, clipId: c.id, m: { type: 'open' } });
      await handlers.message({
        type: 'tileSize', page: 1,
        tile: { w: 1920, h: 1080, n: 4, rate: 2, tiles: clips.map((c) => ({ clipId: c.id, w: 1920, h: 1080 })) },
      });
      const bytes = created.reduce((sum, d) => sum + d.h * (d.h * 16 / 9) * 30 * 1.5 * 2, 0);
      assert.ok(created.every((d) => d.h > 0 && d.h < 1080), `expected scaled heights <1080 at 2×, got ${created.map((d) => d.h)}`);
      assert.ok(bytes >= 380e6 && bytes <= 400e6, `expected 2× grid within 400 MB/s budget, got ${(bytes / 1e6).toFixed(1)} MB/s`);
      handlers.dispose();
    }
  } finally {
    await tick(); // the file handles close
    fs.rmSync(dir, { recursive: true, force: true });
  }
  finish('unified_viewer_test OK');
})().catch((e) => { console.error(e); process.exit(1); });
