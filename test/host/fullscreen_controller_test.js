'use strict';

const assert = require('node:assert/strict');
const { FullscreenController } = require('../../src/fullscreen-controller');

(async () => {
  const received = [];
  const a = { post: (message) => received.push(['a', message]) };
  const b = { post: (message) => received.push(['b', message]) };
  let active = a;
  let changed;
  const state = new Map();
  const settings = new Map([['workbench.editor.showTabs', 'multiple']]);
  const commands = [];
  const port = {
    activeViewer: () => active,
    activeTab: () => active ?? undefined,
    onChange: (listener) => { changed = listener; return { dispose() {} }; },
    getState: (key) => state.get(key),
    updateState: async (key, value) => { state.set(key, value); },
    getGlobal: (key) => settings.get(key),
    updateGlobal: async (key, value) => {
      if (value !== undefined) assert.ok(state.get('theater.snapshot'), 'snapshot precedes writes');
      settings.set(key, value);
    },
    executeCommand: async (command) => { commands.push(command); },
  };
  let controller = new FullscreenController(port, assert.fail);
  await controller.toggle(a);
  assert.deepEqual(received.pop(), ['a', { type: 'fullscreenConfirm', pending: true }]);
  await controller.confirm(a, 'cancel');
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple');
  await controller.toggle(a);
  await controller.confirm(a, 'once');
  assert.equal(settings.get('workbench.editor.showTabs'), 'none');
  assert.equal(settings.size, 7);
  assert.deepEqual(commands, [
    'workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar',
    'workbench.action.closePanel', 'workbench.action.maximizeEditorHideSidebar',
  ]);
  assert.deepEqual(received.at(-1), ['a', { type: 'fullscreen', active: true }]);
  active = b;
  await changed();
  assert.deepEqual(received.slice(-2), [
    ['a', { type: 'fullscreen', active: false }], ['b', { type: 'fullscreen', active: true }],
  ]);
  settings.set('window.commandCenter', true);
  active = null;
  await changed();
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple');
  assert.equal(settings.get('breadcrumbs.enabled'), undefined);
  assert.equal(settings.get('window.commandCenter'), true);
  assert.equal(state.get('theater.snapshot'), undefined);

  active = a;
  await controller.toggle(a);
  assert.deepEqual(received.at(-1), ['a', { type: 'fullscreenConfirm', pending: true }]);
  await controller.confirm(a, 'remember');
  active = b;
  await changed([a]);
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple', 'closing Theater exits even if another player becomes active');
  active = a;
  await controller.toggle(a);
  await controller.viewerClosed(a);
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple');
  await Promise.all([controller.toggle(a), controller.toggle(a)]);
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple');
  await controller.toggle(a);
  assert.equal(settings.get('workbench.editor.showTabs'), 'none');
  controller = new FullscreenController(port, assert.fail);
  await controller.recover();
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple');
  await controller.toggle(a);
  await controller.dispose();
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
