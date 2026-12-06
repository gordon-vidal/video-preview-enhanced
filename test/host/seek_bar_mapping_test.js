'use strict';
// Behavioral tests for seek bar pointer <-> frame mapping: the hover tip, thumbnail request, click,
// drag/release, keyboard value, and A-B pins must all agree on the exact same frame and time.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { transport } = require('../../media/dist/playback-core');
const S = require('../../media/player-state');
const PUI = require('../../media/player-ui');
const { createDom } = require('./fake-dom');
const { barHtml } = require('../../src/bar');
const { folderRailHtml } = require('../../src/folder-rail-html');

const ROOT = path.join(__dirname, '..', '..');
const { SeekBarMapper } = require('../../media/dist/webview-ui');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');

function withDomGlobals(dom, fn) {
  const prev = {
    document: global.document,
    window: global.window,
    matchMedia: global.matchMedia,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame,
  };
  global.document = dom.doc;
  global.window = dom.win;
  global.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  global.requestAnimationFrame = () => 1;
  global.cancelAnimationFrame = () => {};
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete global[k]; else global[k] = v;
    }
  }
}

// 0. Pure SeekBarMapper contract: ends, middle, clamping, unknown frames, value mapping, tip edge clamp.
{
  const mapper = new SeekBarMapper();
  const fps = 24000 / 1001;
  const tl = { frames: 30210, fps, duration: 30210 / fps };
  const rect = { left: 100, width: 1000 };
  assert.strictEqual(mapper.fromClientX(100, rect, tl).frame, 0);
  assert.strictEqual(mapper.fromClientX(50, rect, tl).frame, 0, 'clamps left of bar');
  assert.strictEqual(mapper.fromClientX(1100, rect, tl).frame, 30209);
  assert.strictEqual(mapper.fromClientX(1500, rect, tl).frame, 30209, 'clamps right of bar');
  const mid = mapper.fromClientX(600, rect, tl);
  assert.strictEqual(mid.frame, Math.round(0.5 * 30209));
  assert.strictEqual(mapper.fromValue('8903', tl, 1000).frame, 8903);
  assert.strictEqual(mapper.fromValue('999999', tl, 1000).frame, 30209, 'clamps out-of-range keyboard value');
  assert.strictEqual(mapper.fromClientX(350, rect, { frames: 0, duration: 10 }).frame, undefined);
  assert.strictEqual(mapper.fromClientX(350, rect, { frames: 0, duration: 10 }).time, 2.5);
  assert.strictEqual(mapper.fromClientX(350, rect, { frames: 0, duration: 0 }), null);
  assert.strictEqual(mapper.clampTipX(5, 1000), 30);
  assert.strictEqual(mapper.clampTipX(995, 1000), 970);
}

// 1. Browser script global: range-drag.js must expose VpeRangeDrag on window (not only lexical const).
{
  const src = fs.readFileSync(path.join(ROOT, 'media', 'range-drag.js'), 'utf8');
  const win = {};
  const ctx = vm.createContext({ window: win, self: win });
  vm.runInContext(src, ctx);
  assert.strictEqual(typeof win.VpeRangeDrag?.bindSeek, 'function', 'range-drag.js exposes VpeRangeDrag on window');
}

function realWidgets(extra = {}) {
  return {
    VpeUi: require('../../media/ui-primitives'),
    VpeControls: require('../../media/controls'),
    VpeFolderRail: require('../../media/folder-rail'),
    VpeCtxMenu: require('../../media/ctxmenu'),
    VpeAbLoop: require('../../media/abloop'),
    VpeAutoplay: require('../../media/autoplay'),
    VpeTime: require('../../media/timefmt'),
    VpePicture: require('../../media/picture'),
    VpeModes: require('../../media/modes'),
    VpePlayerUiInput: require('../../media/player-ui-input'),
    VpeSession: require('../../media/dist/session-core'),
    VpeWebviewUi: require('../../media/dist/webview-ui'),
    ...extra,
  };
}

function makeEngine(clips) {
  const byId = new Map(clips.map((c) => [c.id, c]));
  const thumbs = [];
  return {
    clips: () => clips.slice(),
    getClip: (id) => byId.get(id) || null,
    draw() {},
    thumbnail(id, sec, cv, scrubbing) { thumbs.push({ id, sec, scrubbing }); },
    thumbnailLeave() {},
    thumbs,
  };
}

function makeDom() {
  const html = `<div id="main"><div id="stage"><div id="cells"></div><div id="splitter" hidden></div>
    <div id="divider" hidden></div><div id="overlay" hidden><div id="message"></div><div id="hint"></div>
    <button id="action" hidden></button></div><div id="toast" hidden></div><div id="notice" hidden>
    <span id="noticeText"></span><button id="noticeAction"></button><button id="noticeClose"></button></div>
    <div id="capCallout" hidden></div></div>${folderRailHtml()}</div>${barHtml({ canCompare: true, folder: true })}
    <div id="panel" hidden></div><div id="sheet" hidden></div><div id="ctxmenu" hidden></div>
    <div id="menu" hidden></div><div id="live"></div>`;
  const dom = createDom(html);
  dom.win.Event = dom.FakeEvent;
  return dom;
}

