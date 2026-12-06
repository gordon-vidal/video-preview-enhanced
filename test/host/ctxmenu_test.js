'use strict';
// node test/run.js unit --grep ctxmenu: the viewer's right-click menu is an HTML menu in the page (media/ui/PlayerMenu.ts),
// not VS Code's native webview/context menu. Checks its items per player state, that every item is wired to an action
// of the booted viewer (media/player-ui.js) and a real key, that nothing of the native menu is left in
// package.json, and that the viewer's page (src/unified-html.js) carries it.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const pkg = JSON.parse(read('package.json'));
const page = read('media', 'player-ui.js'); // the viewer's UI controller: the menu's actions and the keys
const css = read('media', 'player.css');
const host = read('src', 'extension.js');

const { createDom, Element } = require('./fake-dom');
const UI = require('../../media/dist/webview-ui');
const Menu = { items: UI.playerMenuItems };

const READY = { ready: true, playing: false, loop: false, abSet: false, file: true, compareOpen: false };
const shape = (s) => Menu.items(s).map((i) => ('sep' in i ? '-' : `${i.label}|${i.key || ''}${i.checked ? '|on' : ''}`));

// Everything ready, paused, a local file: the five groups in order with their shortcuts.
assert.deepStrictEqual(shape(READY), [
  'Play|Space', 'Loop|R', '-',
  'Set Range Start (A)|A', 'Set Range End (B)|B', '-',
  'Copy Frame|Ctrl+C', 'Save Frame as PNG…|S', 'Copy Timestamp|T', '-',
  'Start Compare|Shift+D', '-',
  'Keyboard Shortcuts|?', 'Settings…|',
]);
// states
assert.strictEqual(Menu.items({ ...READY, playing: true })[0].label, 'Pause');
const loopItem = (s) => Menu.items(s).find((i) => i.id === 'loop');
assert.strictEqual(loopItem(READY).checked, false, 'Loop is a toggle, off');
assert.strictEqual(loopItem({ ...READY, loop: true }).checked, true, 'Loop is a toggle, on: the check mark');
assert(!shape(READY).some((l) => /^Clear/.test(l)), 'no Clear while neither A nor B is set');
assert(shape({ ...READY, abSet: true }).includes('Clear A–B Range|Backspace'), 'Clear while A or B is set');
const cmp = shape({ ...READY, compareOpen: true });
assert(cmp.includes('Add to Compare|Shift+D') && !cmp.some((l) => /^Start/.test(l)), 'Add to Compare while Compare is open');
assert(!shape({ ...READY, file: false }).some((l) => /Compare/.test(l)), 'no Compare for a URL stream');
assert.deepStrictEqual(shape({ ...READY, ready: false, file: false }), ['Play|Space', 'Loop|R', '-', 'Keyboard Shortcuts|?', 'Settings…|'], 'before the first frame: only what works');
// no empty group, no double / leading / trailing separator, in any state
for (let bits = 0; bits < 32; bits++) {
  const s = { ready: !!(bits & 1), playing: !!(bits & 2), loop: !!(bits & 4), abSet: !!(bits & 8), file: !!(bits & 16), compareOpen: false };
  const l = shape(s);
  assert(l[0] !== '-' && l[l.length - 1] !== '-' && !l.some((x, i) => x === '-' && l[i - 1] === '-'), `separators in state ${bits}`);
}

const every = [READY, { ...READY, playing: true, loop: true, abSet: true }, { ...READY, compareOpen: true }]
  .flatMap((s) => Menu.items(s)).filter((i) => !('sep' in i));
