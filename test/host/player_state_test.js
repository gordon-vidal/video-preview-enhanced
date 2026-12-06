'use strict';
// Millisecond unit tests for the remaining pure layout/workspace helpers in media/player-state.js
// (deriveUi geometry, formatOffset, syncClockMeta, multi-tab workspace) and the reusable mockup harness
// (tools/mockup/render.js + tools/mockup/fake-engine.js).
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const S = require('../../media/player-state');
const { SAMPLE_CLIPS, createFakeEngine } = require('../../tools/mockup/fake-engine');
const { SCENARIOS, buildMockupHtml } = require('../../tools/mockup/render');

// ---- 1. Single video + Capture ON stays full-width (no empty black half) ----
{
  let ws = S.createWorkspaceState({ tiles: ['clip-0'], capture: false });
  let ui = S.deriveUi(S.getTab(ws), { width: 800, height: 400 });
  assert.strictEqual(ui.n, 1);
  assert.strictEqual(ui.isMulti, false);
  assert.strictEqual(ui.showCC, true);
  assert.strictEqual(ui.showFolderCapsule, true);
  assert.strictEqual(ui.showSplitBtn, false);
  assert.strictEqual(ui.showSyncBtn, false);
  assert.strictEqual(ui.showCaptureBanner, false);
  assert.strictEqual(ui.addSlot, null);
  assert.deepStrictEqual(ui.cells, [{ clipId: 'clip-0', index: 0, letter: 'A', x: 0, y: 0, w: 800, h: 400, role: 'single' }]);

  const cap = S.toggleCapture(ws);
  ws = cap.state;
  assert.strictEqual(cap.toast, '', 'one video: the Add mode prompt says it, no toast on top of it');
  ui = S.deriveUi(S.getTab(ws), { width: 800, height: 400 });
  assert.strictEqual(ui.showCaptureBanner, true);
  assert.strictEqual(ui.cells.length, 1);
  assert.strictEqual(ui.cells[0].w, 800, 'N=1 capture stays full-width');
  assert.strictEqual(ui.addSlot, null, 'N=1 never adds an empty right half');
}

// ---- 2. Multi-video Grid & Split deriveUi layout geometry ----
{
  let ws = S.createWorkspaceState({ tiles: ['clip-0'], capture: true });
  const r1 = S.openVideo(ws, 'clip-1', { label: 'shot_01_raw.mov' });
  assert.strictEqual(r1.action, 'added');
  ws = r1.state;

  const tab = S.getTab(ws);
  assert.deepStrictEqual(tab.tiles, ['clip-0', 'clip-1']);
  let ui = S.deriveUi(tab, { width: 800, height: 400 });
  assert.strictEqual(ui.isMulti, true);
  assert.strictEqual(ui.showCC, false);
  assert.strictEqual(ui.showFolderCapsule, false);
  assert.strictEqual(ui.showSplitBtn, true, 'Split Wipe shows at N=2');
  assert.strictEqual(ui.showSyncBtn, true);
  assert.strictEqual(ui.showCaptureBanner, false, 'banner hides once N>=2');
  assert.strictEqual(ui.cells.length, 2);
  assert.deepStrictEqual(ui.cells.map((c) => [c.x, c.w]), [[0, 400], [400, 400]]);

  // 3rd video -> 2x2 grid with compact addSlot in quadrant 4, Split hides
  ws = S.openVideo(ws, 'clip-2', { label: 'shot_02_denoise.mkv' }).state;
  ui = S.deriveUi(S.getTab(ws), { width: 800, height: 400 });
  assert.strictEqual(ui.showSplitBtn, false);
  assert.strictEqual(ui.cells.length, 3);
  assert.deepStrictEqual(ui.addSlot, { x: 400, y: 200, w: 400, h: 200 });

  // Split Wipe (N=2 only)
  const splitUi = S.deriveUi(S.createTab({ id: 9, tiles: ['clip-0', 'clip-1'], layout: 'split' }), { width: 800, height: 400 });
  assert.strictEqual(splitUi.effectiveLayout, 'split');
  assert.strictEqual(splitUi.showDivider, true);
  assert.deepStrictEqual(splitUi.cells.map((c) => c.role), ['split-a', 'split-b']);
  assert.deepStrictEqual([S.normalizeLayout('wipe'), S.normalizeLayout('side'), S.normalizeLayout('x')], ['split', 'grid', null]);
}

