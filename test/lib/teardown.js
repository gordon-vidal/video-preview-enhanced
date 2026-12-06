'use strict';
// Whatever a widget starts ends with it: take a snapshot of a test/host/fake-dom.js page before the mount, then after
// a dispose or abort (best in the middle of a drag, hover or open menu) assert that the page is back where it was.

const assert = require('node:assert/strict');
const { listenerCensus } = require('../host/fake-dom');

const OPEN = '[popover], .popover, [role="menu"], [role="dialog"]';
const HELD = /^(dragging|lifted|panning|[\w-]+-dragging)$/;

/** @typedef {{ doc: any, win: any }} FakePage */

/** Timers set on the fake window and not cleared. @param {FakePage} dom */
const pendingTimers = (dom) => dom.win.timers.filter(Boolean).length;

/**
 * Makes the fake window's animation frames countable (fake-dom's own give 0 and keep nothing). Handles start at 0,
 * as some hosts' do, so a truthiness check on a frame handle shows up as a leftover.
 * @param {FakePage} dom
 * @returns {{ pending: () => number, run: (now?: number) => number }}
 */
function trackFrames(dom) {
  /** @type {Map<number, (now: number) => void>} */
  const frames = new Map();
  let next = 0;
  dom.win.requestAnimationFrame = (fn) => { const id = next++; frames.set(id, fn); return id; };
  dom.win.cancelAnimationFrame = (id) => { frames.delete(id); };
  dom.win.pendingFrames = frames;
  return {
    pending: () => frames.size,
    run: (now = 16) => { const due = [...frames.values()]; frames.clear(); for (const fn of due) fn(now); return due.length; },
  };
}

/** @param {FakePage} dom */
const pendingFrames = (dom) => (dom.win.pendingFrames ? dom.win.pendingFrames.size : 0);

/** @param {any} el */
const name = (el) => (el.id ? `#${el.id}` : `${el.localName}${el.className ? `.${String(el.className).split(' ')[0]}` : ''}`);

/** @param {any} el */
function shown(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentNode) if (n.hidden) return false;
  return el.isConnected;
}

/**
 * What a live widget leaves on the page: elements holding pointer capture, open popovers, menus and dialogs,
 * `aria-expanded="true"`, and drag classes (`dragging`, `lifted`, `panning`, `*-dragging`).
 * @param {FakePage} dom
 * @returns {string[]}
 */
function heldState(dom) {
  /** @type {string[]} */
  const out = [];
  for (const el of dom.doc.querySelectorAll('*')) {
    if (el._captures.size) out.push(`${name(el)} holds pointer capture ${[...el._captures].join(', ')}`);
    if (el.getAttribute('aria-expanded') === 'true') out.push(`${name(el)} aria-expanded="true"`);
    for (const c of (el.getAttribute('class') || '').split(/\s+/)) if (HELD.test(c)) out.push(`${name(el)} .${c}`);
  }
  for (const el of dom.doc.querySelectorAll(OPEN)) if (shown(el)) out.push(`${name(el)} is open`);
  return out;
}

/**
 * Snapshot the page now (before the mount). `leftovers()` lists every listener count and the pending timer and
 * (with {@link trackFrames}) animation frame counts that differ from the snapshot, plus {@link heldState} and what
 * `extra` reports; `assertClean()` asserts that list is empty.
 * @param {FakePage} dom
 * @param {() => string[]} [extra] more leftovers the page cannot see (a virtual clock's pending frames ...)
 * @returns {{ leftovers: () => string[], assertClean: (message?: string) => void }}
 */
function watchTeardown(dom, extra = () => []) {
  const listeners = listenerCensus(dom);
  const timers = pendingTimers(dom);
  const frames = pendingFrames(dom);
  const leftovers = () => {
    const now = listenerCensus(dom);
    const out = Object.keys({ ...listeners, ...now }).filter((k) => (now[k] || 0) !== (listeners[k] || 0))
      .map((k) => `${k}: ${now[k] || 0} listeners, was ${listeners[k] || 0}`);
    const t = pendingTimers(dom);
    if (t !== timers) out.push(`window: ${t} pending timers, was ${timers}`);
    const f = pendingFrames(dom);
    if (f !== frames) out.push(`window: ${f} pending animation frames, was ${frames}`);
    return [...out, ...heldState(dom), ...extra()];
  };
  return { leftovers, assertClean: (message = 'the widget left nothing running') => assert.deepEqual(leftovers(), [], message) };
}

