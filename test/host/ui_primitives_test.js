// @ts-check
'use strict';
const { finish } = require('../lib/finish');
const assert = require('assert');
const VpeUi = require('../../media/ui-primitives');

// 1. SVG helper and shared icon set
{
  const s = VpeUi.svg('<path d="M0 0h24"/>', 16, 2);
  assert.ok(s.includes('width="16" height="16"'));
  assert.ok(s.includes('stroke-width="2"'));
  assert.ok(s.includes('aria-hidden="true"'));
  for (const name of ['split', 'sync', 'spotlight', 'grid', 'swap', 'compare', 'cmpPanel', 'close', 'info']) {
    assert.ok(typeof VpeUi.ICONS[name] === 'string' && VpeUi.ICONS[name].startsWith('<svg '), `icon ${name}`);
  }
}

finish('ui_primitives: ok');
