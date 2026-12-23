'use strict';
// node test/host/rangecmd_test.js: the extension's A-B frame export (stride prompt, limits, overwrite) and the
// exclusive write. Names, checks and the ffmpeg command line are in test/vitest/rangecmd and cliprange tests.
const { finish } = require('../lib/finish');
const assert = require('assert');
const r = require('../../src/rangecmd');

// End-to-end host exportRange flow with stride (default 1, > 1, > span, MAX_FRAMES/CONFIRM_FRAMES, invalid & cancelled).
(async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { load, webviewConfig } = require('./mock_vscode');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe_range_'));
  const file = path.join(dir, 'clip.mp4');
  fs.writeFileSync(file, '');

  let inputReply = '5';
  let inputBoxes = [];
  let warnings = [];
  let infos = [];
  let written = [];
  let progresses = [];
  let existingFiles = [];
  let confirmReply = 'Export';
  let overwriteReply = 'Overwrite';

  const h = load({
    settings: { 'videoPreviewEnhanced.decoder': 'builtin' },
    setup(vscode) {
      vscode.window.showInputBox = async (o) => {
        inputBoxes.push(o);
        return typeof inputReply === 'function' ? inputReply(o) : inputReply;
      };
      vscode.window.showWarningMessage = async (msg) => {
        warnings.push(msg);
        if (msg.startsWith('Export ')) return confirmReply;
        if (msg.startsWith('Overwrite ')) return overwriteReply;
        return undefined;
      };
      vscode.window.showInformationMessage = async (msg) => { infos.push(msg); return undefined; };
      vscode.window.showOpenDialog = async () => [vscode.Uri.file(dir)];
      vscode.workspace.fs.readDirectory = async () => existingFiles.map((n) => [n, 1]);
      vscode.workspace.fs.writeFile = async (uri, data) => { written.push([path.basename(uri.fsPath), data[0]]); };
      vscode.workspace.fs.writeFileExclusive = async (uri, data) => { written.push([path.basename(uri.fsPath), data[0]]); return 'written'; };
      vscode.window.withProgress = async (_options, run) => run(
        { report(p) { progresses.push(p); } },
        { onCancellationRequested: () => ({ dispose() {} }) },
      );
    },
  });

  const s = h.open(file);
  try {
    await s.send({ type: 'ready' }); // the viewer posts to its page once it is ready
    const page = webviewConfig(s.panel.webview).page;
    const origPost = s.panel.webview.postMessage;
    const grabbed = [];
    s.panel.webview.postMessage = (m) => {
      const res = origPost(m);
      if (m.type === 'exportGrab') {
        grabbed.push(m.frame);
        queueMicrotask(() => {
          s.send({ type: 'exportFrame', page, id: m.id, frame: m.frame, data: Uint8Array.of(m.frame + 1) });
        });
      }
      return res;
    };

    // 1. Stride = 5 across frames 0..10 -> exports frames 0, 5, 10 as _f000001.png, _f000006.png, _f000011.png.
    inputReply = '5';
    await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 10, fps: 30 } });
    assert.strictEqual(inputBoxes.length, 1);
    assert.strictEqual(inputBoxes[0].value, '1');
    assert.deepStrictEqual(grabbed, [0, 5, 10]);
    assert.deepStrictEqual(written, [
      ['clip_f000001.png', 1],
      ['clip_f000006.png', 6],
      ['clip_f000011.png', 11],
    ]);
    assert.deepStrictEqual(progresses.map((p) => p.message), ['1 / 3', '2 / 3', '3 / 3']);
    const totalInc = progresses.reduce((sum, p) => sum + (p.increment || 0), 0);
    assert.ok(Math.abs(totalInc - 100) < 1e-6, `expected total increment 100, got ${totalInc}`);

    // 2. Stride > span (fa=2, fb=6, stride=10) -> exports just frame 2 (_f000003.png).
    grabbed.length = 0; written.length = 0; progresses.length = 0;
    inputReply = '10';
    await s.send({ type: 'exportRange', page, range: { fa: 2, fb: 6, fps: 30 } });
    assert.deepStrictEqual(grabbed, [2]);
    assert.deepStrictEqual(written, [['clip_f000003.png', 3]]);
    assert.deepStrictEqual(progresses.map((p) => p.message), ['1 / 1']);

    // 3. Long span (3000 frames > MAX_FRAMES=2000) with stride 1000 -> 3 exported frames (no MAX_FRAMES or CONFIRM_FRAMES block).
    grabbed.length = 0; written.length = 0; warnings.length = 0;
    inputReply = '1000';
    await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 2999, fps: 30 } });
    assert.strictEqual(warnings.length, 0);
    assert.deepStrictEqual(grabbed, [0, 1000, 2000]);
    assert.deepStrictEqual(written.map(([n]) => n), ['clip_f000001.png', 'clip_f001001.png', 'clip_f002001.png']);

    // 4. Exported count > MAX_FRAMES even with stride (fa=0, fb=5000, stride=2 -> 2501 frames) -> refused before folder pick.
    grabbed.length = 0; written.length = 0; warnings.length = 0;
    inputReply = '2';
    await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 5000, fps: 30 } });
    assert.strictEqual(warnings.length, 1);
    assert.ok(/2501 frames at stride 2; export takes at most 2000/.test(warnings[0]), warnings[0]);
    assert.strictEqual(grabbed.length, 0);

    // 5. Overwrite check only counts existing files matching the strided frame indices.
    grabbed.length = 0; written.length = 0; warnings.length = 0;
    existingFiles = ['clip_f000002.png', 'clip_f000006.png']; // frame 2 is skipped by stride 5; frame 6 is hit
    inputReply = '5';
    overwriteReply = 'Cancel';
    await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 10, fps: 30 } });
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].startsWith('Overwrite 1 existing file?'), warnings[0]);
    assert.strictEqual(grabbed.length, 0);
    existingFiles = [];

    // 6. User cancels stride prompt (undefined) -> no warnings, no errors, no frames exported.
    grabbed.length = 0; written.length = 0; warnings.length = 0; infos.length = 0;
    inputReply = undefined;
    await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 10, fps: 30 } });
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(infos.length, 0);
    assert.strictEqual(grabbed.length, 0);

    // 7. Invalid stride returned from prompt -> rejected cleanly with warning, no frames exported.
    for (const bad of ['0', '-2', '1.5', 'abc', '']) {
      grabbed.length = 0; written.length = 0; warnings.length = 0;
      inputReply = bad;
      await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 10, fps: 30 } });
      assert.strictEqual(warnings.length, 1, `expected warning for ${bad}`);
      assert.strictEqual(grabbed.length, 0);
    }

    // 8. Unsafe integer frame endpoints (2 ** 53) are rejected cleanly before counting or looping.
    assert.ok(r.rangeProblem({ fa: 2 ** 53, fb: 2 ** 53, fps: 30 }));
    assert.strictEqual(r.rangeFrameCount({ fa: 2 ** 53, fb: 2 ** 53 }, 1), 0);

    // 9. CONFIRM_FRAMES boundary (300 vs 301 strided targets): 300 skips prompt, 301 prompts and honours Cancel.
    grabbed.length = 0; written.length = 0; warnings.length = 0;
    inputReply = '2';
    confirmReply = 'Cancel';
    await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 598, fps: 30 } }); // 300 strided targets
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(grabbed.length, 300);

    grabbed.length = 0; written.length = 0; warnings.length = 0;
    inputReply = '2';
    confirmReply = 'Cancel';
    await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 600, fps: 30 } }); // 301 strided targets
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].startsWith('Export 301 frames as PNG?'), warnings[0]);
    assert.strictEqual(grabbed.length, 0);
    confirmReply = 'Export';

    // 10. VFR / gapped video settling on an off-grid frame whose PNG already exists prompts before writing.
    grabbed.length = 0; written.length = 0; warnings.length = 0;
    existingFiles = ['clip_f000007.png']; // off-grid for stride 5 (targets 0, 5, 10), but frame 5 settles on 6 -> f000007
    inputReply = '5';
    overwriteReply = 'Cancel';
    const normalPost = s.panel.webview.postMessage;
    s.panel.webview.postMessage = (m) => {
      if (m.type === 'exportGrab') {
        grabbed.push(m.frame);
        const settled = m.frame === 5 ? 6 : m.frame;
        queueMicrotask(() => {
          s.send({ type: 'exportFrame', page, id: m.id, frame: settled, data: Uint8Array.of(settled + 1) });
        });
        return origPost(m);
      }
      return normalPost(m);
    };
    try {
      await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 10, fps: 30 } });
      assert.strictEqual(warnings.length, 1);
      assert.ok(warnings[0].startsWith('Overwrite existing file clip_f000007.png?'), warnings[0]);
      assert.deepStrictEqual(written, [['clip_f000001.png', 1]]);
      assert.deepStrictEqual(grabbed, [0, 5]);
    } finally {
      s.panel.webview.postMessage = normalPost;
      existingFiles = [];
    }

    // 11. Accepting preflight overwrite for clip_f000001.png does NOT authorize overwriting an unapproved off-grid clip_f000007.png.
    grabbed.length = 0; written.length = 0; warnings.length = 0;
    existingFiles = ['clip_f000001.png', 'clip_f000007.png'];
    inputReply = '5';
    let overwriteCalls = 0;
    const origWarn = h.vscode.window.showWarningMessage;
    h.vscode.window.showWarningMessage = async (msg) => {
      warnings.push(msg);
      if (msg.startsWith('Overwrite ')) {
        overwriteCalls++;
        return overwriteCalls === 1 ? 'Overwrite' : 'Cancel'; // approve preflight, decline off-grid
      }
      return origWarn(msg);
    };
    const normalPost2 = s.panel.webview.postMessage;
    s.panel.webview.postMessage = (m) => {
      if (m.type === 'exportGrab') {
        grabbed.push(m.frame);
        const settled = m.frame === 5 ? 6 : m.frame;
        queueMicrotask(() => {
          s.send({ type: 'exportFrame', page, id: m.id, frame: settled, data: Uint8Array.of(settled + 1) });
        });
        return origPost(m);
      }
      return normalPost2(m);
    };
    try {
      await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 10, fps: 30 } });
      assert.strictEqual(warnings.length, 2);
      assert.ok(warnings[0].startsWith('Overwrite 1 existing file?'), warnings[0]);
      assert.ok(warnings[1].startsWith('Overwrite existing file clip_f000007.png?'), warnings[1]);
      assert.deepStrictEqual(written, [['clip_f000001.png', 1]]);
    } finally {
      h.vscode.window.showWarningMessage = origWarn;
      s.panel.webview.postMessage = normalPost2;
      existingFiles = [];
    }

    // 12. Failed readDirectory still protects existing files via stat (including case-insensitive/concurrent files).
    grabbed.length = 0; written.length = 0; warnings.length = 0;
    const origReadDir = h.vscode.workspace.fs.readDirectory;
    const origStat = h.vscode.workspace.fs.stat;
    h.vscode.workspace.fs.readDirectory = async () => { throw new Error('EACCES'); };
    h.vscode.workspace.fs.stat = async (uri) => {
      if (path.basename(uri.fsPath).toLowerCase() === 'clip_f000006.png') return { type: 1, size: 10 };
      const err = new Error('not found');
      err.code = 'FileNotFound';
      throw err;
    };
    inputReply = '5';
    overwriteReply = 'Cancel';
    try {
      await s.send({ type: 'exportRange', page, range: { fa: 0, fb: 10, fps: 30 } });
      assert.strictEqual(warnings.length, 1);
      assert.ok(warnings[0].startsWith('Overwrite existing file clip_f000006.png?'), warnings[0]);
      assert.deepStrictEqual(written, [['clip_f000001.png', 1]]);
    } finally {
      h.vscode.workspace.fs.readDirectory = origReadDir;
      h.vscode.workspace.fs.stat = origStat;
    }

    console.log('rangecmd: ok');
  } finally {
    s.panel.dispose();
    h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

(async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { writeNew } = require('../../src/exclusivewrite');
  const { load } = require('./mock_vscode');
  const { Uri } = load().vscode;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe_excl_'));
  try {
    // a) A file that appears between the stat check and the write is not overwritten (real 'wx').
    const target = path.join(dir, 'clip_f000001.png');
    const wsFs = {
      stat: async () => { const e = new Error('nf'); e.code = 'FileNotFound'; throw e; }, // the check said: free
      writeFile: async (u, d) => fs.promises.writeFile(u.fsPath, d),
    };
    fs.writeFileSync(target, 'theirs'); // ...then someone creates it
    assert.strictEqual(await writeNew(wsFs, Uri.file(target), Uint8Array.of(1)), 'exists');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'theirs');
    // approved overwrite still replaces it; a free name is created
    assert.strictEqual(await writeNew(wsFs, Uri.file(target), Uint8Array.of(7), { overwrite: true }), 'written');
    assert.deepStrictEqual([...fs.readFileSync(target)], [7]);
    const fresh = path.join(dir, 'fresh.png');
    assert.strictEqual(await writeNew(wsFs, Uri.file(fresh), Uint8Array.of(2)), 'written');
    assert.strictEqual(await writeNew(wsFs, Uri.file(fresh), Uint8Array.of(3)), 'exists');
    assert.deepStrictEqual([...fs.readFileSync(fresh)], [2]);
    // other errors propagate
    await assert.rejects(writeNew(wsFs, Uri.file(path.join(dir, 'no', 'x.png')), Uint8Array.of(1)), /ENOENT/);

    // b) Concurrent exports to one non-file URI: exactly one writes; the stat in the lock sees it for the rest.
    const store = new Map();
    let active = 0;
    let maxActive = 0;
    const virt = {
      stat: async (u) => {
        active++; maxActive = Math.max(maxActive, active);
        await new Promise((res) => setImmediate(res));
        active--;
        if (!store.has(u.toString())) { const e = new Error('nf'); e.code = 'FileNotFound'; throw e; }
        return { type: 1 };
      },
      writeFile: async (u, d) => { await new Promise((res) => setImmediate(res)); store.set(u.toString(), d[0]); },
    };
    const vuri = Uri.from({ scheme: 'vscode-vfs', authority: 'x', path: '/a/clip_f000001.png' });
    const results = await Promise.all([1, 2, 3, 4].map((n) => writeNew(virt, vuri, Uint8Array.of(n))));
    assert.deepStrictEqual(results.filter((x) => x === 'written').length, 1);
    assert.strictEqual(results.filter((x) => x === 'exists').length, 3);
    assert.strictEqual(store.get(vuri.toString()), 1);
    assert.strictEqual(maxActive, 1, 'stat+write for one URI never overlap');
    finish('rangecmd exclusive write: ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