/**
 * @template T
 * @typedef {object} TeardownSubject One fresh fixture: a fake page, and how to make, drive and end one owner on it.
 * @property {FakePage} dom snapshotted before the first mount
 * @property {() => T} mount makes an owner, not yet open or ready
 * @property {(owner: T) => void} dispose
 * @property {(owner: T) => unknown} [open] brings the owner to ready (may return a promise)
 * @property {(owner: T) => (() => unknown) | void} [interact] leaves the owner mid-interaction (a held drag, an
 *   open menu) or with a reply pending; returns what answers that reply late, after the dispose
 * @property {(owner: T) => unknown} [effects] what the owner has done outside itself so far, as plain data
 *   (messages posted, state written): a late answer must not change it
 * @property {(owner: T) => unknown} [works] asserts that a remounted owner works (may return a promise)
 * @property {() => string[]} [extra] leftovers the page cannot see, as for {@link watchTeardown}
 * @property {() => void} [close] ends the fixture (restores globals); runs after each case, also a failed one
 */

/** Lets promise callbacks and macrotask-free async chains run: a late answer gets every chance to act. */
const drain = () => new Promise((resolve) => setImmediate(resolve));

const TEARDOWN_CASES = Object.freeze({
  /** @param {TeardownSubject<any>} s */
  'dispose before open': async (s) => {
    s.dispose(s.mount());
  },
  /** @param {TeardownSubject<any>} s @param {{ assertClean: (m: string) => void }} watch */
  'dispose mid-interaction, then a late answer': async (s, watch) => {
    const owner = s.mount();
    await s.open?.(owner);
    const late = s.interact?.(owner);
    s.dispose(owner);
    watch.assertClean('nothing is left once disposed mid-interaction');
    const before = JSON.stringify(s.effects?.(owner) ?? null);
    if (typeof late === 'function') await late();
    await drain();
    assert.equal(JSON.stringify(s.effects?.(owner) ?? null), before, 'a late answer has no side effect');
  },
  /** @param {TeardownSubject<any>} s */
  'double dispose': async (s) => {
    const owner = s.mount();
    await s.open?.(owner);
    s.dispose(owner);
    const before = JSON.stringify(s.effects?.(owner) ?? null);
    s.dispose(owner);
    assert.equal(JSON.stringify(s.effects?.(owner) ?? null), before, 'a second dispose does nothing');
  },
  /** @param {TeardownSubject<any>} s */
  'remount after dispose': async (s) => {
    const first = s.mount();
    await s.open?.(first);
    s.dispose(first);
    const second = s.mount();
    await s.open?.(second);
    await s.works?.(second);
    s.dispose(second);
  },
});

/**
 * The four standard teardown cases (AGENTS.md, Teardown) against one kind of owner, each on a fresh fixture from
 * `make`: dispose before open, dispose mid-interaction with a reply answered after it, double dispose, and remount
 * after dispose. Each ends with the page back where it was before the first mount.
 * @template T
 * @param {() => TeardownSubject<T> | Promise<TeardownSubject<T>>} make
 * @param {{ only?: string[] }} [options] `only`: a subset of the case names
 * @returns {Promise<string[]>} the cases that ran
 */
async function runTeardownContract(make, { only } = {}) {
  const ran = [];
  for (const [name, run] of Object.entries(TEARDOWN_CASES)) {
    if (only && !only.includes(name)) continue;
    const s = await make();
    try {
      const watch = watchTeardown(s.dom, s.extra);
      try {
        await run(s, watch);
        await drain();
        watch.assertClean('the page is back where it was before the first mount');
      } catch (error) {
        if (error && typeof error === 'object') error.message = `teardown contract, ${name}: ${error.message}`;
        throw error;
      }
    } finally {
      s.close?.();
    }
    ran.push(name);
  }
  return ran;
}

module.exports = { watchTeardown, trackFrames, runTeardownContract, TEARDOWN_CASES: Object.keys(TEARDOWN_CASES) };
