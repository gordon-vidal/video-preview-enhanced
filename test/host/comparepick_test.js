'use strict';
// The commands that put videos side by side in a viewer (src/extension.js): "Add video" quick pick, Compare
// folder, Add to Compare and dropped videos. The pure rules are in test/vitest/comparepick.test.ts.
const { finish } = require('../lib/finish');
const assert = require('assert');
const path = require('path');
const { load } = require('./mock_vscode');
const { setPickHook } = require('../../src/comparepick');
const { make } = require('../media/make_cases_media');

// ---- the commands (src/extension.js over the viewer) ----
(async () => {
  const a = make('s_h264.mp4');
  const b = make('rotated.mp4');
  assert.ok(a && b, 'ffmpeg test clips');
  const folder = path.dirname(a);
  const h = load({ settings: { 'videoPreviewEnhanced.decoder': 'builtin', 'videoPreviewEnhanced.compare.maxVideos': 4 } });
  try {
    const V = h.vscode;
    const panels = h.autoPanels();
    const names = (p) => p.cfg().clips.map((c) => c.name);
    const joined = (p) => p.posted.filter((m) => m.type === 'openVideo').map((m) => m.label);
    const shown = (p) => [...names(p), ...joined(p)];
    V.window.showWarningMessage = async () => undefined;
    V.workspace.fs.readDirectory = async (u) => (u.toString() === V.Uri.file(folder).toString()
      ? [[path.basename(a), 1], [path.basename(b), 1], ['sub', 2], ['x.txt', 1]]
      : []);
    V.workspace.findFiles = async () => [V.Uri.file(path.join(folder, 'other', 'w.mp4'))];
    V.workspace.asRelativePath = (u) => path.basename(u.fsPath);
    const uriA = V.Uri.file(a);
    const ctx = (key) => ((V.executed || []).filter((c) => c[0] === 'setContext' && c[1] === key).pop() || [])[2] === true;
    // Plain D and its command are gone; the page's "+ Add video" asks the same rows.
    assert.ok(!V._commands['videoPreviewEnhanced.comparePick'], 'no comparePick command');

    // "+ Add video" in a viewer (pickVideo): the test hook answers from the quick pick's rows; the video joins.
    const viewerA = h.open(a);
    await viewerA.send({ type: 'ready' });
    let items = null;
    setPickHook(async (it) => { items = it; return it.find((i) => i.uri && i.label === path.basename(b)); });
    await viewerA.send({ type: 'pickVideo', exclude: [] });
    assert.deepStrictEqual(items.map((i) => i.label), ['Same folder', path.basename(b), 'Workspace', 'w.mp4', '', '$(list-tree) Click videos in the Explorer…', '$(folder-opened) Browse…'], 'rows');
    assert.strictEqual(items[0].kind, -1, 'sections are separators');
    assert.deepStrictEqual(joined(viewerA), [path.basename(b)], 'the picked video joins the viewer');
    assert.ok(ctx('videoPreviewEnhanced.compareOpen'), 'the compare-open context key is on');
    assert.ok(!ctx('videoPreviewEnhanced.addMode'), 'a picked video joins with Capture off');

    // Browse… goes to the open dialog; cancelled there: nothing. Escape: nothing either.
    let dialogs = 0;
    V.window.showOpenDialog = async () => { dialogs++; return undefined; };
    setPickHook(async (it) => it.find((i) => i.browse));
    await viewerA.send({ type: 'pickVideo', exclude: [] });
    assert.strictEqual(dialogs, 1, 'Browse… opens the dialog');
    setPickHook(async () => undefined);
    await viewerA.send({ type: 'pickVideo', exclude: [] });
    assert.deepStrictEqual(joined(viewerA), [path.basename(b)]);
    setPickHook(null);
    viewerA.panel.dispose();

    // Folder, file and mixed Explorer selections all route through the same command.
    const infos = [];
    V.window.showInformationMessage = async (m) => { infos.push(m); return undefined; };
    const folderUri = V.Uri.file(folder);
    V.workspace.fs.stat = async (uri) => ({ type: uri.toString() === folderUri.toString() ? 2 : 1 });
    const add = V._commands['videoPreviewEnhanced.addToCompare'];
    await V._commands['videoPreviewEnhanced.compareFolder'](folderUri);
    let current = panels.at(-1);
    assert.strictEqual(panels.length, 1, 'the folder opens in one viewer');
    assert.deepStrictEqual(names(current), [path.basename(b), path.basename(a)], 'in natural order');
    assert.deepStrictEqual(infos, [], 'no message for two videos');
    await current.send({ type: 'ready' });
    current.panel.active = true;
    current.setVisible(true); // the viewer becomes the active one
    V.workspace.fs.readDirectory = async (u) => (u.toString() === folderUri.toString()
      ? [[path.basename(a), 1], ['nested.mp4', 2], ['one.mp4', 1], ['x.txt', 1]]
      : []);
    const one = V.Uri.file(path.join(folder, 'one.mp4'));
    require('fs').copyFileSync(a, one.fsPath);
    await add(one, [one, folderUri]);
    assert.strictEqual(panels.length, 1, 'the mixed selection joins the active viewer');
    assert.deepStrictEqual(shown(current), [path.basename(b), path.basename(a), 'one.mp4'], 'folder overlap is skipped');

    // None: said so. Beyond the space: says how many were skipped and adds what fits.
    V.workspace.fs.readDirectory = async () => [];
    await add(folderUri);
    assert.ok(/no videos/.test(infos.pop()), 'none: said so');
    V.workspace.fs.readDirectory = async () => Array.from({ length: 10 }, (_, i) => [`clip${i + 1}.mp4`, 1]);
    for (let i = 1; i <= 10; i++) require('fs').copyFileSync(a, path.join(folder, `clip${i}.mp4`));
    await add(folderUri);
    assert.ok(/skipped 9 videos/.test(infos.pop()), 'reports unique videos beyond the available space');
    assert.ok(shown(current).includes('clip1.mp4') && !shown(current).includes('clip2.mp4'), 'adds what fits');
    current.panel.dispose();

    // A drop on a viewer's page: videos only, files only, not the file itself.
    const dropTo = h.open(a);
    await dropTo.send({ type: 'ready' });
    await dropTo.send({ type: 'compareDrop', uris: ['file:///tmp/readme.md', uriA.toString(), 'http://h/a.mp4',
      'file://share.invalid/videos/a.mp4', 'vscode-remote://ssh-remote+other/a.mp4'] });
    assert.deepStrictEqual(joined(dropTo), [], 'nothing usable dropped');
    await dropTo.send({ type: 'compareDrop', uris: [V.Uri.file(b).toString()] });
    assert.deepStrictEqual(joined(dropTo), [path.basename(b)], 'a dropped video joins the viewer');
    dropTo.panel.dispose();

    // End-to-end compareFolder on a folder whose videos live only in subfolders.
    const recUri = V.Uri.file(path.join(folder, 'recording'));
    const cam1Uri = V.Uri.joinPath(recUri, 'cam1');
    const cam2Uri = V.Uri.joinPath(recUri, 'cam2');
    for (const [dirUri, file] of [[cam1Uri, a], [cam2Uri, b]]) {
      require('fs').mkdirSync(dirUri.fsPath, { recursive: true });
      require('fs').copyFileSync(file, path.join(dirUri.fsPath, path.basename(file)));
    }
    V.workspace.fs.stat = async (u) => ({ type: u.toString() === recUri.toString() ? 2 : 1 });
    V.workspace.fs.readDirectory = async (u) => {
      if (u.toString() === recUri.toString()) return [['cam2', 2], ['cam1', 2]];
      if (u.toString() === cam1Uri.toString()) return [[path.basename(a), 1]];
      if (u.toString() === cam2Uri.toString()) return [[path.basename(b), 1]];
      return [];
    };
    const nested = await V._commands['videoPreviewEnhanced.compareFolder'](recUri);
    assert.deepStrictEqual(nested.session.clips.map((c) => c.uri.toString()),
      [V.Uri.joinPath(cam1Uri, path.basename(a)).toString(), V.Uri.joinPath(cam2Uri, path.basename(b)).toString()],
      'compareFolder opens subfolder videos in natural subfolder order');
    nested.panel.dispose();
  } finally {
    setPickHook(null);
    h.dispose();
    const fs = require('fs');
    fs.rmSync(path.join(folder, 'recording'), { recursive: true, force: true });
    for (const n of ['one.mp4', ...Array.from({ length: 10 }, (_, i) => `clip${i + 1}.mp4`)]) fs.rmSync(path.join(folder, n), { force: true });
  }
})().then(() => { finish('comparepick: ok'); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
