'use strict';
// media/player-tool-hosts.js finds the picture the tools and the captions lay themselves over. Under the Svelte player the
// decoder canvases sit in #vpe-svelte's tiles: the clock's tile is the picture (#subs).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDom } = require('./fake-dom');
const ToolHosts = require('../../media/player-tool-hosts');
const { withPage } = require('./unified-page-fixture');

function hosts(html) {
  const dom = createDom(html);
  const state = { tab: { picMode: 'fit', zoom: 1, panX: 0, panY: 0, clockId: 'B', tiles: ['A', 'B'] } };
  const adapter = { pictureRect: (_id, w, h) => ({ x: 10, y: 5, w: w - 20, h: h - 10 }) };
  const api = ToolHosts.create({
    G: {}, S: { getTab: () => state.tab }, W: () => null, cfg: {}, doc: dom.doc, win: dom.win, players: new Map(),
    clockIdOf: (t) => t.clockId, toast: () => {}, log: () => {}, getUi: () => ({ getState: () => ({}) }), getAdapter: () => adapter,
    isDisposed: () => false, scheduleTick: () => {}, grabExact: () => null, pictureKeyOf: () => '', exactUsable: () => false,
    pictures: { stamp: () => null, sameSource: () => false },
  });
  return { dom, api };
}

test('the picture is found in the Svelte clock tile, with the tile (not a zoomed canvas) as its box', () => {
  const { dom, api } = hosts('<div id="vpe-svelte"><div data-tile="A"><canvas id="a"></canvas></div><div data-tile="B"><div data-canvas-slot><canvas id="b"></canvas></div></div></div>');
  const tile = dom.$('vpe-svelte').querySelector('[data-tile="B"]');
  dom.setRect(tile, { left: 100, top: 50, width: 400, height: 200 });
  dom.setRect(dom.$('b'), { left: 0, top: 0, width: 4000, height: 2000 });
  assert.equal(api.visibleCellCanvas(), dom.$('b'), 'the clock tile\'s canvas');
  assert.deepEqual(api.pictureClientRect(), { left: 110, top: 55, width: 380, height: 190 });
});

// The bar, stage and overlays as the Svelte player renders them (ui/src/features), reduced to what the selectors read.
const SVELTE_PAGE = `<div id="vpe-svelte">
  <main aria-label="Video"><div data-stage="single"><div data-tile="A"><canvas></canvas></div>
    <div role="menu" aria-label="Player context menu"><button role="menuitem"><span>Play</span><kbd>Space</kbd></button></div></div>
    <div data-vpe-panel role="dialog" aria-label="Player settings"></div></main>
  <div data-bar-host><div data-player-bar>
    <div role="slider" aria-label="Seek"><div data-seek-preview>#3</div><svg><rect data-seek-ab></rect></svg></div>
    <div data-bar-row>
      <button data-testid="prev" aria-label="Previous frame"></button><button data-testid="play" aria-label="Play"></button>
      <button data-testid="next" aria-label="Next frame"></button>
      <button data-testid="mute" aria-label="Mute"></button><span role="slider" aria-label="Volume level"></span>
      <button data-timecode aria-label="Time display (click to cycle format)"></button>
      <button data-active-tool="compare" aria-label="Compare options"></button><button data-picture-chip aria-label="Picture Fill (click to return to Fit)"></button>
      <button aria-label="Subtitles"></button>
      <span data-opt="speed"><button aria-label="Playback speed">1.5×</button><button aria-label="Reset speed to 1×"></button></span>
      <button aria-label="Settings"></button><span data-opt="full"><button aria-label="Fullscreen"></button></span>
    </div></div></div>
  <div role="status" aria-live="polite" data-testid="toast-live"><div data-toast><span>Fill</span></div></div>
</div>
<div data-popover-content aria-label="Playback speed"><span role="slider" aria-label="Playback speed slider"></span></div>
<div data-shortcuts role="dialog" aria-label="Keyboard shortcuts"></div>`;

test('every control id the probes read is a real element of the Svelte page, never a stand-in', () => {
  const { dom, api } = hosts(SVELTE_PAGE);
  for (const id of [...Object.keys(ToolHosts.SVELTE_CONTROLS), ...Object.keys(ToolHosts.SVELTE_PORTALED)]) {
    const el = api.elOf(id);
    assert.ok(el && !el.standIn && typeof el.getAttribute === 'function', `${id}: ${el && el.standIn ? 'a stand-in' : 'nothing'}`);
  }
  assert.equal(api.elOf('stage'), dom.$('vpe-svelte').querySelector('main[aria-label="Video"]'));
  assert.equal(api.elOf('panel').getAttribute('aria-label'), 'Player settings', 'the open panel before a popover');
  assert.equal(api.elOf('play').getAttribute('aria-label'), 'Play');
});

test('a control the page does not show comes back as a tagged stand-in', () => {
  const { api } = hosts('<div id="vpe-svelte"></div>');
  for (const id of ['play', 'cog', 'panel', 'toast', 'infoBtn', 'startCompareBtn']) {
    const el = api.elOf(id);
    assert.equal(el.standIn, true, `${id} is tagged`);
    assert.equal(el.hidden, true, `${id} is hidden`);
  }
});

test('the Svelte page view lends the probes its panel and context-menu adapters', async () => {
  await withPage(async ({ app }) => {
    const { probeControls: controls, probeMenu: ctxMenu } = app.ui;
    for (const k of ['view', 'show', 'closeAll', 'sheetOpen']) assert.equal(typeof controls[k], 'function', `controls.${k}`);
    for (const k of ['open', 'close', 'snapshot']) assert.equal(typeof ctxMenu[k], 'function', `ctxMenu.${k}`);
    assert.equal(controls.view(), null);
    controls.show('settings');
    assert.equal(controls.view(), 'settings', 'show opens the session panel');
    controls.closeAll();
    assert.equal(controls.view(), null, 'closeAll closes it');
    assert.throws(() => controls.show('main'), /no panel main/, 'a panel the page lacks fails loudly');
    assert.equal(controls.sheetOpen(), false);
    assert.equal(ctxMenu.snapshot(), null, 'no menu open');
  });
});

test('nothing is found without a Svelte tile', () => {
  const none = hosts('<div id="vpe-svelte"></div>');
  assert.equal(none.api.visibleCellCanvas(), null);
  assert.equal(none.api.pictureClientRect(), null);
});

finish('tool hosts under the Svelte player: all tests ran');