/** Parse `[letter ]time · #frame` from #tip textContent. */
function parseTip(text) {
  const m = /^(?:([A-Z]) )?(\d+:\d{2}\.\d{3}) · #(\d+)$/.exec(String(text || '').trim());
  assert.ok(m, `unexpected tip format: "${text}"`);
  return { letter: m[1] || undefined, timeText: m[2], frame: Number(m[3]) - 1 };
}

/**
 * Simulate a real browser click on <input type="range">: if pointerdown is NOT defaultPrevented,
 * Chromium's native range input computes its value from thumb-center geometry
 * (usable track = width - thumbW, offset by thumbW / 2) and fires input + change.
 */
function clickSeekBar(dom, seek, clientX, { thumbW = 16, pointerId = 1 } = {}) {
  const down = new dom.FakeEvent('pointerdown', { button: 0, pointerId, clientX, clientY: 9, cancelable: true });
  seek.dispatchEvent(down);
  if (!down.defaultPrevented) {
    const r = seek.getBoundingClientRect();
    const usable = Math.max(1, r.width - thumbW);
    const xNative = Math.max(0, Math.min(1, (clientX - r.left - thumbW / 2) / usable));
    const max = Number(seek.max) || 0;
    seek.value = String(Math.round(xNative * max));
    seek.dispatchEvent(new dom.FakeEvent('input', { bubbles: true }));
    seek.dispatchEvent(new dom.FakeEvent('change', { bubbles: true }));
  }
  const up = new dom.FakeEvent('pointerup', { button: 0, pointerId, clientX, clientY: 9, cancelable: true });
  dom.win.dispatchEvent(up);
}

function runMounted({ clips, tiles, clockId, offsets, withRangeDrag }, fn) {
  const dom = makeDom();
  return withDomGlobals(dom, () => {
    const engine = makeEngine(clips);
    const host = { post() {}, storage: { get: () => null, set() {} } };
    const extra = withRangeDrag ? { VpeRangeDrag: require('../../media/range-drag') } : {};
    const ui = PUI.create({
      transport,
      doc: dom.doc,
      win: dom.win,
      stateApi: S,
      engine,
      host,
      widgets: realWidgets(extra),
      session: createPageSession({ host, engine, win: dom.win }),
      platform: createFakePlatform(),
      initial: { tiles, ...(clockId ? { clockId } : {}), ...(offsets ? { offsets } : {}) },
      tickMs: 0,
    });
    ui.syncClockMeta();
    ui.render();
    const seek = dom.$('seek');
    Object.assign(seek, { min: '0', step: '1' });
    dom.setRect(seek, { left: 100, top: 600, width: 1000, height: 18 });
    try {
      return fn({ dom, ui, engine, seek, tip: dom.$('tip'), now: dom.$('now'), abA: dom.$('abA') });
    } finally {
      ui.dispose();
    }
  });
}

