'use strict';
// node test/run.js unit --grep host_wire_contract: tools/check-host-wire.js (a verify:fast task) on the repository and
// on fixtures. A message src/ posts without a decoder, a decoder for a message src/ never posts, a type missing from
// HostToPageType, two decoders for one type, a post it cannot read and a stale allowlist entry each fail it.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { checkHostWire } = require('../../tools/check-host-wire');
const { verifyTasks } = require('../../tools/verify-fast');

after(() => finish('host wire contract: all tests ran'));

const src = (text, file = 'src/fixture.js') => [{ file, text }];
const run = (o) => checkHostWire({ readFile: () => null, ...o }).problems;

test('the repository: every posted type has one decoder, every decoder a posted type, both match the contract', () => {
  assert.deepEqual(checkHostWire().problems, []);
  assert.ok(verifyTasks().some((t) => t.name === 'check-host-wire'), 'verify:fast runs it');
});

test('fixture: a message src/ posts without a decoder fails', () => {
  const problems = run({
    sources: src("post({ type: 'toast', text: 'x' });\nconst m = { type: 'brandNew' };\nviewer.post(m);"),
    owners: { session: ['toast'] }, contract: ['toast'],
  });
  assert.deepEqual(problems, ["'brandNew' is posted by src/ without a decoder (src/fixture.js:3)"]);
});

test('fixture: a decoder for a message src/ never posts fails, and so does a contract that differs', () => {
  const problems = run({
    sources: src("post({ type: 'toast' });"),
    owners: { session: ['toast'], platform: ['ghost'] }, contract: ['toast', 'ghost', 'listedOnly'],
  });
  assert.deepEqual(problems.sort(), [
    "'ghost' has a decoder (platform) but src/ never posts it",
    "HostToPageType lists 'listedOnly', which no decoder takes",
  ]);
  assert.deepEqual(run({ sources: src("post({ type: 'toast' });"), owners: { session: ['toast'] }, contract: [] }),
    ["'toast' is decoded but not in HostToPageType"]);
});

test('fixture: two decoders for one type, and a post whose type cannot be told, fail', () => {
  const problems = run({
    sources: src("post({ type: 'toast' });\npostAny(build());\npost({ type: kind });"),
    owners: { session: ['toast'], view: ['toast'] }, contract: ['toast'],
  });
  assert.deepEqual(problems, [
    'a post whose message type cannot be told: src/fixture.js:2 postAny(build()) (list it in DYNAMIC with its types)',
    'a post whose message type cannot be told: src/fixture.js:3 post({ type: kind }) (list it in DYNAMIC with its types)',
    "'toast' has two decoders: session and view",
  ]);
});

test('fixture: forwarders, conditionals, casts and named literals resolve; the nd channel is skipped', () => {
  const problems = run({
    sources: [
      ...src([
        'function relay(m) { post(m); post({ ...m, page: 1 }); }',
        "const state = { type: 'sessionState' };",
        'send(/** @type {any} */ (state));',
        "post(ok ? { type: 'status' } : { type: 'error' });",
        'for (const x of queue) post(x);',
      ].join('\n'), 'src/unified-session.js'),
      ...src("this.post({ type: 'seeked' }); this.postRaw({ type: 'ndv' });", 'src/native.js'),
    ],
    owners: { root: ['sessionState'], platform: ['status', 'error'], engine: ['ndv'] },
    contract: ['sessionState', 'status', 'error', 'ndv'],
  });
  assert.deepEqual(problems, []);
});

test('fixture: stale allowlist entries fail', () => {
  const problems = run({
    sources: [...src("post({ type: 'toast' });", 'src/extension.js'), ...src("this.postRaw({ type: 'toast' });", 'src/native.js')],
    owners: { session: ['toast'] }, contract: ['toast'],
  });
  assert.deepEqual(problems, [
    'stale DYNAMIC entry: src/extension.js posts { type: id } 0 times, listed 1',
    'stale ND_CHANNEL entry: src/native.js has no this.post(...) call',
  ]);
  const notFromSrc = checkHostWire({ sources: src("post({ type: 'toast' });"), owners: { session: ['toast'], root: ['open'] },
    contract: ['toast', 'open'], readFile: () => "send({ type: 'other' });" }).problems;
  assert.deepEqual(notFromSrc, ["stale NOT_FROM_SRC entry: test/sim/page.js no longer posts 'open'"]);
});
