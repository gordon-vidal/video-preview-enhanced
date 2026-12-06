// @ts-check
'use strict';
const { finish } = require('../lib/finish');
const assert = require('assert');
const VpeUi = require('../../media/ui-primitives');
const { createDom } = require('./fake-dom');

// 1. SVG helper and shared icon set
{
  const s = VpeUi.svg('<path d="M0 0h24"/>', 16, 2);
  assert.ok(s.includes('width="16" height="16"'));
  assert.ok(s.includes('stroke-width="2"'));
  assert.ok(s.includes('aria-hidden="true"'));
  for (const name of ['split', 'sync', 'spotlight', 'grid', 'swap', 'compare', 'cmpPanel', 'close', 'plus', 'info']) {
    assert.ok(typeof VpeUi.ICONS[name] === 'string' && VpeUi.ICONS[name].startsWith('<svg '), `icon ${name}`);
  }
}

// 2. Shared panel row builders (switchRow, segmentedRow)
{
  const dom = createDom('<div></div>');
  const { doc } = dom;
  const k = {
    el(tag, cls, text) {
      const e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    },
    btn(cls, text, fn, opts = {}) {
      const b = doc.createElement('button');
      b.className = cls;
      if (text) b.textContent = text;
      if (opts.aria) for (const [ak, av] of Object.entries(opts.aria)) b.setAttribute(ak, av);
      b.addEventListener('click', fn);
      return b;
    },
    sw(on) {
      const s = doc.createElement('span');
      s.className = on ? 'switch on' : 'switch';
      return s;
    },
  };

  let toggled = 0;
  const sw = VpeUi.switchRow(k, 'Sync offsets', true, () => toggled++);
  assert.strictEqual(sw.getAttribute('role'), 'switch');
  assert.strictEqual(sw.getAttribute('aria-checked'), 'true');
  sw.click();
  assert.strictEqual(toggled, 1);

  let picked = '';
  const seg = VpeUi.segmentedRow(k, 'Layout', [['spotlight', 'Spotlight'], ['grid', 'Grid']], 'grid', (v) => { picked = v; });
  const chips = seg.querySelectorAll('.chip');
  assert.strictEqual(chips.length, 2);
  assert.strictEqual(chips[0].getAttribute('aria-pressed'), 'false');
  assert.strictEqual(chips[1].getAttribute('aria-pressed'), 'true');
  chips[0].click();
  assert.strictEqual(picked, 'spotlight');
}

finish('ui_primitives: ok');
