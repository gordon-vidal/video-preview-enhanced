'use strict';
// media/timefmt.js: the player's size and frame-counter labels (clocks and timecodes: media/session/timeText.ts).
const { finish } = require('../lib/finish');
const assert = require('assert');
const T = require('../../media/timefmt');

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`ok   ${name}`); };

test('fmtSize and the frame counter', () => {
  assert.strictEqual(T.fmtSize(1.5e6), '1.5 MB');
  assert.strictEqual(T.fmtSize(2.345e9), '2.35 GB');
  assert.strictEqual(T.frameText(58, 120), '#59/120', 'the counter is 1-based (step-ms-rounded checks "#59/")');
  assert.strictEqual(T.frameText(0, 0), '#1/?');
});

finish(`${n} passed`);