// every item runs a page action: each one is clicked on a booted viewer (a missing action throws), in every state
// that shows it, and together they cover every item the menu can show
{
  const { transport } = require('../../media/dist/playback-core');
  const VpePlayerUi = require('../../media/player-ui');
  const { createFakeEngine } = require('../../tools/mockup/fake-engine');
  const { createFakeHost } = require('../../tools/mockup/fake-host');
  const { createFakePlatform } = require('../../tools/mockup/fake-platform');
  const { createPageSession } = require('./fakes/page-session');
  const { widgets } = require('./unified-page-fixture');
  const { unifiedHtml: pageHtml } = require('../../src/unified-html');
  const clicked = new Set();
  for (const [tiles, setup] of [[['clip-0'], () => {}], [['clip-0'], (ui) => ui.dispatch('setA')], [['clip-0', 'clip-1'], () => {}]]) {
    const markup = pageHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
    const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(markup)[1]);
    const globals = {
      document: dom.doc, window: dom.win, Element, HTMLElement: Element, innerWidth: dom.win.innerWidth, innerHeight: dom.win.innerHeight,
      matchMedia: dom.win.matchMedia.bind(dom.win), requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    };
    const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    Object.assign(globalThis, globals);
    let ui;
    try {
      const engine = { ...createFakeEngine(), draw() {} };
      const host = createFakeHost({ clips: engine.clips });
      const session = createPageSession({ host, engine, win: dom.win });
      ui = VpePlayerUi.create({
        transport, doc: dom.doc, win: dom.win, engine, host, widgets: widgets(), stateApi: require('../../media/player-state'),
        session, plan: session, platform: createFakePlatform(), initial: { tiles, layout: 'grid' }, tickMs: 0,
      });
      setup(ui);
      const menu = dom.$('ctxmenu');
      const showMenu = () => { dom.$('stage').fire('contextmenu', { clientX: 0, clientY: 0, pointerType: '' }); return !menu.hidden; };
      assert(showMenu(), 'the menu opens');
      const shown = menu.querySelectorAll('[data-id]').map((b) => b.getAttribute('data-id'));
      ui.ctxMenu.close(false);
      for (const id of shown) {
        showMenu();
        menu.querySelector(`[data-id="${id}"]`).click();
        assert(menu.hidden, `${id}: the menu closes and its action ran`);
        ui.closeAll?.();
        clicked.add(id);
      }
    } finally {
      ui?.dispose();
      for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
    }
  }
  assert.deepStrictEqual([...new Set(every.map((i) => i.id))].filter((id) => !clicked.has(id)), [], 'every item was clicked on the page');
}
// The keys go through the shared table (DesktopInputAdapter) into the controller's actions (act).
const { keyCommand } = require('../../media/dist/webview-ui');
const KEY_ACTIONS = page.slice(page.indexOf('    const act = {'), page.indexOf('\n    };\n', page.indexOf('    const act = {')));
const keyOf = { play: ' ', loop: 'r', setA: 'a', setB: 'b', clearAB: 'Backspace', saveFrame: 's', copyTime: 't' };
for (const [id, key] of Object.entries(keyOf)) {
  const cmd = keyCommand({ key });
  assert(every.some((i) => i.id === id) && cmd && new RegExp(`\\b${cmd.action}:`).test(KEY_ACTIONS), `${id}: its key is handled by the page (${JSON.stringify(key)})`);
}
assert(keyCommand({ key: '?' })?.action === 'keys' && keyCommand({ key: 'D', shiftKey: true })?.action === 'capture' && page.includes("label: t.capture ? 'Pause Compare capture' : 'Start Compare', key: 'Shift+D'"), '? and Shift+D exist');

// the native menu is gone: no webview/context entries, no ctx commands, no data-vscode-context
assert(!pkg.contributes.menus['webview/context'], 'no webview/context menu');
assert(!JSON.stringify(pkg).includes('videoPreviewEnhanced.ctx.'), 'no ctx commands in package.json');
assert(!pkg.contributes.submenus, 'no submenus');
assert(!fs.existsSync(path.join(root, 'src', 'ctxmenu.js')), 'src/ctxmenu.js is gone');
assert(!/require\('\.\/ctxmenu'\)|ctxCommand|ctxmenu\.register/.test(host), 'the host registers no ctx commands');
assert(!page.includes('data-vscode-context') && !page.includes('updateMenuContext'), 'the page no longer feeds VS Code a context');

