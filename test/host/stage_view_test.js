'use strict';
// The stage (media/ui/Stage.tsx) from the built bundle on the strict fake DOM: one keyed tile per clip whose canvas is
// kept across reorders and layout changes, the frame readouts patched on each frame without a render, the layout glide
// (and none under reduced motion), the tiles' clicks, the ⓘ card, the move arrows, the handles, and a lifetime that ends
// everything it started. The page's wiring of it (media/player-ui.js) is the last block, over the mock-up fakes.
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test, after } = require('node:test');
after(() => finish('stage view: all tests ran'));
const { createDom, Element, Node } = require('./fake-dom');
const Grid = require('../../media/compare-grid');

const dom = createDom('');
dom.win.Event = dom.FakeEvent;
const context = vm.createContext({
  console, document: dom.doc, window: dom.win, Node, Element, HTMLElement: Element,
  setTimeout, clearTimeout, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, queueMicrotask,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dist', 'webview-ui.js'), 'utf8'), context);
const UI = context.VpeWebviewUi;
/** The bundle runs in its own realm: compare what it returns as plain data. */
const plain = (x) => JSON.parse(JSON.stringify(x));

// No layout in the fake DOM: a box is where its inline style and its translate put it, as a browser reports it.
// Every animation is recorded.
const px = (v) => parseFloat(v) || 0;
const saved = { rect: Element.prototype.getBoundingClientRect, animate: Element.prototype.animate };
let animations = [];
Element.prototype.getBoundingClientRect = function () {
  if (this._rect) return saved.rect.call(this);
  const s = this.style;
  const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(s.transform || '');
  const left = px(s.left) + (m ? +m[1] : 0), top = px(s.top) + (m ? +m[2] : 0);
  return { left, top, width: px(s.width), height: px(s.height), x: left, y: top };
};
Element.prototype.animate = function (keyframes, options) {
  const rec = { el: this, keyframes, options, cancelled: false };
  animations.push(rec);
  return { cancel() { rec.cancelled = true; }, onfinish: null };
};
after(() => Object.assign(Element.prototype, { getBoundingClientRect: saved.rect, animate: saved.animate }));

const ICONS = Object.fromEntries(['close', 'expand', 'collapse', 'info', 'sound', 'muted', 'noAudio', 'up', 'down']
  .map((n) => [n, `<i data-ico="${n}"></i>`]));
const VID = { A: 0, B: 1, C: 2 };
const GRID = { A: { x: 0, y: 0, w: 200, h: 300 }, B: { x: 200, y: 0, w: 200, h: 300 }, C: { x: 400, y: 0, w: 200, h: 300 } };
const SPOT = { A: { x: 0, y: 0, w: 600, h: 200 }, B: { x: 0, y: 202, w: 299, h: 98 }, C: { x: 301, y: 202, w: 299, h: 98 } };
const SPLIT = { A: { x: 0, y: 0, w: 600, h: 300 }, B: { x: 0, y: 0, w: 600, h: 300 } };

function facts(o = {}) {
  const order = o.order || ['A', 'B', 'C'];
  const layout = o.layout || 'grid';
  const rects = o.rects || (layout === 'spotlight' ? SPOT : layout === 'split' ? SPLIT : GRID);
  const multi = order.length > 1;
  const role = (clip, i) => (o.roles && o.roles[clip]) || (!multi ? 'single' : layout === 'spotlight' ? (i ? 'strip' : 'hero')
    : layout === 'split' ? (i ? 'split-b' : 'split-a') : 'grid');
  return {
    size: o.size || { w: 600, h: 300 }, multi, layout, dense: false, order,
    cells: order.map((clip, i) => ({ clip, role: role(clip, i), letter: 'ABC'[i], rect: rects[clip], picture: null, pan: { x: 0, y: 0 } })),
    clips: Object.fromEntries(order.map((clip, i) => [clip, {
      vid: VID[clip], name: o.names?.[clip] || `${clip.toLowerCase()}.mp4`, hasAudio: true, heard: i === 0, blocked: false,
      isClock: i === 0, offsetShort: '0', offsetLong: 'In step', frame: o.frame ?? 10, out: !!o.out?.[clip],
      stats: o.stats?.[clip] || null,
    }])),
    addSlot: o.addSlot || null, splitter: o.splitter || null, heroRatio: o.heroRatio ?? 0.72, split: o.split ?? 0.5,
    removeConfirm: null, picture: { mode: 'fit', zoom: 1 }, lifted: o.lifted || null, skeleton: o.skeleton || null, icons: ICONS,
  };
}

function mount(t, o = {}) {
  const root = dom.doc.createElement('div');
  root.setAttribute('id', 'cells');
  dom.doc.body.appendChild(root);
  const log = { attach: [], detach: [], draw: [], acts: [] };
  const motion = { reduced: !!o.reduced };
  const stage = UI.Stage.mount({
    root, win: dom.win, reducedMotion: () => motion.reduced,
    surfaces: {
      attach(clip, canvas) {
        log.attach.push([clip, canvas]);
        return { draw: (frame, picture) => log.draw.push([clip, frame, picture]), detach: () => log.detach.push(clip) };
      },
    },
    actions: {
      tile: (act, clip, step) => log.acts.push([act, clip, step]),
      dismiss: () => { log.acts.push(['dismiss']); return !!o.dismissed; },
      playPause: () => log.acts.push(['playPause']),
      enlarge: (clip) => log.acts.push(['enlarge', clip]),
      addVideo: () => log.acts.push(['addVideo']),
    },
  });
  animations = [];
  t.after(() => { stage.dispose(); root.remove(); dom.doc.activeElement = dom.doc.body; });
  const cell = (clip) => root.querySelector(`.cell[data-clip="${clip}"]`);
  const canvas = (clip) => cell(clip).querySelector('canvas');
  const order = () => root.querySelectorAll('.cell[data-clip]').map((c) => c.getAttribute('data-clip'));
  return { root, stage, log, motion, cell, canvas, order };
}

test('each clip keeps its canvas and its surface through reorders, layout changes and Split Wipe; a removed one detaches', (t) => {
  const s = mount(t, { reduced: true });
  s.stage.update(facts());
  const canvases = ['A', 'B', 'C'].map(s.canvas);
  assert.deepEqual(s.log.attach.map(([c, cv]) => [c, cv]), [['A', canvases[0]], ['B', canvases[1]], ['C', canvases[2]]]);
  const steps = [
    facts({ order: ['A', 'C', 'B'], rects: { A: GRID.A, C: GRID.B, B: GRID.C } }),
    facts({ layout: 'spotlight' }),
    facts({ layout: 'spotlight', order: ['B', 'A', 'C'], rects: { B: SPOT.A, A: SPOT.B, C: SPOT.C } }),
    facts(),
  ];
  for (const f of steps) {
    s.stage.update(f);
    assert.deepEqual(['A', 'B', 'C'].map(s.canvas), canvases, `${f.layout} ${f.order.join('')}: the same canvases`);
  }
  assert.equal(s.log.attach.length, 3, 'attached once per clip');
  assert.deepEqual(s.log.detach, []);
  s.stage.update(facts({ order: ['A', 'B'], rects: GRID }));
  assert.deepEqual(s.log.detach, ['C'], 'a removed clip lets go of its surface');
  const two = ['A', 'B'].map(s.canvas);
  s.stage.update(facts({ order: ['A', 'B'], layout: 'split' }));
  s.stage.update(facts({ order: ['B', 'A'], layout: 'split', rects: SPLIT }));
  s.stage.update(facts({ order: ['B', 'A'], rects: { B: GRID.A, A: GRID.B } }));
  assert.deepEqual(['A', 'B'].map(s.canvas), two, 'into Split Wipe, Swap and out: the same two canvases');
  assert.deepEqual([s.cell('A').getAttribute('data-role'), s.cell('B').getAttribute('data-role')], ['grid', 'grid']);
  s.stage.update(facts({ order: ['A'] }));
  assert.equal(s.cell('A').children.length, 1, 'one video: only the canvas');
  assert.equal(s.canvas('A'), two[0], 'and still the same one');
});

test('a steady frame patches the readouts and draws each tile once, without rendering the tiles again', (t) => {
  const s = mount(t, { reduced: true });
  s.stage.update(facts({ frame: 10 }));
  const pill = s.cell('B').querySelector('.pill-open');
  const ov = s.cell('B').querySelector('.ov');
  s.log.draw.length = 0;
  s.stage.update(facts({ frame: 11 }));
  assert.equal(s.cell('B').querySelector('.fr').textContent, '#11');
  assert.equal(s.cell('B').querySelector('.pill-open'), pill, 'the overlay is not built again');
  assert.equal(s.cell('B').querySelector('.ov'), ov);
  assert.deepEqual(s.log.draw.map(([c, f]) => [c, f]), [['A', 11], ['B', 11], ['C', 11]], 'one draw per tile, in layout order');
  s.stage.update(facts({ frame: 12, out: { C: true } }));
  assert.equal(s.cell('C').querySelector('.fr').textContent, '—', 'outside its clip: no frame number');
  assert.ok(s.cell('C').classList.contains('ended'), 'and the "clip ended" badge');
  s.stage.update(facts({ frame: 13, out: { C: true }, stats: { A: { title: 'a', sub: '', rows: [] } } }));
  assert.ok(s.cell('C').classList.contains('ended'), 'a render in between keeps the badge');
  s.stage.update(facts({ frame: 13 }));
  assert.ok(!s.cell('C').classList.contains('ended'));
  s.stage.update(facts({ order: ['A', 'B'], layout: 'split', out: { A: true } }));
  assert.equal(s.cell('B').querySelector('.oor').hidden, false, 'Split Wipe: one side has no picture');
  s.stage.update(facts({ order: ['A', 'B'], layout: 'split' }));
  assert.equal(s.cell('B').querySelector('.oor').hidden, true);
  const split = s.log.draw.filter(([c]) => c === 'B').pop()[2];
  assert.equal(split.splitClipRatio, 0.5);
  assert.equal(split.splitClipX, 300, 'B is clipped at the divider');
});

test('a layout change glides the tiles (200 ms, the standard ease); reduced motion, a resize or new clips jump', (t) => {
  const s = mount(t);
  s.stage.update(facts());
  s.stage.update(facts({ layout: 'spotlight' }));
  assert.deepEqual(animations.map((a) => a.el.getAttribute('data-clip')), ['A', 'B', 'C'], 'every tile that moved glides');
  const a = animations[0];
  assert.deepEqual(plain(a.options), { duration: UI.GLIDE_MS, easing: UI.GLIDE_EASE });
  assert.equal(UI.GLIDE_MS, 200);
  assert.equal(UI.GLIDE_EASE, 'cubic-bezier(0.2, 0, 0, 1)');
  assert.deepEqual(plain(a.keyframes), [
    { transform: 'translate(0px, 0px)', width: '200px', height: '300px' },
    { transform: 'translate(0px, 0px)', width: '600px', height: '200px' },
  ], 'by size, not scale: the overlay never stretches');
  assert.deepEqual(plain(animations[1].keyframes[0]), { transform: 'translate(200px, -202px)', width: '200px', height: '300px' });
  assert.ok(s.stage.gliding());
  const first = animations.slice();
  animations = [];
  s.stage.update(facts({ layout: 'spotlight', order: ['B', 'A', 'C'], rects: { B: SPOT.A, A: SPOT.B, C: SPOT.C } }));
  assert.ok(first.every((x) => x.cancelled), 'a new layout mid-glide starts from where the tiles are');
  assert.deepEqual(animations.map((x) => x.el.getAttribute('data-clip')).sort(), ['A', 'B']);
  animations = [];
  s.stage.update(facts({ layout: 'split', order: ['B', 'A'], rects: { B: SPLIT.A, A: SPLIT.B } }));
  assert.equal(animations.length, 0, 'other clips: no glide');
  s.stage.update(facts({ layout: 'grid', order: ['B', 'A'], rects: { B: GRID.A, A: GRID.B } }));
  assert.equal(animations.length, 0, 'out of Split Wipe: no glide either');
  animations = [];
  s.stage.update(facts({ order: ['B', 'A'], rects: { B: { ...GRID.A, w: 100 }, A: GRID.B }, size: { w: 500, h: 300 } }));
  assert.equal(animations.length, 0, 'a new stage size: no glide');
  s.motion.reduced = true;
  s.stage.update(facts({ order: ['A', 'B'], rects: { A: GRID.A, B: GRID.B }, size: { w: 500, h: 300 } }));
  assert.equal(animations.length, 0, 'prefers-reduced-motion: the tiles jump');
  s.motion.reduced = false;
  s.stage.update(facts({ order: ['A', 'B'], rects: { A: GRID.A, B: GRID.B }, size: { w: 500, h: 300 }, heroRatio: 0.5 }));
  assert.equal(animations.length, 0, 'the Spotlight size follows the splitter without a glide');
});

test('into and out of Split Wipe the tiles jump: the wipe clips B for the final layout, a glide would show a gap', (t) => {
  const s = mount(t);
  const side = { A: { x: 0, y: 0, w: 300, h: 300 }, B: { x: 300, y: 0, w: 300, h: 300 } };
  s.stage.update(facts({ order: ['A', 'B'], rects: side }));
  s.stage.update(facts({ order: ['A', 'B'], layout: 'split' }));
  assert.deepEqual(animations.map((x) => x.el.getAttribute('data-clip')), [], 'into Split Wipe: B is clipped at once, so it is where its clip is drawn');
  assert.equal(s.stage.gliding(), false);
  s.stage.update(facts({ order: ['A', 'B'], rects: side }));
  assert.deepEqual(animations.map((x) => x.el.getAttribute('data-clip')), [], 'out of it: no stretched picture over A');
  s.stage.update(facts({ order: ['A', 'B'], layout: 'spotlight', rects: { A: SPOT.A, B: SPOT.B } }));
  assert.deepEqual(animations.map((x) => x.el.getAttribute('data-clip')), ['A', 'B'], 'other layout changes still glide');
});

test('the Spotlight size changed mid-glide: the tiles follow the splitter at once, no glide toward the old size', (t) => {
  const s = mount(t);
  s.stage.update(facts());
  s.stage.update(facts({ layout: 'spotlight' }));
  const entry = animations.slice();
  assert.equal(entry.length, 3);
  animations = [];
  const smaller = { A: { x: 0, y: 0, w: 600, h: 150 }, B: { x: 0, y: 152, w: 299, h: 148 }, C: { x: 301, y: 152, w: 299, h: 148 } };
  s.stage.update(facts({ layout: 'spotlight', rects: smaller, heroRatio: 0.5 }));
  assert.ok(entry.every((x) => x.cancelled), 'the entry glides end');
  assert.equal(animations.length, 0, 'and the tiles stand where the splitter puts them');
  assert.equal(s.stage.gliding(), false);
});

test('a lifted tile let go over its own place glides home from where it was shown', (t) => {
  const s = mount(t);
  s.stage.update(facts());
  s.stage.update(facts({ lifted: { clip: 'A', dx: 150, dy: 4 } }));
  animations = [];
  s.stage.update(facts());
  assert.deepEqual(animations.map((x) => x.el.getAttribute('data-clip')), ['A'], 'only the tile that was lifted moves');
  assert.deepEqual(plain(animations[0].keyframes), [
    { transform: 'translate(150px, 4px)', width: '200px', height: '300px' },
    { transform: 'translate(0px, 0px)', width: '200px', height: '300px' },
  ]);
  assert.equal(s.cell('A').style.transform, '', 'the lift itself is cleared');
});

test('a drag: the lifted tile follows the pointer, the others glide around it, the outline shows and goes', (t) => {
  const s = mount(t);
  s.stage.update(facts());
  s.stage.update(facts({ layout: 'spotlight' }));
  const before = animations.slice();
  s.stage.update(facts({ layout: 'spotlight', lifted: { clip: 'B', dx: 10, dy: 0 } }));
  assert.ok(before[1].cancelled && !before[0].cancelled, 'a tile lifted mid-glide follows the pointer at once');
  s.stage.update(facts({ order: ['A', 'B'], layout: 'spotlight', rects: { A: SPOT.A, B: SPOT.B } }));
  assert.ok(before[2].cancelled && !before[0].cancelled, "a removed tile's glide ends with it");
  s.stage.update(facts({ layout: 'grid' }));
  animations = [];
  s.stage.update(facts());
  s.stage.update(facts({
    rects: { A: GRID.A, B: GRID.A, C: GRID.C }, lifted: { clip: 'A', dx: 150, dy: 4 },
    skeleton: { rect: GRID.B, label: 'Move here' },
  }));
  const a = s.cell('A');
  assert.ok(a.classList.contains('lifted'));
  assert.deepEqual([a.style.transform, a.style.zIndex], ['translate(150px, 4px)', '5']);
  assert.deepEqual(animations.map((x) => x.el.getAttribute('data-clip')), ['B'], 'the lifted tile does not glide');
  const sk = s.root.querySelector('.skeleton');
  assert.deepEqual([sk.textContent, sk.style.left, sk.style.width], ['Move here', '200px', '200px']);
  s.stage.dispose();
  assert.ok(animations.every((x) => x.cancelled), 'dispose mid-glide ends the glide');
  assert.equal(s.root.childNodes.length, 0, 'and empties the stage, outline and lifted tile included');
  assert.deepEqual(s.log.detach.sort(), ['A', 'B', 'C', 'C'], 'C when it left, then every tile');
  assert.equal(s.root.getAttribute('class') || '', '', 'and gives its classes back');
});

test('clicks: a tile button runs its act and stops there; a click plays after the double-click window; a double click enlarges', (t) => {
  const s = mount(t, { reduced: true });
  s.stage.update(facts());
  let reached = 0;
  s.root.addEventListener('click', () => reached++);
  s.cell('B').querySelector('[data-act="remove"]').click();
  s.cell('B').querySelector('[data-act="nudge"][data-d="-1"]').click();
  s.cell('B').querySelector('[data-act="move"][data-d="1"]').click();
  assert.equal(reached, 0, 'a tile button never also plays / pauses');
  s.cell('A').querySelector('[data-act="move"][data-d="-1"]').click();
  assert.deepEqual(s.log.acts, [['remove', 'B', 0], ['nudge', 'B', -1], ['move', 'B', 1]], 'a disabled arrow does nothing');
  s.log.acts.length = 0;
  s.canvas('A').click();
  const timer = dom.timers[dom.timers.length - 1];
  assert.equal(timer.ms, 250);
  assert.deepEqual(s.log.acts, [['dismiss']], 'waits out the double-click window');
  timer.fn();
  assert.deepEqual(s.log.acts, [['dismiss'], ['playPause']]);
  s.log.acts.length = 0;
  s.canvas('C').click();
  s.canvas('C').fire('dblclick');
  assert.equal(dom.timers[dom.timers.length - 1], null, 'the double click cancels the pending play');
  assert.deepEqual(s.log.acts, [['dismiss'], ['enlarge', 'C']]);
  s.log.acts.length = 0;
  s.cell('A').querySelector('.tile-stats').click();
  assert.deepEqual(s.log.acts, [], 'a click on the card is not a click on the picture');
  s.stage.update(facts({ order: ['A', 'B'], layout: 'split' }));
  s.canvas('A').click();
  assert.deepEqual(s.log.acts, [['dismiss'], ['playPause']], 'Split Wipe has no enlarge: it plays at once');
  s.stage.update(facts());
  s.canvas('A').click();
  const pending = dom.timers.length - 1;
  assert.equal(dom.timers[pending].ms, 250);
  s.stage.dispose();
  assert.equal(dom.timers[pending], null, 'dispose drops a pending click');
});

test('a click that only closes a menu or ends a drag does not play; the add slot opens the picker', (t) => {
  const s = mount(t, { reduced: true, dismissed: true });
  s.stage.update(facts({ order: ['A', 'B'], addSlot: { x: 400, y: 0, w: 200, h: 300 } }));
  const timers = dom.timers.length;
  s.canvas('A').click();
  assert.deepEqual(s.log.acts, [['dismiss']]);
  assert.equal(dom.timers.length, timers, 'no play / pause pending');
  s.log.acts.length = 0;
  const add = s.root.querySelector('.cell.add');
  assert.equal(add.style.left, '400px');
  add.querySelector('.addcell').click();
  assert.deepEqual(s.log.acts, [['addVideo']]);
});

test('the ⓘ card cache: one card per open tile, built again when its facts change, and let go when the tile is gone', () => {
  const cache = new UI.KeyedCache();
  let built = 0;
  const make = (v) => () => { built++; return v; };
  assert.equal(cache.get('A', 'a|x', make('cardA')), 'cardA');
  assert.equal(cache.get('A', 'a|x', make('other')), 'cardA', 'the same facts: the same card');
  assert.equal(cache.get('A', 'a|y', make('cardA2')), 'cardA2', 'new facts: a new card');
  cache.get('B', 'a|b', make('cardB'));
  cache.get('C', 'a|c', make('cardC'));
  assert.equal(built, 4);
  cache.keepOnly(['A']);
  assert.equal(cache.size, 1, 'B closed and C removed: both let go');
  assert.equal(cache.get('C', 'a|c', make('cardC2')), 'cardC2', 'a tile that comes back gets a fresh card');
});

test('the ⓘ card: rows from the clip facts, its × closes it and gives the focus back to the pill\'s ⓘ', (t) => {
  const factsA = { title: 'a.mp4', sub: '12 MB', rows: [['Picture', '1920×1080 · 25 fps'], ['Video', 'H.264'], ['Quality', '8-bit 4:2:0'], ['Length', '0:10']] };
  const clipA = { w: 1920, h: 1080, fps: 25, frames: 250, codec: 'h264' };
  const factsB = { title: '<b>&.mkv', rows: [['Picture', '1280×720 · 25 fps'], ['Video', 'H.264'], ['Quality', '10-bit 4:2:0'], ['Length', '0:10']] };
  const clipB = { w: 1280, h: 720, fps: 25, frames: 251, codec: 'h264' };
  const card = UI.tileStatsCard({ clip: clipB, facts: factsB, baseClip: clipA, baseFacts: factsA, gridRows: Grid.tileStatsRows });
  assert.deepEqual(plain(card.rows.map((r) => r.label)), ['Picture', 'Frames', 'Video', 'Quality', 'Length'], 'Frames second');
  assert.deepEqual(plain(card.rows.map((r) => r.diff)), [true, true, false, true, false], 'differences from tile A');
  const self = UI.tileStatsCard({ clip: clipA, facts: factsA, gridRows: Grid.tileStatsRows });
  assert.ok(self.rows.every((r) => !r.diff), 'tile A never differs from itself');
  assert.equal(self.rows[1].value, '250 f');
  assert.ok(!UI.tileStatsCard({ clip: { ...clipA, frames: 0 }, facts: factsA, gridRows: Grid.tileStatsRows }).rows.some((r) => r.label === 'Frames'));
  const hevc = UI.tileStatsCard({ clip: { ...clipA, codec: 'hevc' }, facts: factsA, baseClip: clipA, baseFacts: factsA, gridRows: Grid.tileStatsRows });
  assert.deepEqual(plain(hevc.rows.filter((r) => r.diff).map((r) => r.label)), ['Video']);

  const s = mount(t, { reduced: true });
  s.stage.update(facts({ stats: { B: card } }));
  const el = s.cell('B').querySelector('.tile-stats');
  assert.ok(s.cell('B').classList.contains('show-stats'));
  assert.equal(el.querySelector('.iname').textContent, '<b>&.mkv', 'the name is text, not markup');
  assert.equal(el.querySelector('.isub'), null, 'no sub line without one');
  assert.deepEqual(el.querySelectorAll('dd.diff').map((d) => d.textContent), ['1280×720 · 25 fps', '251 f', '10-bit 4:2:0']);
  const close = el.querySelector('.tile-stats-close');
  assert.deepEqual([close.getAttribute('aria-label'), close.getAttribute('title'), close.getAttribute('data-act')],
    ['Close details for B', 'Close details', 'info']);
  assert.ok(close.querySelector('[data-ico="close"]'));
  let reached = 0;
  s.root.addEventListener('click', () => reached++);
  close.click();
  assert.deepEqual(s.log.acts, [['info', 'B', 0]]);
  assert.equal(reached, 0, 'the × is not also a click on the tile');
  assert.equal(dom.doc.activeElement, s.cell('B').querySelector('.tile-bottom-pill [data-act="info"]'), 'focus goes back to the pill\'s ⓘ');
  assert.equal(s.cell('A').querySelector('.tile-stats').childNodes.length, 0, 'a closed card is empty');
});

test('the focus stays on its tile through a reorder: the page order holds while a tile has it, and follows the layout after', (t) => {
  const s = mount(t, { reduced: true });
  s.stage.update(facts());
  const later = s.cell('B').querySelector('[data-act="move"][data-d="1"]');
  later.focus();
  later.click();
  s.stage.update(facts({ order: ['A', 'C', 'B'], rects: { A: GRID.A, C: GRID.B, B: GRID.C } }));
  assert.deepEqual(s.order(), ['A', 'B', 'C'], 'B is not moved in the page while it has the focus');
  assert.equal(s.cell('B').style.left, '400px', 'but it is drawn in its new place');
  assert.ok(later.disabled && later.isConnected);
  assert.equal(dom.doc.activeElement, later, 'the arrow keeps the focus');
  s.cell('B').querySelector('[data-act="move"][data-d="-1"]').focus();
  later.blur();
  dom.doc.activeElement = dom.doc.body;
  s.stage.update(facts({ order: ['A', 'C', 'B'], rects: { A: GRID.A, C: GRID.B, B: GRID.C }, frame: 3, names: { A: 'x.mp4' } }));
  assert.deepEqual(s.order(), ['A', 'C', 'B'], 'without the focus the page follows the layout (tab order)');
});

test('a move arrow that ends disabled hands the focus to the other one', (t) => {
  const s = mount(t, { reduced: true });
  const stage = s.stage;
  s.log.acts = { push: ([act, clip, step]) => { if (act === 'move') stage.update(facts({ order: ['A', 'C', 'B'], rects: { A: GRID.A, C: GRID.B, B: GRID.C } })); void clip; void step; } };
  stage.update(facts());
  const later = s.cell('B').querySelector('[data-act="move"][data-d="1"]');
  later.focus();
  later.click();
  assert.equal(dom.doc.activeElement, s.cell('B').querySelector('[data-act="move"][data-d="-1"]'), 'at the end: the earlier arrow');
});

test('the handles: the Spotlight splitter and the Split Wipe divider are there only in their layout, with their values', (t) => {
  const s = mount(t, { reduced: true });
  s.stage.update(facts());
  assert.ok(s.stage.el.splitter.hidden && s.stage.el.divider.hidden, 'grid: no handles');
  assert.equal(s.root.querySelector('#splitter'), s.stage.el.splitter);
  s.stage.update(facts({ layout: 'spotlight', splitter: { x: 0, y: 200, w: 600, h: 2, orientation: 'horizontal' } }));
  const sp = s.stage.el.splitter;
  assert.ok(!sp.hidden && sp.classList.contains('h'));
  assert.deepEqual([sp.style.top, sp.style.height], ['196px', '10px'], '8 px wider than the gap');
  assert.deepEqual([sp.getAttribute('role'), sp.getAttribute('tabindex'), sp.getAttribute('aria-label'), sp.getAttribute('aria-valuenow'),
    sp.getAttribute('aria-valuetext')], ['separator', '0', 'Spotlight size', '72', 'Spotlight 72%']);
  s.stage.update(facts({ order: ['A', 'B'], layout: 'split', split: 0.25 }));
  const dv = s.stage.el.divider;
  assert.ok(sp.hidden && !dv.hidden);
  assert.deepEqual([dv.getAttribute('role'), dv.getAttribute('tabindex'), dv.getAttribute('aria-valuenow'), dv.getAttribute('aria-valuetext')],
    ['slider', '0', '25', 'A 25%, B 75%']);
  assert.deepEqual([dv.style.left, dv.style.top, dv.style.height], ['150px', '0px', '300px']);
  assert.deepEqual(plain(s.stage.splitPicture()), { x: 0, y: 0, w: 600, h: 300 });
  assert.equal(s.cell('B').style.zIndex, '1', 'B is drawn above A whatever the page order');
});

test('loading: the tiles a decoder owes a frame show the spinner, kept through a layout change', (t) => {
  const s = mount(t, { reduced: true });
  s.stage.update(facts());
  s.stage.setLoading(['B']);
  assert.deepEqual([s.cell('B').classList.contains('loading'), s.cell('B').getAttribute('aria-busy')], [true, 'true']);
  s.stage.update(facts({ layout: 'spotlight' }));
  assert.ok(s.cell('B').classList.contains('loading'));
  s.stage.setLoading([]);
  assert.deepEqual([s.cell('B').classList.contains('loading'), s.cell('B').getAttribute('aria-busy')], [false, null]);
});

test('a remount on the same element after dispose draws the stage again and binds once', (t) => {
  const s = mount(t, { reduced: true });
  s.stage.update(facts());
  s.stage.dispose();
  s.stage.update(facts());
  assert.equal(s.root.childNodes.length, 0, 'a disposed stage draws nothing');
  const again = UI.Stage.mount({
    root: s.root, win: dom.win, reducedMotion: () => true,
    surfaces: { attach: () => ({ draw() {}, detach() {} }) },
    actions: { tile() {}, dismiss: () => false, playPause() {}, enlarge() {}, addVideo() {} },
  });
  t.after(() => again.dispose());
  again.update(facts());
  assert.equal(s.root.querySelectorAll('.cell').length, 3);
  assert.equal(s.root.querySelectorAll('#divider').length, 1, 'one divider');
});

// ---- the page's wiring (media/player-ui.js) over the mock-up fakes ----

const { transport } = require('../../media/dist/playback-core');
const { unifiedHtml } = require('../../src/unified-html');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { widgets } = require('./unified-page-fixture');
const { listenerCensus } = require('./fake-dom');

function viewer(t, tiles) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
  const page = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = page;
  win.Event = page.FakeEvent;
  setRect($('stage'), { left: 0, top: 0, width: 680, height: 370 });
  setRect($('seek'), { left: 8, top: 640, width: 1000, height: 18 });
  const globals = {
    document: doc, window: win, Element, HTMLElement: Element, Node, innerWidth: win.innerWidth, innerHeight: win.innerHeight,
    matchMedia: win.matchMedia.bind(win), requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  };
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const name of Object.keys(globals)) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  });
  const before = listenerCensus(page);
  const draws = [];
  const engine = { ...createFakeEngine(), draw: (canvas, clip, frame) => draws.push([canvas, clip, frame]), thumbnail() {} };
  const host = createFakeHost({ clips: engine.clips });
  const session = createPageSession({ host, engine, win });
  const ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets: widgets(), stateApi: require('../../media/player-state'), session, plan: session,
    platform: createFakePlatform(), initial: { tiles, layout: 'grid' }, prefs: { muted: false }, tickMs: 0, reducedMotion: () => false,
  });
  host.connect((m) => routeHostMessage(m, { platform: ui.parts.platform, session, view: ui }));
  ui.render();
  return { ...page, ui, draws, before, session };
}

