'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { FullscreenController } = require('../../src/fullscreen-controller');

const SAVED = 'videoPreviewEnhanced.fullscreen.saved';
const TABS = 'workbench.editor.showTabs';
const STATUS = 'workbench.statusBar.visible';
const BREADCRUMBS = 'breadcrumbs.enabled';

function fixture() {
  const settings = new Map([[TABS, 'multiple']]);
  const listeners = new Set();
  const windows = [];
  let failure;
  const settle = async () => {
    for (const win of windows) await win.controller.sync(win.active);
  };
  const window = () => {
    const messages = [];
    const commands = [];
    const warnings = [];
    const viewer = { post: (message) => messages.push(message) };
    let active = viewer;
    let changed;
    let remembered = false;
    const port = {
      activeViewer: () => active,
      onChange: (callback) => { changed = callback; return { dispose() {} }; },
      onSavedChange: (callback) => {
        listeners.add(callback);
        return { dispose: () => listeners.delete(callback) };
      },
      getGlobal: (key) => settings.get(key),
      updateGlobal: async (key, value) => {
        if (failure?.(key, value)) throw new Error('write denied');
        if (key !== SAVED && value !== undefined) assert.ok(settings.has(SAVED), 'save before writing overrides');
        if (value === undefined) settings.delete(key);
        else settings.set(key, value);
        if (key === SAVED) for (const listener of listeners) listener();
      },
      getState: () => remembered,
      updateState: async (_key, value) => { remembered = value; },
      executeCommand: async (command) => { commands.push(command); },
      warn: (text) => { warnings.push(text); },
    };
    const controller = new FullscreenController(port, () => {});
    const win = {
      viewer, messages, commands, warnings, controller,
      get active() { return active; },
      async switchTo(next) { active = next; await changed(); },
      async closeViewer() { active = null; await controller.viewerClosed(viewer); },
    };
    windows.push(win);
    return win;
  };
  return { settings, window, settle, fail: (condition) => { failure = condition; } };
}

async function enter(win, answer = 'once') {
  await win.controller.toggle(win.viewer);
  if (win.messages.at(-1)?.type === 'fullscreenConfirm') await win.controller.confirm(win.viewer, answer);
}