// ---- 3. Multi-tab workspace (used by tools/mockup/render.js) & moveTile / replaceTile ----
{
  let ws = S.createWorkspaceState({ tiles: ['clip-0', 'clip-1'], capture: true });
  ws = S.toggleCapture(ws).state;
  const opened = S.openVideo(ws, 'clip-2', { label: 'shot_02_denoise.mkv' });
  assert.strictEqual(opened.action, 'opened');
  ws = opened.state;
  assert.strictEqual(ws.tabs.length, 2);
  assert.deepStrictEqual(S.getTab(ws).tiles, ['clip-2']);

  ws = S.toggleCapture(ws, 1).state;
  const whileAway = S.openVideo(ws, 'clip-3', { label: 'shot_03_grade_b.mp4' });
  assert.strictEqual(whileAway.action, 'replaced', 'inactive capturing tab does not hijack opens from another editor');
  ws = S.selectTab(whileAway.state, 1);
  const added = S.openVideo(ws, 'clip-3');
  assert.strictEqual(added.action, 'added');
  assert.deepStrictEqual(S.getTab(added.state, 1).tiles, ['clip-0', 'clip-1', 'clip-3']);

  const moved = S.moveTile(added.state, 2, 0);
  assert.deepStrictEqual(S.getTab(moved).tiles, ['clip-3', 'clip-0', 'clip-1']);
  const replaced = S.replaceTile(moved, 'clip-0', 'clip-4');
  assert.deepStrictEqual(S.getTab(replaced).tiles, ['clip-3', 'clip-4', 'clip-1']);
  assert.strictEqual(S.replaceTile(moved, 'clip-0', 'clip-1'), moved, 'duplicate replacement is a no-op');
}

// ---- 4. Spotlight geometry (2 px gap, matches media/compare-grid.js spotlightLayout) ----
{
  const Grid = require('../../media/compare-grid');
  assert.strictEqual(S.HERO_DEFAULT, Grid.SPOTLIGHT_DEFAULT);
  assert.strictEqual(S.GAP, Grid.GAP);

  const tabTop = S.createTab({ id: 1, tiles: ['a', 'b', 'c'], layout: 'spotlight', spotlightId: 'a', dock: 'top' });
  let ui = S.deriveUi(tabTop, { width: 800, height: 400 });
  assert.deepStrictEqual(ui.cells.map((c) => [c.clipId, c.role, c.x, c.y, c.w, c.h]), [
    ['a', 'hero', 0, 0, 800, 287], ['b', 'strip', 0, 289, 399, 111], ['c', 'strip', 401, 289, 399, 111],
  ]);
  assert.deepStrictEqual(ui.splitter, { orientation: 'horizontal', x: 0, y: 287, w: 800, h: 2, dock: 'top', ratio: 0.72 });

  const tabLeft = S.createTab({ id: 1, tiles: ['a', 'b', 'c'], layout: 'spotlight', spotlightId: 'a', dock: 'left' });
  ui = S.deriveUi(tabLeft, { width: 1000, height: 600 });
  assert.deepStrictEqual(ui.cells.map((c) => [c.role, c.x, c.y, c.w, c.h]), [
    ['hero', 0, 0, 719, 600], ['strip', 721, 0, 279, 299], ['strip', 721, 301, 279, 299],
  ]);
  assert.deepStrictEqual(ui.splitter, { orientation: 'vertical', x: 719, y: 0, w: 2, h: 600, dock: 'left', ratio: 0.72 });

  for (const dock of /** @type {const} */ (['top', 'bottom', 'left', 'right'])) {
    const t = S.createTab({ id: 1, tiles: ['a', 'b', 'c'], layout: 'spotlight', spotlightId: 'a', dock, heroRatio: 0.6 });
    const u = S.deriveUi(t, { width: 1000, height: 600 });
    const g = Grid.spotlightLayout({ order: [0, 1, 2], dock, heroRatio: 0.6, width: 1000, height: 600, gap: 2 });
    const hero = u.cells[0];
    assert.deepStrictEqual([hero.x, hero.y, hero.w, hero.h], [g.rects[0].x, g.rects[0].y, g.rects[0].w, g.rects[0].h], `${dock}: main rect`);
    const sp = /** @type {any} */ (u.splitter);
    if (g.splitter.dir === 'h') assert.strictEqual(sp.y, g.splitter.y + 4, `${dock}: splitter y`);
    else assert.strictEqual(sp.x, g.splitter.x + 4, `${dock}: splitter x`);
    assert.strictEqual(sp.orientation, g.splitter.dir === 'h' ? 'horizontal' : 'vertical');
    for (const c of u.cells.slice(1)) {
      assert.ok(c.x >= 0 && c.y >= 0 && c.x + c.w <= 1000 && c.y + c.h <= 600, `${dock}: strip inside the stage`);
      const overlap = c.x < hero.x + hero.w && hero.x < c.x + c.w && c.y < hero.y + hero.h && hero.y < c.y + c.h;
      assert.ok(!overlap, `${dock}: strip does not overlap the main tile`);
    }
  }
  assert.strictEqual(S.deriveUi(S.createTab({ id: 1, tiles: ['a', 'b'] }), { width: 800, height: 400 }).splitter, null);

  const noStage = S.deriveUi(tabLeft);
  assert.strictEqual(noStage.effectiveLayout, 'spotlight');
  assert.deepStrictEqual(noStage.cells.map((c) => [c.clipId, c.role, c.w, c.h]), [['a', 'hero', 0, 0], ['b', 'strip', 0, 0], ['c', 'strip', 0, 0]]);
}

