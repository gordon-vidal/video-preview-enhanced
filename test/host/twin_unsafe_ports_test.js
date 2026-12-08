'use strict';
// node test/run.js unit --grep twin_unsafe_ports: the twin server never keeps a port Chromium refuses (ERR_UNSAFE_PORT).
const { finish } = require('../lib/finish');
const assert = require('assert');
const { isUnsafePort, bindSafePort } = require('../twin/unsafe-ports');

for (const p of [6665, 6666, 6667, 6668, 6669, 6697, 6000, 5060, 5061, 10080, 6566, 6679, 1, 22, 4190]) assert.ok(isUnsafePort(p), `${p} is restricted`);
for (const p of [8080, 3000, 10081, 49152, 65535, 6670]) assert.ok(!isUnsafePort(p), `${p} is allowed`);

/** @param {number[]} picks */
const fake = (picks) => {
  const f = { binds: 0, closes: 0, once() {}, listen(_p, _h, cb) { f.binds++; setImmediate(cb); }, close(cb) { f.closes++; cb(); }, address: () => ({ port: picks[f.binds - 1] }) };
  return f;
};

(async () => {
  const a = fake([6669, 6697, 5060, 49200]);
  assert.strictEqual(await bindSafePort(a), 49200);
  assert.deepStrictEqual([a.binds, a.closes], [4, 3], 'each restricted pick is closed and retried');
  const b = fake(new Array(10).fill(6669));
  await assert.rejects(bindSafePort(b, 3), /no browser-safe port/, 'gives up instead of keeping a restricted port');
  finish('twin_unsafe_ports: ok');
})().catch((e) => { console.error(e); process.exit(1); });
