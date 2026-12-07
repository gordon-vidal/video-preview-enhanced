'use strict';
// node test/run.js unit --grep player_ux: the bar's A / B buttons and pins (media/ui/PlayerBar.tsx on the page), the scopes overlay's close button, and the ⚙ / ⓘ panels of media/ui/PlayerPanels.tsx. The viewer's
// gestures over the real markup (seek drag, A–B marks, notices, Escape order, click outside) are
// test/host/player_ui_test.js and its player_ui_*_test.js modules.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Scopes = require('../../media/scopes');
const { withPage } = require('./unified-page-fixture');

const noop = () => {};
function element(parent) {
  const listeners = {};
  const attributes = {};
  return {
    attributes, parentElement: parent, hidden: true, dataset: {}, style: {}, children: [],
    classList: { toggle: noop, add: noop, remove: noop },
    addEventListener(type, fn) { listeners[type] = fn; },
    dispatch(type, event = {}) {
      let stopped = false;
      listeners[type]?.({ preventDefault: noop, ...event, stopPropagation() { stopped = true; } });
      if (!stopped) parent?.dispatch(type, event);
    },
    click() { this.onclick?.(); this.dispatch('click'); },
    contains(node) { return node === this; },
    setAttribute(name, value) { attributes[name] = value; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.append(child); },
    get firstChild() { return this.children[0]; },
    insertBefore(child, before) { this.children.splice(this.children.indexOf(before), 0, child); },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    insertAdjacentHTML: noop,
    getBoundingClientRect: () => ({ top: 200 }),
    getContext: () => ({ clearRect: noop }),
  };
}

