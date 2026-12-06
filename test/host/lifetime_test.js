'use strict';
// The shared lifetime (media/session/lifetime.ts): whatever an owner starts through it ends with it, once, newest first,
// and nothing it schedules or awaits runs after the end. Timers are fakes whose first handle is 0.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('lifetime: all tests ran'));
const { Lifetime, DROPPED } = require('../../media/dist/session-core');
const { createDom, listenerCensus } = require('./fake-dom');

/** Timers and frames with handles from 0, as some hosts give: a truthiness check would leak the first one. */
function fakeScheduler() {
  const timers = new Map();
  const frames = new Map();
  let next = 0;
  const cleared = [];
  return {
    timers, frames, cleared,
    setTimeout(fn, ms) { const id = next++; timers.set(id, { fn, ms, repeat: false }); return id; },
    clearTimeout(id) { cleared.push(id); timers.delete(id); },
    setInterval(fn, ms) { const id = next++; timers.set(id, { fn, ms, repeat: true }); return id; },
    clearInterval(id) { cleared.push(id); timers.delete(id); },
    requestAnimationFrame(fn) { const id = next++; frames.set(id, fn); return id; },
    cancelAnimationFrame(id) { cleared.push(id); frames.delete(id); },
    fire(id) { const t = timers.get(id); if (!t.repeat) timers.delete(id); t.fn(); },
    frame(now) { const all = [...frames]; frames.clear(); for (const [, fn] of all) fn(now); },
  };
}

test('ending is idempotent: cleanups run once, and a second end throws nothing', () => {
  const life = new Lifetime(fakeScheduler());
  let runs = 0;
  life.onEnd(() => { runs++; throw new Error('once'); });
  assert.throws(() => life.end(), /once/);
  life.end();
  life.dispose();
  assert.equal(runs, 1);
});

test('the lifetime is ended, and its signal aborted, before any cleanup or abort listener runs', () => {
  const life = new Lifetime(fakeScheduler());
  const seen = [];
  life.signal.addEventListener('abort', () => seen.push(['abort', life.ended]));
  life.onEnd(() => seen.push(['cleanup', life.ended, life.signal.aborted]));
  life.end();
  assert.deepEqual(seen, [['abort', true], ['cleanup', true, true]]);
});

test('cleanups run newest first; a throwing one does not stop the rest, and all errors come after', () => {
  const life = new Lifetime(fakeScheduler());
  const order = [];
  life.onEnd(() => order.push(1));
  life.onEnd(() => { order.push(2); throw new Error('two'); });
  life.onEnd(() => order.push(3));
  assert.throws(() => life.end(), (e) => e.message === 'two' && order.join() === '3,2,1');

  const many = new Lifetime(fakeScheduler());
  many.onEnd(() => { throw new Error('a'); });
  many.onEnd(() => { throw new Error('b'); });
  assert.throws(() => many.end(), (e) => e instanceof AggregateError && e.errors.map((x) => x.message).join() === 'b,a');
});

test('a cleanup cancelled before it ran does not run; one cancelled from inside the end is skipped', () => {
  const life = new Lifetime(fakeScheduler());
  const order = [];
  const off = life.onEnd(() => order.push('off'));
  off();
  let later = () => {};
  life.onEnd(() => order.push('first'));
  later = life.onEnd(() => order.push('cancelled by the next'));
  life.onEnd(() => { order.push('newest'); later(); });
  life.end();
  assert.deepEqual(order, ['newest', 'first']);
});

test('on an ended lifetime: a cleanup runs at once, and nothing is bound, scheduled or awaited', async () => {
  const timers = fakeScheduler();
  const life = new Lifetime(timers);
  life.end();
  let ran = 0;
  life.onEnd(() => ran++);
  assert.equal(ran, 1);
  const dom = createDom('<button id="b"></button>');
  life.listen(dom.$('b'), 'click', () => ran++);
  assert.deepEqual(listenerCensus(dom), {});
  life.timeout(() => ran++, 5);
  life.interval(() => ran++, 5);
  life.raf(() => ran++);
  assert.equal(timers.timers.size + timers.frames.size, 0, 'nothing scheduled');
  assert.equal(await life.guard(Promise.resolve(7)), DROPPED);
  assert.equal(await life.guard(Promise.reject(new Error('late'))), DROPPED, 'a late failure is dropped too');
  assert.equal(life.child().ended, true);
  assert.equal(life.signal.aborted, true, 'a signal first asked for after the end is aborted');
});

