'use strict';
// node test/run.js unit --grep wire_schema: the wire schemas (media/wire/) as the host side uses them. check-host-wire
// takes its contract and notice types from them; the host reads page messages through them and drops malformed ones.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { checkHostWire, wireSchemas } = require('../../tools/check-host-wire');
const Wire = require('../../media/dist/wire-core');
const Session = require('../../media/dist/session-core');

after(() => finish('wire schema: all tests ran'));

const src = (text, file = 'src/fixture.js') => [{ file, text }];
const HIDE = ['hideReducedResNotice', 'hideSlowPlaybackNotice'];
const run = (o) => checkHostWire({ readFile: () => null, hideTypes: HIDE, ...o }).problems;

test('the repository: check-host-wire reads its contract and hide-notice types from the schemas', () => {
  const { contract, hideTypes } = wireSchemas();
  assert.deepEqual(contract, [...Wire.HOST_TO_PAGE_TYPES]);
  assert.deepEqual(hideTypes, [...Wire.HIDE_NOTICE_TYPES]);
  for (const t of hideTypes) assert.ok(contract.includes(t), `${t} has a schema`);
  assert.equal(Wire.MAX_WIRE_CLIPS, Session.MAX_VIDEOS_LIMIT, 'the clip cap is the Compare tile limit');
});

test('fixture: a newly posted type without a schema fails, with or without a decoder', () => {
  const posts = "post({ type: 'toast' });\npost({ type: 'brandNew' });";
  assert.deepEqual(run({ sources: src(posts), owners: { session: ['toast', 'brandNew'] }, contract: ['toast'] }),
    ["'brandNew' is decoded but not in HostToPageType"]);
  assert.deepEqual(run({ sources: src(posts), owners: { session: ['toast'] }, contract: ['toast'] }),
    ["'brandNew' is posted by src/ without a decoder (src/fixture.js:2)"]);
});

test('fixture: a schema no sender posts fails, with or without a decoder', () => {
  const sources = src("post({ type: 'toast' });");
  assert.deepEqual(run({ sources, owners: { session: ['toast', 'orphan'] }, contract: ['toast', 'orphan'] }),
    ["'orphan' has a decoder (session) but src/ never posts it"]);
  assert.deepEqual(run({ sources, owners: { session: ['toast'] }, contract: ['toast', 'orphan'] }),
    ["HostToPageType lists 'orphan', which no decoder takes"]);
});

const extension = (table) => src([
  `const NOTICE_KEYS = ${table};`,
  'function hideNotice(id) { if (id in NOTICE_KEYS) post({ type: id }); }',
].join('\n'), 'src/ts/activation/viewer-deps.ts');
const viewer = (table) => src([
  `const NOTICES = ${table};`,
  'function a(id) { post({ type: id }); }',
  'function b(id) { post({ type: id }); }',
].join('\n'), 'src/ts/viewer/viewer-prefs.ts');
const hideOwners = { platform: HIDE };

test('fixture: the notice tables name exactly the hide-notice schemas; a notice post takes its types from them', () => {
  const ok = { owners: hideOwners, contract: HIDE };
  assert.deepEqual(run({ ...ok, sources: [
    ...extension("{ hideSlowPlaybackNotice: 'a', hideReducedResNotice: 'b' }"), ...viewer('HIDE_NOTICE_TYPES'),
  ] }), []);
  assert.deepEqual(run({ ...ok, sources: extension("{ hideSlowPlaybackNotice: 'a', hideBrandNew: 'b' }") }), [
    "src/ts/activation/viewer-deps.ts NOTICE_KEYS lacks 'hideReducedResNotice', a hide-notice type in the schemas",
    "src/ts/activation/viewer-deps.ts NOTICE_KEYS has 'hideBrandNew', which no hide-notice schema names",
    "'hideBrandNew' is posted by src/ without a decoder (src/ts/activation/viewer-deps.ts:2)",
    "'hideReducedResNotice' has a decoder (platform) but src/ never posts it",
  ]);
  assert.deepEqual(run({ ...ok, sources: [...extension("{ hideSlowPlaybackNotice: 'a', hideReducedResNotice: 'b' }"),
    ...viewer("['hideSlowPlaybackNotice']")] }), [
    'src/ts/viewer/viewer-prefs.ts has no notice table NOTICES (an object literal or HIDE_NOTICE_TYPES) for { type: id }',
  ]);
});

test('fixture: a hide-notice schema with no table entry and no other sender fails', () => {
  const problems = run({
    sources: viewer('HIDE_NOTICE_TYPES'), owners: { platform: [...HIDE, 'hideNewNotice'] },
    contract: [...HIDE, 'hideNewNotice'], hideTypes: [...HIDE, 'hideNewNotice'],
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(run({
    sources: extension("{ hideSlowPlaybackNotice: 'a', hideReducedResNotice: 'b' }"),
    owners: { platform: [...HIDE, 'hideNewNotice'] }, contract: [...HIDE, 'hideNewNotice'], hideTypes: [...HIDE, 'hideNewNotice'],
  }), [
    "src/ts/activation/viewer-deps.ts NOTICE_KEYS lacks 'hideNewNotice', a hide-notice type in the schemas",
    "'hideNewNotice' has a decoder (platform) but src/ never posts it",
  ]);
});

test('page -> host: a message is read by its schema; unknown types and malformed ones are null, never thrown', () => {
  assert.deepEqual(Wire.readPageToHost({ type: 'pos', clipId: 'a', t: 1.5, d: 9, extra: 'kept' }),
    { type: 'pos', clipId: 'a', t: 1.5, d: 9, extra: 'kept' });
  assert.deepEqual(Wire.readPageToHost({ type: 'pos', t: Number.NaN, d: '9', clipId: 7 }), { type: 'pos' });
  for (const bad of [null, undefined, 5, 'pos', [], { type: 'brandNew' }, { type: 5 }, Object.create({ type: 'pos' })]) {
    assert.equal(Wire.readPageToHost(bad), null, String(bad));
  }
  const hostile = new Proxy({ type: 'pos' }, { ownKeys() { throw new Error('boom'); } });
  assert.doesNotThrow(() => Wire.readPageToHost(hostile));
  assert.equal(Wire.readPageToHost(hostile), null);
});

test('page -> host: inherited and prototype keys never reach the handler', () => {
  const proto = { t: 3 };
  const m = Object.assign(Object.create(proto), { type: 'pos' });
  assert.deepEqual(Wire.readPageToHost(m), { type: 'pos' });
  const polluted = JSON.parse('{"type":"neighbour","d":1,"__proto__":{"auto":true},"rail":{"__proto__":{"x":1},"y":2}}');
  const read = Wire.readPageToHost(polluted);
  assert.equal(read.auto, undefined);
  assert.equal(Object.getPrototypeOf(read), Object.prototype);
  assert.deepEqual(read.rail, { y: 2 });
  assert.equal({}.x, undefined);
  assert.deepEqual(Wire.readPageToHost({ type: 'frames', indices: [0, 2, -1, 1.5, '3', 4] }),
    { type: 'frames', indices: [0, 2, 4] });
});

test('page -> host: a type lookup takes only the own keys of the schema maps', () => {
  for (const t of Wire.PAGE_TO_HOST_TYPES) assert.ok(Wire.isPageToHostType(t));
  assert.equal(Wire.isPageToHostType('toString'), false);
  assert.equal(Wire.isHostToPageType('constructor'), false);
});
