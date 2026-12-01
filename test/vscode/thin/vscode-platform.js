'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../lib');
const { clickWebview, pressSpace } = require('../trusted-input');
const { check, generated } = require('../thin-actions');

const file = generated('s_h264.mp4');
const other = generated('rotated.mp4');
const tabs = (vs, predicate, what) => lib.waitProbe(() => lib.hostState(vs), predicate, what);

module.exports = [
  check('keybinding', file, async (P, vs) => {
    const state = await lib.probe(vs, { action: 'defaultKeybindings', keys: ['space', 'ctrl+k'] },
      'debug keybindings');
    assert.ok(state.found.some((binding) => binding.key.toLowerCase().startsWith('ctrl+k')));
    const [x, y, width] = (await P.state()).stageRect;
    await clickWebview(vs, x + width / 2, y + 4);
    P.pause();
    await P.waitState((s) => !s.playing, { what: 'focused player is paused' });
    await pressSpace(vs);
    await P.waitState((s) => s.playing, { what: 'Space reaches the player' });
  }),
  check('frame-link', null, async (_, vs, h) => {
    const P = new lib.Player(vs, h, file());
    await vs.openUrl(`vscode://gordon-vidal.video-preview-enhanced/open?frame=16&file=${encodeURIComponent(P.file)}`);
    await lib.waitOpen(P);
    await P.waitState((s) => s.frame === 15 && !s.playing, { what: 'linked frame' });
  }, { settings: { 'extensions.confirmedUriHandlerExtensionIds': ['gordon-vidal.video-preview-enhanced'] } }),
  check('next-previous-file', null, async (_, vs, h) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-thin-navigation-'));
    try {
      const a = path.join(dir, 'a.mp4');
      const b = path.join(dir, 'b.mp4');
      fs.copyFileSync(file(), a);
      fs.copyFileSync(other(), b);
      const P = await lib.fixture(vs, h, { clip: a });
      P.key('N', { shift: true });
      await tabs(vs, (s) => s.tabs.some((t) => t.active && t.label === 'b.mp4'), 'next video');
      const next = await lib.waitOpen(new lib.Player(vs, h, b));
      next.key('P', { shift: true });
      await tabs(vs, (s) => s.tabs.some((t) => t.active && t.label === 'a.mp4'), 'previous video');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }),
  check('folder-rail-tab-swap', generated('neigh/n2.mp4'), async (P, vs) => {
    generated('neigh/n1.mp4')();
    generated('neigh/n3.mp4')();
    await P.waitState((s) => s.rail?.cap?.text === '2/3', { what: 'folder capsule' });
    P.act({ action: 'dom', ev: 'contextmenu', target: 'next', x: 10, y: 10 });
    await tabs(vs, (s) => s.tabs.some((t) => t.active && t.label === 'n3.mp4') &&
      !s.tabs.some((t) => t.label === 'n2.mp4'), 'folder rail swaps tabs');
  }),
  check('settings-prefs', file, async (P) => {
    const state = await P.state();
    assert.equal(state.prefs.onEnd, 'loop');
  }, { settings: { 'videoPreviewEnhanced.onEnd': 'loop' } }),
  check('subtitle-picker', file, async (P, vs) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-thin-sub-'));
    try {
      const srt = path.join(dir, 'test.srt');
      fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:02,000\nThin subtitle\n');
      vs.send({ name: P.name, pickSubtitles: [srt] });
      vs.send({ command: 'videoPreviewEnhanced.loadSubtitles' });
      await P.waitState((s) => !s.bar.ccHidden, { what: 'external subtitle track' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }),
  check('clipboard', file, async (P, vs) => {
    const clipboard = (action) => lib.probe(vs, { clipboard: action, expected: P.name }, 'debug clipboard');
    try {
      assert.equal((await clipboard('snapshot')).matched, true);
      assert.equal((await clipboard('verify')).matched, false);
      P.key('c', { shift: true });
      await lib.waitProbe(() => clipboard('verify'), (s) => s.matched, 'frame link copied', 10000);
    } finally {
      assert.equal((await clipboard('restore')).matched, true);
    }
  }),
  check('first-open-popup', file, async (_, vs, h) => {
    const shown = await tabs(vs, (s) => s.popupShown > 0, 'first-video popup');
    assert.equal(shown.popupShown, 1);
    vs.send({ command: 'notifications.clearAll' });
    const dismissed = await tabs(vs, (s) => !s.onboardingPending, 'first prompt dismissed');
    await h.openClip(vs, other());
    const again = await tabs(vs, (s) => s.onboardingDecisions > dismissed.onboardingDecisions &&
      s.tabs.some((t) => t.active && t.label === 'rotated.mp4'), 'second onboarding decision');
    assert.equal(again.popupShown, 2, 'closed with ×: the next video asks again');
  }),
  check('restore-tabs', file, async (P, vs, h) => {
    const second = await lib.fixture(vs, h, { clip: other() });
    const { hostPid } = await lib.hostState(vs);
    vs.send({ resetAndReload: true });
    await lib.waitProbe(async () => {
      try { return await lib.probe(vs, { hostState: true }, 'debug host', 2000); }
      catch (error) { if (!error.message.startsWith('TIMEOUT')) throw error; return null; }
    }, (s) => s && s.hostPid !== hostPid && s.restoredTabs.includes(P.name) && s.restoredTabs.includes(second.name),
    'both player tabs restored after window reload');
  }),
  check('mkv-resolver', generated('s_h264_opengop.mkv'), async (P, vs) => {
    const state = await tabs(vs, (s) => s.tabs.some((t) => t.label === P.name), 'MKV editor');
    assert.ok(state.tabs.find((t) => t.label === P.name).viewType.startsWith('videoPreviewEnhanced.'));
  }),
];
