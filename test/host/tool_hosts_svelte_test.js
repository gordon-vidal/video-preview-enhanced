'use strict';
// media/player-tool-hosts.js finds the picture the tools and the captions lay themselves over. Under the Svelte player the
// decoder canvases sit in #vpe-svelte's tiles, not in the hidden legacy #cells: the clock's tile is the picture (#subs).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createDom } = require('./fake-dom');
const ToolHosts = require('../../media/player-tool-hosts');

function hosts(html) {
  const dom = createDom(html);
  const state = { tab: { picMode: 'fit', zoom: 1, panX: 0, panY: 0, clockId: 'B', tiles: ['A', 'B'] } };
  const adapter = { pictureRect: (_id, w, h) => ({ x: 10, y: 5, w: w - 20, h: h - 10 }) };
  const api = ToolHosts.create({
    G: {}, S: { getTab: () => state.tab }, W: () => null, cfg: {}, doc: dom.doc, win: dom.win, players: new Map(),
    clockIdOf: (t) => t.clockId, toast: () => {}, log: () => {}, getUi: () => ({ getState: () => ({}) }), getAdapter: () => adapter,
    isDisposed: () => false, scheduleTick: () => {}, grabExact: () => null, exactKeyOf: () => '', exactUsable: () => false,
  });
  return { dom, api };
}

test('the picture is found in the Svelte clock tile once #cells has none, with the tile (not a zoomed canvas) as its box', () => {
  const { dom, api } = hosts('<div id="cells"></div><div id="vpe-svelte"><div data-tile="A"><canvas id="a"></canvas></div><div data-tile="B"><div data-canvas-slot><canvas id="b"></canvas></div></div></div>');
  const tile = dom.$('vpe-svelte').querySelector('[data-tile="B"]');
  dom.setRect(tile, { left: 100, top: 50, width: 400, height: 200 });
  dom.setRect(dom.$('b'), { left: 0, top: 0, width: 4000, height: 2000 });
  assert.equal(api.visibleCellCanvas(), dom.$('b'), 'the clock tile\'s canvas');
  assert.deepEqual(api.pictureClientRect(), { left: 110, top: 55, width: 380, height: 190 });
});

test('the legacy cell canvas still wins while #cells has one, and nothing is found with neither', () => {
  const legacy = hosts('<div id="cells"><div class="cell" data-tile="1"><canvas id="c"></canvas></div></div><div id="vpe-svelte"><div data-tile="B"><canvas id="b"></canvas></div></div>');
  assert.equal(legacy.api.visibleCellCanvas(), legacy.dom.$('c'));
  const none = hosts('<div id="cells"></div>');
  assert.equal(none.api.visibleCellCanvas(), null);
  assert.equal(none.api.pictureClientRect(), null);
});

finish('tool hosts under the Svelte player: all tests ran');
