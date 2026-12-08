'use strict';
// The mount seam (media/ui/ViewShell.ts MountLifetime): what a view binds through its scope ends at unmount; and the
// keyboard adapter (media/ui/DesktopInputAdapter.ts) gives back what it bound.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { MountLifetime } = require('../../media/dist/webview-ui');
const { createDom, listenerCensus } = require('./fake-dom');

function fakeTimers() {
  const pending = new Map();
  let next = 0;
  return {
    pending,
    setTimeout(fn, ms) { const id = ++next; pending.set(id, { fn, ms }); return id; },
    clearTimeout(id) { pending.delete(id); },
    run(id) { const t = pending.get(id); pending.delete(id); t.fn(); },
  };
}

// ---- DesktopInputAdapter ----
{ // dispose() gives back every binding, also on a second call.
  const { DesktopInputAdapter } = require('../../media/dist/webview-ui');
  const dom = createDom('<div id="k"></div>');
  const before = listenerCensus(dom);
  const input = new DesktopInputAdapter();
  input.bindKeyboard(dom.$('k'), { ownsKey: () => false });
  assert.notDeepEqual(listenerCensus(dom), before);
  input.dispose();
  input.dispose();
  assert.deepEqual(listenerCensus(dom), before, 'nothing is left bound');
}

// ---- MountLifetime ----
{ // A cleanup that adds another (a parent tearing down a child) still gets it run.
  const scope = new MountLifetime(fakeTimers());
  const ran = [];
  scope.onDispose(() => { ran.push('parent'); scope.onDispose(() => ran.push('child')); });
  scope.dispose();
  assert.deepEqual(ran, ['parent', 'child']);
}
{
  const dom = createDom('<div id="root"><button id="b"></button></div>');
  const timers = fakeTimers();
  const scope = new MountLifetime(timers);
  const clicks = [];
  scope.listen(dom.$('b'), 'click', () => clicks.push('listen'));
  scope.listen(dom.win, 'resize', () => clicks.push('resize'), true);
  dom.$('b').addEventListener('click', () => clicks.push('signal'), { signal: scope.signal });
  dom.$('b').click();
  assert.deepEqual(clicks, ['listen', 'signal']);

  const fired = [];
  const cancel = scope.setTimeout(() => fired.push('cancelled'), 10);
  scope.setTimeout(() => fired.push('ran'), 20);
  scope.setTimeout(() => fired.push('left'), 30);
  cancel();
  cancel();
  assert.equal(timers.pending.size, 2, 'a cancelled timer is cleared once');
  timers.run([...timers.pending.keys()][0]);
  assert.deepEqual(fired, ['ran']);

  const order = [];
  scope.onDispose(() => order.push(1));
  scope.onDispose(() => { order.push(2); throw new Error('cleanup failed'); });
  scope.onDispose(() => order.push(3));
  assert.equal(scope.active, true);
  assert.throws(() => scope.dispose(), /cleanup failed/, 'the first cleanup error is reported');
  assert.deepEqual(order, [3, 2, 1], 'newest first, and a throwing cleanup does not stop the rest');
  assert.equal(scope.active, false);
  assert.equal(scope.signal.aborted, true);
  assert.deepEqual(listenerCensus(dom), {}, 'every listener is gone');
  assert.equal(timers.pending.size, 0, 'and every timer');

  scope.dispose();
  scope.listen(dom.$('b'), 'click', () => clicks.push('late'));
  assert.equal(listenerCensus(dom)['#b click'], undefined, 'an ended scope binds nothing');
  scope.setTimeout(() => {}, 5);
  assert.equal(timers.pending.size, 0, 'or schedules nothing');
  let late = 0;
  scope.onDispose(() => late++);
  assert.equal(late, 1, 'a cleanup added after the end runs at once');
}

finish('view_shell_test: ok');
