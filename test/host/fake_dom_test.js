'use strict';
// The fake DOM's markup parser (test/host/fake-dom.js parseHtml): attributes in every quoting style, and no
// exponential backtracking on attribute soup.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('fake-dom: all tests ran'));
const { createDom, parseHtml } = require('./fake-dom');

test('attributes parse quoted, single-quoted, unquoted and bare', () => {
  const { doc } = createDom('');
  const [el] = parseHtml(doc, `<div a="x y" b='p "q"' c=plain/x d data-k = "v"></div>`);
  assert.deepEqual(['a', 'b', 'c', 'd', 'data-k'].map((k) => el.getAttribute(k)), ['x y', 'p "q"', 'plain/x', '', 'v']);
});

test('attribute soup without a closing > parses in linear time', () => {
  const { doc } = createDom('');
  const soup = `<A !=${'"" !='.repeat(26)}`;
  const t0 = performance.now();
  const nodes = parseHtml(doc, soup);
  const ms = performance.now() - t0;
  assert.equal(nodes.map((n) => n.textContent).join(''), soup.slice(1));
  assert.ok(ms < 250, `parseHtml took ${ms.toFixed(0)} ms on ${soup.length} chars`);
});