test('a handle of 0 is cancelled: by its cancel, and by the end', () => {
  const timers = fakeScheduler();
  const life = new Lifetime(timers);
  const fired = [];
  const cancel = life.timeout(() => fired.push('zero'), 10);
  assert.equal(timers.timers.has(0), true, 'the first handle is 0');
  cancel();
  cancel();
  assert.deepEqual(timers.cleared, [0], 'cleared once');
  life.timeout(() => fired.push('t'), 10);
  life.interval(() => fired.push('i'), 10);
  life.raf(() => fired.push('f'));
  life.end();
  assert.deepEqual(timers.cleared.sort(), [0, 1, 2, 3]);
  assert.equal(timers.timers.size + timers.frames.size, 0);
  assert.deepEqual(fired, []);
});

test('timers fire through the scheduler; a fired timeout is not cleared again, an interval repeats', () => {
  const timers = fakeScheduler();
  const life = new Lifetime(timers);
  const fired = [];
  life.timeout(() => fired.push('t'), 10);
  const stop = life.interval(() => fired.push('i'), 20);
  timers.fire(0);
  timers.fire(1);
  timers.fire(1);
  stop();
  life.end();
  assert.deepEqual(fired, ['t', 'i', 'i']);
  assert.deepEqual(timers.cleared, [1], 'only the interval is cleared');
});

test('raf passes the frame time; a scheduler that still fires a cancelled callback runs nothing', () => {
  const timers = fakeScheduler();
  const life = new Lifetime(timers);
  const seen = [];
  life.raf((now) => seen.push(now));
  timers.frame(16.5);
  assert.deepEqual(seen, [16.5]);
  const leaky = { ...timers, clearTimeout() {}, cancelAnimationFrame() {} };
  const other = new Lifetime(leaky);
  other.timeout(() => seen.push('late timer'), 1);
  other.raf(() => seen.push('late frame'));
  const due = [...timers.timers.values()].map((t) => t.fn);
  other.end();
  for (const fn of due) fn();
  timers.frame(33);
  assert.deepEqual(seen, [16.5]);
});

test('without requestAnimationFrame, raf falls back to a timeout', () => {
  const { setTimeout, clearTimeout, timers, fire } = fakeScheduler();
  const life = new Lifetime({ setTimeout, clearTimeout });
  const seen = [];
  life.raf((now) => seen.push(typeof now));
  fire([...timers.keys()][0]);
  assert.deepEqual(seen, ['number']);
});

test('without setInterval, interval re-arms a timeout and stops with its cancel', () => {
  const s = fakeScheduler();
  const life = new Lifetime({ setTimeout: s.setTimeout, clearTimeout: s.clearTimeout });
  let n = 0;
  const stop = life.interval(() => n++, 5);
  s.fire([...s.timers.keys()][0]);
  s.fire([...s.timers.keys()][0]);
  stop();
  assert.equal(n, 2);
  assert.equal(s.timers.size, 0);
});

test('guard: the value while live; DROPPED once ended, at once, even if the promise never settles', async () => {
  const life = new Lifetime(fakeScheduler());
  assert.deepEqual(await life.guard(Promise.resolve(3)), { dropped: false, value: 3 });
  await assert.rejects(life.guard(Promise.reject(new Error('live failure'))), /live failure/);
  let answer = () => {};
  const late = life.guard(new Promise((resolve) => { answer = resolve; }));
  const never = life.guard(new Promise(() => {}));
  life.end();
  answer(9);
  assert.equal(await late, DROPPED);
  assert.equal(await never, DROPPED);
});

test('guard does not keep a cleanup per settled promise', async () => {
  const life = new Lifetime(fakeScheduler());
  for (let i = 0; i < 50; i++) await life.guard(Promise.resolve(i));
  const order = [];
  life.onEnd(() => order.push('only'));
  life.end();
  assert.deepEqual(order, ['only']);
});

