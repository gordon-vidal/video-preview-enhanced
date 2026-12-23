'use strict';
// Open together (src/burst.js): videos VS Code opens in one burst (an Explorer multi-selection) become one
// compare. The host with a fake VS Code: a burst becomes one viewer in the first video's tab and the other tabs
// close; one video, or videos a moment apart, are untouched; a capturing viewer takes them instead; the setting
// turns it off. The burst rules themselves are in test/vitest/burst.test.ts.
const { finish } = require('../lib/finish');
const assert = require('assert');

// ---- the host: a burst becomes one viewer in the first video's tab (src/extension.js openBurst) ----
process.env.VPE_BURST_MS = '60';
const { load } = require('./mock_vscode');
const { make } = require('../media/make_cases_media');
(async () => {
  const a = make('s_h264.mp4');
  const b = make('rotated.mp4');
  assert.ok(a && b, 'ffmpeg test clips');
  const settings = { 'videoPreviewEnhanced.decoder': 'builtin' };
  const infos = [];
  const h2 = load({ settings, setup: (v) => {
    v.window.showInformationMessage = async (m, ...buttons) => { infos.push([m, ...buttons]); return undefined; };
  } });
  const W = h2.vscode;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const names = (v) => (v.panel.webview.html ? v.cfg().clips.map((c) => c.name) : []);
  const opened = (v, name) => v.posted.some((m) => m.type === 'openVideo' && m.label === name);
  const closed = (v) => { let gone = false; v.panel.onDidDispose(() => { gone = true; }); return () => gone; };
  try {
    // One video: a viewer of its own.
    const one = h2.open(a);
    await one.shown;
    await sleep(150);
    assert.deepStrictEqual(names(one), ['s_h264.mp4'], 'one video is untouched');
    // Two videos a moment apart (more than the window): two viewers.
    const x = h2.open(b);
    await x.shown;
    await sleep(150);
    assert.deepStrictEqual([names(one), names(x)], [['s_h264.mp4'], ['rotated.mp4']], 'videos apart are untouched');
    // A burst of two: one viewer with both, in the first tab; the other tab closes.
    const p1 = h2.open(a);
    const p2 = h2.open(b);
    const p2Closed = closed(p2);
    await Promise.all([p1.shown, p2.shown]);
    await sleep(100);
    assert.deepStrictEqual(names(p1), ['s_h264.mp4', 'rotated.mp4'], 'both videos, in order');
    assert.ok(p2Closed() && !p2.panel.webview.html, 'the burst\'s other tab closes unused');
    assert.strictEqual(infos.length, 0, 'no notice popup, not even the first time');
    assert.strictEqual(h2.context.globalState.get('videoPreviewEnhanced.openTogetherNoticed'), undefined, 'nothing remembered');
    // Again: still no notice.
    const r1 = h2.open(a);
    const r2 = h2.open(b);
    await Promise.all([r1.shown, r2.shown]);
    await sleep(100);
    assert.strictEqual(infos.length, 0, 'still no notice');

    // A viewer that captures takes the opens instead (Add from the Explorer): no burst.
    await one.send({ type: 'ready' });
    await one.send({ type: 'capture', on: true });
    const c1 = h2.open(a);
    const c2 = h2.open(b);
    await Promise.all([c1.shown, c2.shown]);
    await sleep(100);
    assert.ok(!c1.panel.webview.html && !c2.panel.webview.html, 'both went to the capturing viewer');
    assert.ok(opened(one, 'rotated.mp4'), 'the capturing viewer has the new video');
    await W._commands['videoPreviewEnhanced.stopAddFromExplorer']();

    // The setting turns it off.
    settings['videoPreviewEnhanced.compare.openTogether'] = false; // read at each open
    const q1 = h2.open(a);
    const q2 = h2.open(b);
    await Promise.all([q1.shown, q2.shown]);
    await sleep(100);
    assert.deepStrictEqual([names(q1), names(q2)], [['s_h264.mp4'], ['rotated.mp4']], 'setting off: separate tabs');
  } finally { h2.dispose(); }
})().then(() => { finish('burst: ok'); process.exit(0); }, (e) => { console.error(e); process.exit(1); });