// 2. Single 21:00 clip (23.976 fps, 30210 frames): hover tip, thumbnail, click, drag, keyboard, A-B pin.
for (const withRangeDrag of [false, true]) {
  const fps23976 = 24000 / 1001;
  const clipA = { id: 'A', name: 'long.mp4', fps: fps23976, frames: 30210, duration: 30210 / fps23976, width: 1920, height: 1080, hasAudio: true };
  runMounted({ clips: [clipA], tiles: ['A'], withRangeDrag }, ({ dom, ui, engine, seek, tip, now, abA }) => {
    const tab = () => S.getTab(ui.getState());
    // Left end, reported ~6:11.329 (#8904) spot, middle, right end.
    const spots = [
      { label: 'near left end', x: 0.05 },
      { label: 'reported 6:11.329 spot', x: 8903 / 30209 },
      { label: 'middle', x: 0.5 },
      { label: 'near right end', x: 0.95 },
    ];
    for (const spot of spots) {
      const clientX = 100 + spot.x * 1000;
      seek.fire('mousemove', { clientX, clientY: 9 });
      assert.strictEqual(tip.hidden, false, `${spot.label}: tip visible`);
      const shown = parseTip(tip.textContent);
      const lastThumb = engine.thumbs.at(-1);
      assert.ok(Math.abs(lastThumb.sec - shown.frame / fps23976) < 1e-6, `${spot.label}: thumbnail time matches tip`);

      clickSeekBar(dom, seek, clientX);
      assert.strictEqual(tab().frame, shown.frame, `withRangeDrag=${withRangeDrag} ${spot.label}: click commits tip frame (${shown.frame}), got ${tab().frame}`);
      assert.strictEqual(now.textContent, shown.timeText, `withRangeDrag=${withRangeDrag} ${spot.label}: readout matches tip time`);
      assert.strictEqual(Number(seek.value), shown.frame, `withRangeDrag=${withRangeDrag} ${spot.label}: slider value matches tip frame`);
    }

    // Drag and release (withRangeDrag): release commits the exact frame shown in the tip at release.
    if (withRangeDrag) {
      const startX = 100 + 0.1 * 1000;
      const endX = 100 + 0.87 * 1000;
      seek.dispatchEvent(new dom.FakeEvent('pointerdown', { button: 0, pointerId: 4, clientX: startX, clientY: 9, cancelable: true }));
      dom.win.dispatchEvent(new dom.FakeEvent('pointermove', { pointerId: 4, clientX: endX, clientY: 9 }));
      const draggedTip = parseTip(tip.textContent);
      dom.win.dispatchEvent(new dom.FakeEvent('pointerup', { button: 0, pointerId: 4, clientX: endX, clientY: 9 }));
      assert.strictEqual(tab().frame, draggedTip.frame, 'drag release commits exact tip frame');
      assert.strictEqual(now.textContent, draggedTip.timeText, 'drag release readout matches tip time');
    }

    // Keyboard input on #seek stays intact and updates aria-valuetext.
    seek.value = '1234';
    seek.dispatchEvent(new dom.FakeEvent('input', { bubbles: true }));
    assert.strictEqual(tab().frame, 1234, `withRangeDrag=${withRangeDrag}: keyboard input commits exact frame`);
    assert.ok(seek.getAttribute('aria-valuetext').includes('frame 1235'), `withRangeDrag=${withRangeDrag}: aria-valuetext updated`);

    // A-B pin drag at the same clientX snaps to the exact same frame as the hover tip.
    const pinX = 100 + (8903 / 30209) * 1000;
    seek.fire('mousemove', { clientX: pinX, clientY: 9 });
    const tipAtPin = parseTip(tip.textContent);
    abA.dispatchEvent(new dom.FakeEvent('pointerdown', { button: 0, pointerId: 9, clientX: pinX, cancelable: true }));
    abA.dispatchEvent(new dom.FakeEvent('pointerup', { button: 0, pointerId: 9, clientX: pinX, cancelable: true }));
    assert.strictEqual(ui.ab.af, tipAtPin.frame, `withRangeDrag=${withRangeDrag}: A-B pin matches tip frame`);
  });
}

// 3. Compare mode: clock tile A (23.976 fps, 21:00) vs tile B (60 fps, offset +15 frames).
for (const withRangeDrag of [false, true]) {
  const fpsA = 24000 / 1001;
  const clipA = { id: 'A', name: 'a.mp4', fps: fpsA, frames: 30210, duration: 30210 / fpsA, width: 1920, height: 1080, hasAudio: true };
  const clipB = { id: 'B', name: 'b.mp4', fps: 60, frames: 75600, duration: 1260, width: 1920, height: 1080, hasAudio: false };
  runMounted({
    clips: [clipA, clipB],
    tiles: ['A', 'B'],
    clockId: 'A',
    offsets: { B: { unit: 'frames', v: 15 } },
    withRangeDrag,
  }, ({ dom, ui, seek, tip, now }) => {
    const tab = () => S.getTab(ui.getState());
    const clientX = 100 + (8903 / 30209) * 1000;
    seek.fire('mousemove', { clientX, clientY: 9 });
    assert.strictEqual(tip.textContent, 'A 6:11.329 · #8904', 'Compare tip shows exact reported text');
    clickSeekBar(dom, seek, clientX);
    assert.strictEqual(tab().frame, 8903, `Compare withRangeDrag=${withRangeDrag}: click lands on #8904 (frame 8903)`);
    assert.strictEqual(now.textContent, '6:11.329', `Compare withRangeDrag=${withRangeDrag}: readout lands on 6:11.329`);
  });

  // Compare mode with clock switched to tile B (60 fps): hover tip and click commit follow B's frame grid.
  runMounted({
    clips: [clipA, clipB],
    tiles: ['A', 'B'],
    clockId: 'A',
    offsets: { A: { unit: 'frames', v: -15 } },
    withRangeDrag,
  }, ({ dom, ui, seek, tip, now }) => {
    ui.dispatch('setClock', 'B');
    const tab = () => S.getTab(ui.getState());
    assert.strictEqual(tab().clockId, 'B');
    assert.strictEqual(tab().fps, 60);
    for (const x of [0.05, 0.5, 0.95]) {
      const cx = 100 + x * 1000;
      seek.fire('mousemove', { clientX: cx, clientY: 9 });
      const shownB = parseTip(tip.textContent);
      assert.strictEqual(shownB.letter, 'B', 'Compare clock=B tip shows letter B');
      clickSeekBar(dom, seek, cx);
      assert.strictEqual(tab().frame, shownB.frame, `Compare clock=B withRangeDrag=${withRangeDrag} x=${x}: click commits tip frame`);
      assert.strictEqual(now.textContent, shownB.timeText, `Compare clock=B withRangeDrag=${withRangeDrag} x=${x}: readout matches tip time`);
    }
  });
}

finish('seek_bar_mapping_test: ok');