test('listen: bound until the end or its cancel; a capture flag and an outer signal are honoured', () => {
  const dom = createDom('<button id="b"></button>');
  const life = new Lifetime(fakeScheduler());
  const heard = [];
  const off = life.listen(dom.$('b'), 'click', () => heard.push('cancelled'));
  life.listen(dom.win, 'resize', () => heard.push('capture'), true);
  const outer = new AbortController();
  life.listen(dom.$('b'), 'click', () => heard.push('outer'), { signal: outer.signal });
  life.listen(dom.$('b'), 'click', () => heard.push('kept'));
  off();
  dom.$('b').click();
  outer.abort();
  dom.$('b').click();
  dom.win.fire('resize', {});
  assert.deepEqual(heard, ['outer', 'kept', 'kept', 'capture']);
  life.end();
  assert.deepEqual(listenerCensus(dom), {});
  const aborted = new AbortController();
  aborted.abort();
  const fresh = new Lifetime(fakeScheduler());
  fresh.listen(dom.$('b'), 'click', () => {}, { signal: aborted.signal });
  assert.deepEqual(listenerCensus(dom), {}, 'an aborted outer signal binds nothing');
});

test('child: ends with its parent, or alone without touching the parent; ended by the parent it stays ended', () => {
  const timers = fakeScheduler();
  const parent = new Lifetime(timers);
  const order = [];
  const alone = parent.child();
  alone.onEnd(() => order.push('alone'));
  alone.end();
  assert.equal(parent.ended, false);
  const child = parent.child();
  child.onEnd(() => order.push('child'));
  parent.onEnd(() => order.push('parent'));
  parent.end();
  assert.deepEqual(order, ['alone', 'parent', 'child']);
  assert.equal(child.ended, true);
  child.end();
  child.timeout(() => order.push('revived'), 1);
  child.onEnd(() => order.push('late'));
  assert.equal(timers.timers.size, 0, 'a child ended by its parent schedules nothing');
  assert.deepEqual(order, ['alone', 'parent', 'child', 'late']);
});

test('a child ended alone leaves no cleanup on its parent', () => {
  const parent = new Lifetime(fakeScheduler());
  for (let i = 0; i < 20; i++) parent.child().end();
  const order = [];
  parent.onEnd(() => order.push('only'));
  parent.end();
  assert.deepEqual(order, ['only']);
});

test('a reentrant end from inside a cleanup or an abort listener is safe; later cleanups still run', () => {
  const life = new Lifetime(fakeScheduler());
  const order = [];
  life.onEnd(() => order.push('oldest'));
  life.onEnd(() => { life.end(); order.push('reentered'); });
  life.signal.addEventListener('abort', () => life.end());
  life.end();
  assert.deepEqual(order, ['reentered', 'oldest']);
});

test('a cleanup that registers another (a parent ending a child) gets it run at once', () => {
  const life = new Lifetime(fakeScheduler());
  const order = [];
  life.onEnd(() => { order.push('parent'); life.onEnd(() => order.push('child')); });
  life.end();
  assert.deepEqual(order, ['parent', 'child']);
});

test('until: ends when the signal aborts, and stops listening to it once ended on its own', () => {
  const outer = new AbortController();
  const life = Lifetime.until(outer.signal, fakeScheduler());
  outer.abort();
  assert.equal(life.ended, true);
  const done = new AbortController();
  done.abort();
  assert.equal(Lifetime.until(done.signal).ended, true);
  const kept = new AbortController();
  let removed = 0;
  const spy = {
    aborted: false,
    addEventListener: (type, fn, o) => { kept.signal.addEventListener(type, fn, o); o.signal.addEventListener('abort', () => removed++); },
    removeEventListener() {},
  };
  Lifetime.until(spy).end();
  assert.equal(removed, 1, 'its abort listener goes with it');
});

test('a scheduler that throws leaves no cleanup behind', () => {
  const life = new Lifetime({ setTimeout() { throw new Error('no timers'); }, clearTimeout() { throw new Error('cleared'); } });
  assert.throws(() => life.timeout(() => {}, 1), /no timers/);
  life.end();
});
