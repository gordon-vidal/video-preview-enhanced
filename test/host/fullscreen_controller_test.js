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
  const errors = [];
  const heartbeats = new Map();
  let clock = 0;
  let failedKey;
  let shared = Promise.resolve();
  const makeController = (id, workbench = port) => new FullscreenController(workbench, (error) => errors.push(String(error)), {
    ownerId: id,
    now: () => clock,
    every: (callback) => {
      heartbeats.set(id, callback);
      return { dispose: () => heartbeats.delete(id) };
    },
  });
  const port = {
    activeViewer: () => active,
    activeTab: () => active ?? undefined,
    onChange: (listener) => { changed = listener; return { dispose() {} }; },
    withTheaterState: (action) => {
      const result = shared.then(() => action({
        read: () => state.get('theater.snapshot'),
        write: async (value) => { state.set('theater.snapshot', value); },
      }));
      shared = result.catch(() => {});
      return result;
    },
    getState: (key) => state.get(key),
    updateState: async (key, value) => { state.set(key, value); },
    getGlobal: (key) => settings.get(key),
    updateGlobal: async (key, value) => {
      if (key === failedKey) throw new Error('cannot restore setting');
      if (value !== undefined) assert.ok(state.get('theater.snapshot'), 'snapshot precedes writes');
      settings.set(key, value);
    },
    executeCommand: async (command) => { commands.push(command); },
  };
  const controller = makeController('a');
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
  const other = makeController('b', { ...port, activeViewer: () => b });
  await other.recover();
  assert.equal(settings.get('workbench.editor.showTabs'), 'none', 'activation preserves live Theater');
  for (clock = 10000; clock <= 30000; clock += 10000) await heartbeats.get('a')();
  await other.recover();
  assert.equal(settings.get('workbench.editor.showTabs'), 'none', 'heartbeats keep the owner live');
  settings.set('window.commandCenter', true);
  await other.toggle(b);
  assert.equal(settings.get('window.commandCenter'), true, 'joining does not rewrite global settings');
  await controller.toggle(a);
  assert.equal(settings.get('workbench.editor.showTabs'), 'none', 'the second owner still needs Theater');
  await other.toggle(b);
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple', 'last exit restores original settings');
  assert.equal(settings.get('window.commandCenter'), true);

  await Promise.all([controller.toggle(a), other.toggle(b)]);
  await Promise.all([controller.toggle(a), other.toggle(b)]);
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple', 'concurrent enter and exit preserve snapshot');

  await controller.toggle(a);
  clock += 31000;
  await other.recover();
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple', 'a stale owner is recovered');
  await controller.dispose();

  await other.toggle(b);
  failedKey = 'workbench.editor.showTabs';
  await other.toggle(b);
  assert.equal(settings.get(failedKey), 'none', 'the failed key remains overridden');
  assert.equal(settings.get('breadcrumbs.enabled'), undefined, 'keys before failure are restored');
  assert.equal(settings.get('workbench.statusBar.visible'), undefined, 'keys after failure are restored');
  assert.ok(errors.some((error) => error.includes(failedKey)), 'logs the failed key');
  assert.deepEqual(Object.keys(state.get('theater.snapshot').snapshot), [failedKey], 'retains only the failed key');
  failedKey = undefined;
  await other.recover();
  assert.equal(settings.get('workbench.editor.showTabs'), 'multiple');
  assert.equal(state.get('theater.snapshot'), undefined);
  await other.dispose();
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