// the viewer's page: the menu element, the CSS block at the end of player.css
const { unifiedHtml } = require('../../src/unified-html');
const html = unifiedHtml({
  cspSource: 'csp:', uri: (...p) => 'u/' + p.join('/'), base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, sequence: true,
  transport: 'message', debug: false, entryScript: 'dist/page-entry.js',
});
assert(/<div id="ctxmenu" class="ctxmenu" role="menu"[^>]* hidden><\/div>/.test(html), 'the page has #ctxmenu');
assert(!html.includes('ctxmenu.js'), 'the menu is in the UI bundle, not a script of its own');
const block = css.slice(css.indexOf('/* ==== Right-click menu'));
assert(block.length > 0 && !/^#(bar|volume|row)\b/m.test(block), 'the #ctxmenu CSS is its own block at the end');
for (const t of ['--vpe-row-hover', '--vpe-sep', '--vpe-dim', '--vpe-mono']) assert(block.includes(t), `the menu uses ${t}`);
// Its surface (background, border, text colour) is the one card rule's (docs/DESIGN.md), like every floating card.
assert(/\n#notice, #toast[^{]*#ctxmenu[^{]*\{[^}]*var\(--vpe-surface-float\)[^}]*var\(--vpe-panel-border\)[^}]*var\(--vpe-panel-fg\)/.test(css),
  'the menu is in the card rule');
const keyRule = /\.vpe-mi-key \{([^}]*)\}/.exec(block)[1];
assert(/margin-left: 24px/.test(keyRule) && /var\(--vpe-mono\)/.test(keyRule) && /font-size: 11px/.test(keyRule) && /var\(--vpe-dim\)/.test(keyRule), 'the shortcut is dim mono, 24px from the label');
assert(/#ctxmenu\[hidden\] \{ display: none/.test(block), 'hidden really hides (display: flex would win)');

// ---- the DOM part: open, clamp, keys, dismiss ----
function menuDom() {
  const dom = createDom('<div id="bar"><button id="play"></button></div><div id="stage"></div><input id="field" type="text"><div id="ctxmenu" hidden></div>');
  dom.setRect(dom.doc.documentElement, { width: 800, height: 500 });
  const saved = { document: global.document, Element: global.Element };
  Object.assign(global, { document: dom.doc, Element });
  const life = new AbortController();
  return { ...dom, menu: dom.$('ctxmenu'), life, done: () => { life.abort(); Object.assign(global, saved); } };
}
{
  const d = menuDom();
  const { menu, doc, win, setRect } = d;
  setRect(menu, { width: 240, height: 300 });
  const ran = [];
  let before = 0;
  const m = new UI.PlayerMenu({ menu, bar: d.$('bar'), stage: d.$('stage'), signal: d.life.signal,
    getState: () => ({ ...READY, loop: true }), run: (a) => ran.push(a), beforeOpen: () => { before++; } });
  m.open(100, 120);
  assert(!menu.hidden && before === 1, 'opens and closes the other panels first');
  let snap = m.snapshot();
  assert.deepStrictEqual(snap.items.map((i) => i.id), ['play', 'loop', 'setA', 'setB', 'copyFrame', 'saveFrame', 'copyTime', 'startCompare', 'keys', 'playerSettings']);
  assert.strictEqual(snap.seps, 4);
  assert.deepStrictEqual(snap.items.find((i) => i.id === 'loop'), { id: 'loop', role: 'menuitemcheckbox', checked: 'true', label: 'Loop', key: 'R' });
  assert.strictEqual(snap.items.find((i) => i.id === 'play').role, 'menuitem');
  assert(menu.querySelectorAll('.vpe-mi-check').some((c) => c.textContent === '✓'), 'a check mark for Loop');
  assert.deepStrictEqual([menu.style.left, menu.style.top], ['100px', '120px']);
  // clamped to the right and bottom edge, never negative
  m.open(790, 495);
  assert.deepStrictEqual([menu.style.left, menu.style.top], [`${800 - 240 - 4}px`, `${500 - 300 - 4}px`], 'clamped');
  m.open(-20, -30);
  assert.deepStrictEqual([menu.style.left, menu.style.top], ['4px', '4px'], 'never negative');
  // keyboard: arrows wrap, Home / End, Enter runs and closes
  const key = (k) => menu.fire('keydown', { key: k });
  key('ArrowDown'); assert.strictEqual(m.snapshot().focused, 'play');
  key('ArrowDown'); assert.strictEqual(m.snapshot().focused, 'loop');
  key('ArrowUp'); key('ArrowUp'); assert.strictEqual(m.snapshot().focused, 'playerSettings', 'wraps to the last');
  key('Home'); assert.strictEqual(m.snapshot().focused, 'play');
  key('End'); assert.strictEqual(m.snapshot().focused, 'playerSettings');
  key('Home'); key('ArrowDown');
  const e = key('Enter');
  assert(e.defaultPrevented && e.propagationStopped);
  assert.deepStrictEqual(ran, ['loop']);
  assert(menu.hidden && m.snapshot() === null, 'closed after a pick');
  // Space picks too; Escape closes without running and gives the focus back
  d.$('play').focus();
  m.open(10, 10, true);
  assert.strictEqual(m.snapshot().focused, 'play', 'opened from the keyboard: first item focused');
  key(' ');
  assert.deepStrictEqual(ran, ['loop', 'playPause']);
  d.$('play').focus();
  m.open(10, 10);
  assert.strictEqual(doc.activeElement, menu, 'opened by the pointer: the menu itself has the focus');
  key('Escape');
  assert(menu.hidden && ran.length === 2);
  assert.strictEqual(doc.activeElement, d.$('play'), 'Escape returns the focus to the opener');
  for (let i = 0; i < 3; i++) {
    m.open(10, 10, true);
    key('Escape');
  }
  assert(menu.hidden && doc.activeElement === d.$('play'), 'repeated open and Escape keeps the opener');
  // another key (a player key) closes it and is not swallowed
  m.open(10, 10);
  const r = key('r');
  assert(menu.hidden && !r.propagationStopped && !r.defaultPrevented, 'a player key closes the menu and still reaches the page');
  // click outside closes it; the picture area is told the click that follows was the dismissal
  m.open(10, 10);
  d.$('stage').fire('pointerdown', {});
  assert(menu.hidden && m.consumeDismiss() === true && m.consumeDismiss() === false, 'outside press dismisses once');
  m.open(10, 10);
  d.$('play').fire('pointerdown', {});
  assert(menu.hidden && m.consumeDismiss() === false, 'a press on the bar closes it without a dismissal');
  m.open(10, 10);
  menu.querySelector('.vpe-mi').fire('pointerdown', {});
  assert(!menu.hidden, 'a press inside the menu keeps it');
  // window blur and resize close it
  for (const ev of ['blur', 'resize']) {
    m.open(10, 10);
    win.fire(ev);
    assert(menu.hidden, `${ev} closes`);
  }
  // a click on an item runs its action
  m.open(10, 10);
  menu.querySelector('.vpe-mi').click();
  assert.deepStrictEqual(ran.slice(-1), ['playPause']);
  // the lifetime ends it: open menu closed, no listener left
  m.open(10, 10);
  d.life.abort();
  assert(menu.hidden && menu.childNodes.length === 0, 'the end of the mount closes the menu');
  d.$('stage').fire('contextmenu', { clientX: 5, clientY: 5 });
  assert(menu.hidden, 'and stops listening');
  d.done();
}
// the contextmenu handler: text fields keep the native menu, everything else gets this one
{
  const d = menuDom();
  const { menu } = d;
  new UI.PlayerMenu({ menu, bar: d.$('bar'), stage: d.$('stage'), signal: d.life.signal, getState: () => READY, run() {} });
  const a = d.$('stage').fire('contextmenu', { clientX: 30, clientY: 40 });
  assert(a.defaultPrevented && !menu.hidden, 'right-click on the player opens the menu and drops the native one');
  menu.fire('keydown', { key: 'Escape' });
  const b = d.$('field').fire('contextmenu', { clientX: 30, clientY: 40 });
  assert(!b.defaultPrevented && menu.hidden, 'a text field keeps the native menu');
  d.done();
}
finish('context menu: ok (HTML menu, 5 groups, keys, clamp, dismiss)');