(async () => {
  {
    const f = fixture();
    const a = f.window();
    await a.controller.toggle(a.viewer);
    assert.deepEqual(a.messages.at(-1), { type: 'fullscreenConfirm', pending: true });
    await a.controller.confirm(a.viewer, 'cancel');
    assert.equal(f.settings.get(TABS), 'multiple');
    await enter(a, 'remember');
    assert.equal(f.settings.get(TABS), 'none');
    assert.deepEqual(a.commands, [
      'workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar',
      'workbench.action.closePanel', 'workbench.action.maximizeEditorHideSidebar',
    ]);
    const b = f.window();
    f.settings.delete(BREADCRUMBS);
    await enter(b);
    assert.equal(f.settings.get(BREADCRUMBS), false, 'joining finishes applying missing overrides');
    assert.deepEqual(b.messages.at(-1), { type: 'fullscreen', active: true });
    f.settings.set('window.commandCenter', true);
    await a.controller.toggle(a.viewer);
    await f.settle();
    assert.deepEqual(b.messages.at(-1), { type: 'fullscreen', active: false });
    assert.equal(f.settings.get(TABS), 'multiple', 'the original setting survived joining');
    assert.equal(f.settings.get('window.commandCenter'), true, 'user edit survives exit');
    assert.equal(f.settings.has(BREADCRUMBS), false);
    assert.equal(f.settings.has(SAVED), false);
    await a.controller.toggle(a.viewer);
    const next = { post: (message) => a.messages.push(message) };
    await a.switchTo(next);
    assert.deepEqual(a.messages.at(-1), { type: 'fullscreen', active: true });
    await a.switchTo(null);
    assert.equal(f.settings.has(SAVED), false, 'switching to a non-player ends Theater');
  }

  for (const recovery of ['F', 'command', 'join']) {
    const f = fixture();
    const a = f.window();
    f.fail((key) => key === TABS);
    await enter(a);
    assert.equal(f.settings.get(BREADCRUMBS), false, 'an interrupted entry applied an earlier setting');
    assert.equal(f.settings.get(TABS), 'multiple');
    assert.ok(a.messages.some((message) => message.type === 'toast'), 'entry write failure is visible');
    await a.controller.dispose();
    f.fail(undefined);
    const b = f.window();
    if (recovery === 'F') {
      await b.controller.sync(b.viewer);
      assert.deepEqual(b.messages.at(-1), { type: 'fullscreen', active: true });
      await b.controller.toggle(b.viewer);
    } else if (recovery === 'join') {
      await enter(b);
      assert.equal(f.settings.get(TABS), 'none');
      await b.controller.exit();
    } else {
      await b.switchTo(null);
      assert.ok(f.settings.has(SAVED), 'a window without a player leaves recovery data alone');
      f.fail((key) => key === BREADCRUMBS);
      await b.controller.exit();
      assert.ok(b.warnings.some((warning) => warning.includes('Exit Fullscreen')), 'shows recovery failure without a player');
      f.fail(undefined);
      await b.controller.exit();
    }
    assert.equal(f.settings.get(TABS), 'multiple');
    assert.equal(f.settings.has(BREADCRUMBS), false);
    assert.equal(f.settings.has(SAVED), false);
  }

  {
    const f = fixture();
    const a = f.window();
    await enter(a);
    f.fail((key) => key === TABS);
    await a.controller.exit();
    assert.ok(a.messages.some((message) => message.type === 'toast'), 'restore failure is visible');
    assert.equal(f.settings.has(BREADCRUMBS), false, 'restores settings before failure');
    assert.equal(f.settings.has(STATUS), false, 'restores settings after failure');
    assert.equal(f.settings.get(TABS), 'none');
    // A later unrelated change to an already restored key must survive the retry.
    f.settings.set(STATUS, false);
    f.fail(undefined);
    await a.controller.exit();
    assert.equal(f.settings.get(STATUS), false);
    assert.equal(f.settings.get(TABS), 'multiple');
    assert.equal(f.settings.has(SAVED), false);
  }

  {
    const f = fixture();
    const a = f.window();
    f.fail((key) => key === SAVED);
    await enter(a);
    assert.ok(a.messages.some((message) => message.type === 'toast'), 'snapshot write failure is visible');
    assert.equal(f.settings.get(TABS), 'multiple');
    assert.equal(f.settings.has(BREADCRUMBS), false);
  }

  {
    // Failed restore on viewer close / non-player switch clears the viewer and does not spam warnings.
    const f = fixture();
    const a = f.window();
    await enter(a);
    f.fail((key) => key === TABS);
    await a.closeViewer();
    assert.equal(a.warnings.length, 1, 'warns once on failed restore during close');
    assert.ok(f.settings.has(SAVED), 'keeps failed key in SAVED for retry');
    await a.switchTo(null);
    await a.switchTo(null);
    assert.equal(a.warnings.length, 1, 'subsequent non-player tab switches do not repeat the warning');
    f.fail(undefined);
    await a.controller.exit();
    assert.equal(f.settings.get(TABS), 'multiple');
    assert.equal(f.settings.has(SAVED), false);
  }

  {
    // Partial SAVED snapshot from an earlier failed restore is cleaned up before entering Theater cleanly.
    const f = fixture();
    const a = f.window();
    f.settings.set(TABS, 'none');
    f.settings.set(SAVED, { [TABS]: 'multiple' });
    await enter(a);
    assert.equal(f.settings.get(TABS), 'none');
    assert.equal(f.settings.get(SAVED)?.[TABS], 'multiple', 're-snapshots the restored original');
    assert.equal(f.settings.get(SAVED)?.[BREADCRUMBS], null, 'captures full 7-key snapshot after partial recovery');
    await a.controller.exit();
    assert.equal(f.settings.get(TABS), 'multiple');
    assert.equal(f.settings.has(SAVED), false);
  }
  finish('fullscreen controller: ok');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
