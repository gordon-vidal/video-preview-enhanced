'use strict';
// The mount seam (media/ui/ViewShell.ts): what a shell binds through its
// scope ends at unmount, the host makes one input adapter per mount, and a failed or repeated mount leaves nothing.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { MountLifetime, ShellHost } = require('../../media/dist/webview-ui');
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

function fakeInput(log) {
  let disposed = 0;
  return {
    bindKeyboard() {}, bindSeekHover: () => null, bindStageGestures: () => null,
    dispose() { disposed++; log.push('input'); },
    disposed: () => disposed,
  };
}

// ---- DesktopInputAdapter ----
{ // A binding whose release throws stops none of the later ones; the first error is rethrown.
  const { DesktopInputAdapter } = require('../../media/dist/webview-ui');
  const dom = createDom('<div id="k"></div>');
  const target = dom.$('k');
  const before = target.listenerCount('keydown');
  const input = new DesktopInputAdapter({
    bindSeekHover: () => ({ dispose() { throw new Error('hover release failed'); } }),
    bindStageWheelAndPan: () => null,
  });
  input.bindSeekHover({});
  input.bindKeyboard(target, { ownsKey: () => false });
  assert.equal(target.listenerCount('keydown'), before + 1);
  assert.throws(() => input.dispose(), /hover release failed/);
  assert.equal(target.listenerCount('keydown'), before, 'the key listener is released too');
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

// ---- ShellHost: mount, unmount, mount again, dispose ----
{
  const dom = createDom('<div id="root"><button id="play"></button></div>');
  const root = dom.$('root');
  const timers = fakeTimers();
  const log = [];
  const inputs = [];
  let plays = 0;
  const session = { transport: {}, layout: {}, chrome: {}, capabilities: {}, execute() {} };
  const lent = [];
  const shell = {
    mount(at, context) {
      assert.equal(at, root);
      log.push('mount');
      lent.push(context.session);
      context.scope.listen(dom.$('play'), 'click', () => { plays++; context.scope.setTimeout(() => {}, 100); });
      context.scope.onDispose(() => log.push('shell'));
      return { api: { input: context.input } };
    },
  };
  const host = new ShellHost(shell, { timers, session,
    createInput: () => { const i = fakeInput(log); inputs.push(i); return i; } });
  assert.equal(host.mounted, null);
  const first = host.mount(root);
  assert.deepEqual(lent, [session], "the mount is lent the composition root's session");
  assert.ok(!('session' in first), 'and does not hand one out');
  assert.equal(host.mounted, first);
  assert.throws(() => host.mount(root), /already mounted/);
  dom.$('play').click();
  assert.equal(plays, 1);
  assert.equal(timers.pending.size, 1);

  host.unmount();
  assert.deepEqual(log, ['mount', 'shell', 'input'], 'the shell ends before its input adapter');
  assert.equal(host.mounted, null);
  assert.deepEqual(listenerCensus(dom), {});
  assert.equal(timers.pending.size, 0);
  dom.$('play').click();
  assert.equal(plays, 1, 'an unmounted shell hears nothing');
  host.unmount();

  const second = host.mount(root);
  assert.notEqual(second.api.input, first.api.input, 'one input adapter per mount');
  dom.$('play').click();
  assert.equal(plays, 2, 'one click, one action after a remount');
  assert.deepEqual(lent, [session, session], 'the same session for every mount');
  host.dispose();
  host.dispose();
  assert.deepEqual(inputs.map((i) => i.disposed()), [1, 1]);
  assert.deepEqual(listenerCensus(dom), {});
  assert.throws(() => host.mount(root), /disposed/);
}

// ---- a shell that fails to mount leaves nothing bound ----
{
  const dom = createDom('<div id="root"></div>');
  const log = [];
  const host = new ShellHost({
    mount(_root, context) {
      context.scope.listen(dom.win, 'resize', () => {});
      context.scope.onDispose(() => log.push('shell'));
      throw new Error('no #stage');
    },
  }, { timers: fakeTimers(), session: {}, createInput: () => fakeInput(log) });
  assert.throws(() => host.mount(dom.$('root')), /no #stage/);
  assert.deepEqual(log, ['shell', 'input']);
  assert.deepEqual(listenerCensus(dom), {});
  assert.equal(host.mounted, null);
}

finish('view_shell_test: ok');