// The [ ] buttons set the range on the page, their pressed state follows it, and the pins take the mouse.
withPage(({ $, app: { ui } }) => {
  const pressed = () => [$('setABtn').getAttribute('aria-pressed'), $('setBBtn').getAttribute('aria-pressed')];
  assert.deepStrictEqual(pressed(), ['false', 'false']);
  ui.dispatch('seek', 10);
  $('setABtn').click();
  assert.deepStrictEqual(pressed(), ['true', 'false'], '[ sets A');
  ui.dispatch('seek', 20);
  $('setBBtn').click();
  assert.deepStrictEqual(pressed(), ['true', 'true'], '] sets B');
  assert.strictEqual($('abA').hidden || $('abB').hidden, false, 'both pins show');
  // The A / B buttons show their key letters (like the seek bar's pins), not an icon.
  assert.deepStrictEqual([$('setABtn').textContent, $('setBBtn').textContent], ['A', 'B']);
});
{
  const css = fs.readFileSync(path.join(__dirname, '../../media/player.css'), 'utf8');
  assert.match(css, /\.ab-pin \{[^}]*pointer-events: auto;[^}]*cursor: ew-resize;/, 'pins take the mouse');
  assert.match(css, /@media \(max-width: 640px\) \{\s*#row button\.rng, #row #infoBtn, #row #time #dur \{ display: none; \}/, 'range buttons hide on narrow panes');
}

{
  const events = [];
  const stage = element();
  stage.addEventListener('click', () => events.push('stage click'));
  const originals = { document: globalThis.document, window: globalThis.window };
  try {
    const docListeners = {};
    globalThis.document = { createElement: () => element(), createDocumentFragment: () => element(), addEventListener: (t, fn) => { docListeners[t] = fn; } };
    globalThis.window = { innerHeight: 400, addEventListener: noop };
    const scopes = Scopes.create({ stage, canvas: element(), getPlayer: () => null, toast: (t) => events.push(t),
      log: noop, returnFocus: () => events.push('focus') });
    const [overlay] = stage.children;
    const close = overlay.children[0].children[1];
    assert.strictEqual(close.attributes['aria-label'], 'Close scopes');
    scopes.cycle();
    globalThis.document.activeElement = close;
    close.dispatch('click');
    assert.strictEqual(scopes.mode(), null);
    assert.ok(overlay.hidden);
    assert.deepStrictEqual(events.slice(1), ['Scopes off', 'focus']);

  } finally {
    Object.assign(globalThis, originals);
  }
}
// Headless scopes (the Svelte card lends its canvas): no panel, title or close button, and no document listener.
{
  const originals = { document: globalThis.document, window: globalThis.window };
  try {
    const made = [];
    const docListeners = {};
    globalThis.document = {
      createElement: () => { const e = element(); made.push(e); return e; }, createDocumentFragment: () => element(),
      addEventListener: (t, fn) => { docListeners[t] = fn; },
    };
    globalThis.window = { innerHeight: 400, addEventListener: noop };
    const view = element();
    const scopes = Scopes.create({ canvas: element(), view, panel: null, getPlayer: () => null, log: noop });
    scopes.setMode('vector');
    assert.strictEqual(scopes.mode(), 'vector');
    scopes.setMode(null);
    assert.strictEqual(scopes.mode(), null);
    assert.ok(made.every((e) => e.attributes?.['aria-label'] !== 'Close scopes'), 'no close button of its own');
    assert.ok(!made.includes(view), 'it draws into the lent canvas');
    assert.deepStrictEqual(Object.keys(docListeners), []);
    scopes.dispose();
    scopes.dispose();
  } finally {
    Object.assign(globalThis, originals);
  }
}
// The ⚙ / ⓘ panels (media/ui/PlayerPanels.tsx) over the fake DOM.
{
  const { PlayerPanels } = require('../../media/dist/webview-ui');
  const { createDom, Element, Node } = require('./fake-dom');
  const dom = createDom('<div id="stage"></div><div id="bar"><button id="mute"></button><input id="seek" type="range"><span id="empty"></span>'
    + '<button id="cog"></button><button id="info"></button><button id="rate"></button><button id="tracks"></button><button id="cmp"></button>'
    + '</div><div id="panel" hidden></div><div id="sheet" hidden></div>');
  const { $ } = dom;
  const globals = { document: dom.doc, window: dom.win, Element, HTMLElement: Element, Node };
  const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, globals);
  const life = new AbortController();
  try {
    const panel = $('panel');
    const buttons = Object.fromEntries(['cog', 'info', 'rate', 'tracks', 'cmp'].map((key) => [key, $(key)]));
    const make = (o) => PlayerPanels.create({
      panel, sheet: $('sheet'), bar: $('bar'), buttons, picture: require('../../media/picture'), signal: life.signal, ...o,
    });
    const views = Object.fromEntries(['info', 'speed', 'subs', 'cmp'].map((view) => [view, { label: view, render: () => null }]));
    const controls = make({
      views, act: {},
      get: () => ({ rate: 1, jump: {}, tools: [], transcode: { mode: 'auto', maxBitrateMbps: 0 } }),
    });
    for (const [view, button] of [['info', 'info'], ['speed', 'rate'], ['subs', 'tracks'], ['cmp', 'cmp']]) {
      controls.toggle(view, buttons[button]);
      controls.toggle('main', buttons.cog);
      assert.strictEqual(controls.view(), 'main', `Settings opens directly from ${view}`);
      assert.strictEqual(buttons.cog.getAttribute('aria-expanded'), 'true');
    }
    controls.show('transcode');
    const notes = panel.children.filter((child) => child.getAttribute('class') === 'pnote');
    assert.match(notes[0].textContent, /Default for all videos on this machine.*reload/);
    assert.match(notes[1].textContent, /automatically fetch full-resolution source frames/);
    controls.close(false);

    // The main page: Playback rows, then two sub-pages (A–B Range, Inspection), then the footer links.
    // No Jump sizes row or page (those are VS Code settings), no tool grid, no "Open in system player" in ⓘ.
    const ran = [];
    const tool = (label, title, key) => ({ label, title, key, group: 'inspect', run: () => ran.push(label) });
    const state = {
      rate: 1, loop: false, jump: { arrow: 5, shift: 1, ctrl: 'frame' }, abLabel: 'Off', canExternal: true,
      subsLabel: 'None in file', audioLabel: 'Only one', picture: { mode: 'fit', pct: null }, transcode: null,
      tracks: { subs: [], audio: [] }, facts: { title: 'a.mp4', sub: '', rows: [] },
      tools: [{ label: 'Compare', key: 'Shift+D', run: noop }, tool('Scopes', 'Scopes', 'W'), tool('Inspector', 'Pixel inspector', 'X'),
        tool('Stats', 'Stats', 'Shift+I'), tool('Codec X-ray', 'Codec X-ray', 'Shift+X')],
      ab: { items: [{ label: 'Export frames A–B…', run: () => ran.push('frames') }, { label: 'Export A–B Clip…', run: () => ran.push('clip') },
        { label: 'Copy ffmpeg command for A–B', run: () => ran.push('ffmpeg') }] },
    };
    const full = make({
      act: { loop: noop, cycleAB: noop, copyFrame: noop, openUrl: noop, extSettings: noop, external: () => ran.push('external'), copyInfo: noop, copyLink: noop },
      get: () => state,
    });
    const labelOf = (b) => { const g = b.children.find((c) => c.getAttribute('class') === 'grow'); return g ? g.textContent : b.textContent; };
    const labels = () => panel.children.map(labelOf).filter(Boolean);
    const rows = () => panel.children;
    full.show('main');
    assert.deepStrictEqual(labels(), ['Playback', 'Repeat video', 'Speed', 'Subtitles', 'Audio track', 'Picture size', 'Compare', 'Copy frame',
      'Tools', 'A–B Range', 'Inspection', 'Open video URL…', 'Open in system player', 'Keyboard shortcuts', 'Extension settings']);
    // The player of a file: Autoplay (Off / Play next in folder / Loop) instead of the Repeat video switch.
    const picked = [];
    full.close(false);
    const auto = make({
      act: { loop: noop, setAutoplay: (m) => picked.push(m), cycleAB: noop, copyFrame: noop, openUrl: noop, extSettings: noop, copyInfo: noop, copyLink: noop },
      get: () => ({ ...state, autoplay: { mode: 'next', label: 'Play next in folder', next: true } }),
    });
    auto.show('main');
    assert.deepStrictEqual(labels().slice(0, 3), ['Playback', 'Autoplay', 'Speed']);
    assert.ok(!labels().includes('Repeat video'));
    auto.show('autoplay');
    const radios = panel.querySelectorAll('[role="radio"]');
    assert.deepStrictEqual(radios.map(labelOf), ['Off', 'Play next in folder', 'Loop']);
    assert.deepStrictEqual(radios.map((b) => b.getAttribute('aria-checked')), ['false', 'true', 'false']);
    radios[2].click();
    assert.deepStrictEqual(picked, ['loop']);
    auto.close(false);
    full.show('ab');
    assert.deepStrictEqual(labels().slice(0, 5), ['A–B Range', 'Set A / B / clear', 'Export frames A–B…', 'Export A–B Clip…', 'Copy ffmpeg command for A–B']);
    rows().find((b) => labelOf(b) === 'Export A–B Clip…').click();
    assert.deepStrictEqual(ran.splice(0), ['clip']);
    full.show('inspect');
    assert.deepStrictEqual(labels(), ['Inspection', 'Scopes', 'Pixel inspector', 'Stats', 'Codec X-ray']);
    rows().find((b) => labelOf(b) === 'Pixel inspector').click();
    assert.deepStrictEqual(ran.splice(0), ['Inspector'], 'the row runs the tool under its stable name');
    full.show('info');
    const info = panel.querySelectorAll('*').map(labelOf).filter(Boolean).join('|');
    assert.ok(!/Open in system player|Full technical details/.test(info), `ⓘ keeps to information: ${info}`);
    assert.ok(/Copy details/.test(info) && /Copy link to this frame/.test(info), info);
    // The panel's buttons are the shared buttons (docs/DESIGN.md): secondary ones plain, a main one filled.
    const copyBtn = panel.querySelectorAll('button').find((e) => labelOf(e) === 'Copy details');
    const cls = copyBtn && copyBtn.getAttribute('class');
    assert.ok(copyBtn && /\bvpe-btn\b/.test(cls) && !/vpe-btn-main/.test(cls), cls);
    full.close(false);

    // Click outside: a press on the bar, another control or the picture closes an open panel; the bar's panel
    // buttons are left to toggle their own page; a press on the picture is reported once so its click does not play / pause.
    const ctl = make({ views: { t: { label: 'T', render: () => null } }, act: {}, get: () => ({}) });
    const showT = () => { ctl.show('t', buttons.info); assert.ok(ctl.anyOpen()); };
    const press = (el) => el.fire('pointerdown');
    press($('stage')); assert.strictEqual(ctl.consumeDismiss(), false, 'nothing open: nothing dismissed');
    for (const target of [$('mute'), $('seek'), $('empty')]) {
      showT(); press(target);
      assert.ok(!ctl.anyOpen(), 'a press on the bar closes the panel');
      assert.strictEqual(ctl.consumeDismiss(), false, 'the bar control keeps working: no dismissal to swallow');
    }
    showT(); press($('stage'));
    assert.ok(!ctl.anyOpen(), 'a press on the picture closes the panel');
    assert.strictEqual(ctl.consumeDismiss(), true, 'its click is the dismissal (no play / pause)');
    assert.strictEqual(ctl.consumeDismiss(), false, 'reported once');
    showT();
    const inside = dom.doc.createElement('button');
    panel.appendChild(inside);
    press(inside); assert.ok(ctl.anyOpen(), 'a press inside the panel keeps it');
    press(buttons.info); assert.ok(ctl.anyOpen(), 'the panel button toggles its own page (not closed twice)');
    press($('stage')); press($('stage'));
    assert.strictEqual(ctl.consumeDismiss(), false, 'a later press resets the flag');
  } finally {
    life.abort();
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  }
}
finish('player ux: ok');