test('the page: a layout button glides the tiles over their kept canvases; dispose mid-drag, mid-glide and with the tile menu open leaves nothing', (t) => {
  const v = viewer(t, ['clip-0', 'clip-1', 'clip-2']);
  const { $, ui } = v;
  const cv = () => $('cells').querySelectorAll('.cell canvas');
  const canvases = cv();
  animations = [];
  $('spotlightBtn').click();
  assert.equal(animations.length, 3, 'Spotlight: the tiles glide');
  assert.deepEqual(cv().sort((a, b) => canvases.indexOf(a) - canvases.indexOf(b)), canvases, 'over the same canvases');
  assert.ok(ui.parts.stage.gliding());
  v.draws.length = 0;
  ui.onDecoderFrame(20);
  assert.deepEqual(new Set(v.draws.map(([c]) => c)), new Set(canvases), 'each kept canvas is drawn');
  const canvas = $('cells').querySelector('.cell[data-clip="clip-1"] canvas');
  canvas.fire('pointerdown', { button: 0, pointerId: 4, clientX: 100, clientY: 300 });
  $('stage').fire('pointermove', { pointerId: 4, clientX: 500, clientY: 300 });
  assert.ok($('stage').classList.contains('tile-dragging'), 'mid drag');
  canvas.fire('contextmenu', { clientX: 10, clientY: 10, button: 2 });
  const glides = animations.slice();
  ui.dispose();
  v.session.dispose();
  assert.ok(glides.every((a) => a.cancelled), 'the glide ends with the page');
  assert.equal($('cells').childNodes.length, 0, 'the stage is gone');
  assert.ok(!$('stage').classList.contains('tile-dragging'), 'the drag is let go');
  assert.equal($('menu').hidden, true, 'the tile menu is closed');
  assert.deepEqual(listenerCensus(v), v.before, 'every listener given back');
  assert.equal(v.timers.filter(Boolean).length, 0, 'no timer left');
});