// ---- 5. formatOffset parity with media/compare-grid.js offText ----
{
  const Grid = require('../../media/compare-grid');
  const cases = [
    [{ unit: 'frames', v: 0 }, '0', 'In step'],
    [{ unit: 'frames', v: 1 }, '+1 f', '+1 frame'],
    [{ unit: 'frames', v: 3 }, '+3 f', '+3 frames'],
    [{ unit: 'frames', v: -2 }, '−2 f', '−2 frames'],
    [{ unit: 'ms', v: -40 }, '−40 ms', '−40 ms'],
    [{ unit: 'ms', v: 33.333 }, '+33.3 ms', '+33.3 ms'],
    [{ unit: 'ms', v: 0 }, '0', 'In step'],
  ];
  for (const [o, short, long] of cases) {
    assert.deepStrictEqual(S.formatOffset(/** @type {any} */ (o)), { short, long }, JSON.stringify(o));
    assert.strictEqual(Grid.offText(o), short);
    assert.strictEqual(Grid.offText(o, true), long);
  }
  assert.deepStrictEqual(S.formatOffset(5), { short: '+5 f', long: '+5 frames' }, 'legacy number');
  assert.deepStrictEqual(S.formatOffset(undefined), { short: '0', long: 'In step' });
}

// ---- 6. syncClockMeta: mixed frame rates carry the moment across clock changes ----
{
  const meta = { a: { fps: 24, maxFrame: 47 }, b: { fps: 60, maxFrame: 599 } };
  let ws = S.createWorkspaceState({ tiles: ['a', 'b'], frame: 24 });
  ws = S.syncClockMeta(ws, meta.a);
  assert.deepStrictEqual([S.getTab(ws).fps, S.getTab(ws).maxFrame, S.getTab(ws).frame], [24, 47, 24]);
  assert.strictEqual(S.syncClockMeta(ws, meta.a), ws, 'nothing new: the same state');
  ws = S.syncClockMeta(ws, meta.b);
  assert.deepStrictEqual([S.getTab(ws).fps, S.getTab(ws).maxFrame, S.getTab(ws).frame], [60, 599, 60], '1 s is frame 60 at 60 fps');
  ws = S.syncClockMeta(S.seekFrame(ws, 300), meta.a);
  assert.strictEqual(S.getTab(ws).frame, 47, 'clamps past A end');
  ws = S.syncClockMeta(ws, { fps: 30, maxFrame: 99, frame: 7 });
  assert.strictEqual(S.getTab(ws).frame, 7, 'an explicit frame wins');
  ws = S.syncClockMeta(ws, { fps: -1, maxFrame: NaN });
  assert.deepStrictEqual([S.getTab(ws).fps, S.getTab(ws).maxFrame], [30, 99], 'invalid fields keep the tab own');
}

// ---- 7. FakeEngine & Mockup Harness smoke tests (all scenarios) ----
{
  const engine = createFakeEngine();
  assert.strictEqual(engine.clips.length, SAMPLE_CLIPS.length);
  assert.strictEqual(engine.getClip('clip-1').name, SAMPLE_CLIPS[1].name);

  const sessionBundle = fs.readFileSync(path.join(__dirname, '../../media/dist/session-core.js'), 'utf8');
  for (const key of Object.keys(SCENARIOS)) {
    const html = buildMockupHtml({ scenario: key });
    assert.ok(html.includes('<!DOCTYPE html>'), `${key}: valid HTML doctype`);
    const sessionAt = html.indexOf(sessionBundle);
    const bootstrapAt = html.indexOf('<script>');
    assert.ok(sessionAt >= 0 && sessionAt < bootstrapAt, `${key}: loads the session bundle before bootstrap`);
    assert.ok(html.includes('VpePlayerState'), `${key}: inlines real media/player-state.js`);
    assert.ok(html.includes('CompareGrid'), `${key}: inlines real media/compare-grid.js`);
    assert.ok(html.includes('VpeControls'), `${key}: inlines real media/controls.js`);
    assert.ok(html.includes('VpeFolderRail'), `${key}: inlines real media/folder-rail.js`);
    assert.ok(html.includes('VpeCtxMenu'), `${key}: inlines real media/ctxmenu.js`);
    assert.ok(html.includes('id="rail"'), `${key}: includes real Folder Rail markup`);
    assert.ok(html.includes('id="panel"'), `${key}: includes real Controls panel markup`);
    assert.ok(html.includes('id="ctxmenu"'), `${key}: includes real Context Menu markup`);
    assert.ok(html.includes('#bar'), `${key}: inlines real player.css + bar.js`);
    assert.ok(html.includes('#cells'), `${key}: inlines real compare.css`);
    assert.ok(html.includes('id="startCompareBtn"'), `${key}: uses real src/bar.js Compare button`);
    const markupOnly = html.slice(0, html.indexOf('<script'));
    assert.ok(!markupOnly.includes('undefined'), `${key}: no stray undefined in generated markup`);
    assert.ok(!/\b\d+(?:\.\d+)?vh\b/i.test(markupOnly), `${key}: no vh units (safe for inline html_render)`);
  }
}

finish('player_state_test: all assertions passed');
