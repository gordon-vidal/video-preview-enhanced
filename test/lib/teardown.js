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
 * Snapshot the page now (before the mount). `leftovers()` lists every listener count and the pending timer count
 * that differ from the snapshot, plus {@link heldState}; `assertClean()` asserts that list is empty.
 * @param {FakePage} dom
 * @returns {{ leftovers: () => string[], assertClean: (message?: string) => void }}
 */
function watchTeardown(dom) {
  const listeners = listenerCensus(dom);
  const timers = pendingTimers(dom);
  const leftovers = () => {
    const now = listenerCensus(dom);
    const out = Object.keys({ ...listeners, ...now }).filter((k) => (now[k] || 0) !== (listeners[k] || 0))
      .map((k) => `${k}: ${now[k] || 0} listeners, was ${listeners[k] || 0}`);
    const t = pendingTimers(dom);
    if (t !== timers) out.push(`window: ${t} pending timers, was ${timers}`);
    return [...out, ...heldState(dom)];
  };
  return { leftovers, assertClean: (message = 'the widget left nothing running') => assert.deepEqual(leftovers(), [], message) };
}

module.exports = { watchTeardown };
