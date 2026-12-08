'use strict';
// node test/run.js unit --grep host_wire_contract: tools/check-host-wire.js (a verify:fast task) on the repository and
// on fixtures. A message src/ posts without a decoder, a decoder for a message src/ never posts, a type missing from
// HostToPageType, two decoders for one type, a post it cannot read and a stale allowlist entry each fail it, at any depth
// of src/ts/ (each source once, never its generated copy). Then the
// host's own wire boundary (src/ts/host-wire.ts): page messages read through the shared schemas with structured
// problems, the real extension posts only messages the page reads whole, and page drift is logged once.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { checkHostWire, srcSources } = require('../../tools/check-host-wire');
const { BANNER } = require('../../tools/host-js');
const { verifyTasks } = require('../../tools/verify-fast');
const { readPageMessage, checkHostMessage, describeWireProblem, WireProblemLog } = require('../../src/host-wire');
const { createUnifiedSession } = require('../../src/unified-session');
const { load } = require('./mock_vscode');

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
        'send(state as any);',
        "post(ok ? { type: 'status' } : { type: 'error' });",
        'for (const x of queue) post(x);',
      ].join('\n'), 'src/ts/unified-session.ts'),
      ...src("this.post({ type: 'seeked' }); this.postRaw({ type: 'ndv' });", 'src/ts/decode/native/native-decoder.ts'),
    ],
    owners: { root: ['sessionState'], platform: ['status', 'error'], engine: ['ndv'] },
    contract: ['sessionState', 'status', 'error', 'ndv'],
  });
  assert.deepEqual(problems, []);
});

test('fixture: a nested TypeScript sender in a domain folder is read like any other', () => {
  const problems = run({
    sources: src("export function show(p: Panel): void {\n  p.post({ type: 'brandNew', at: 1 } satisfies Msg);\n}", 'src/ts/viewer/tile.ts'),
    owners: { session: [] }, contract: [],
  });
  assert.deepEqual(problems, ["'brandNew' is posted by src/ without a decoder (src/ts/viewer/tile.ts:2)"]);
});

test('srcSources: every logical source once at any depth, never a generated copy or a declaration', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-host-wire-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  try {
    write('src/hand.js', "post({ type: 'toast' });\n");
    write('src/sub/hand.js', "post({ type: 'toast' });\n");
    write('src/ts/decide.ts', "export const f = (p: P) => p.post({ type: 'toast' });\n");
    write('src/decide.js', `${BANNER}\npost({ type: 'toast' });\n`);
    write('src/ts/decode/bad.ts', "export const g = (p: P) => p.post({ type: 'nestedNew' });\n");
    write('src/decode/bad.js', `${BANNER}\npost({ type: 'nestedNew' });\n`);
    write('src/ts/types.d.ts', 'export declare function post(m: unknown): void;\n');
    const sources = srcSources(root);
    assert.deepEqual(sources.map((s) => s.file), ['src/hand.js', 'src/sub/hand.js', 'src/ts/decide.ts', 'src/ts/decode/bad.ts']);
    const { problems, posted } = checkHostWire({ sources, owners: { session: ['toast'] }, contract: ['toast'], hideTypes: [], readFile: () => null });
    assert.deepEqual(problems, ["'nestedNew' is posted by src/ without a decoder (src/ts/decode/bad.ts:1)"]);
    assert.equal(posted.get('toast').length, 3, 'a generated copy is not a second sender');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fixture: stale allowlist entries fail', () => {
  const problems = run({
    sources: [...src("post({ type: 'toast' });", 'src/ts/activation/viewer-deps.ts'), ...src("this.postRaw({ type: 'toast' });", 'src/ts/decode/native/native-decoder.ts')],
    owners: { session: ['toast'] }, contract: ['toast'],
  });
  assert.deepEqual(problems, [
    'stale DYNAMIC entry: src/ts/activation/viewer-deps.ts posts { type: id } 0 times, listed 1',
    'stale ND_CHANNEL entry: src/ts/decode/native/native-decoder.ts has no this.post(...) call',
  ]);
  const notFromSrc = checkHostWire({ sources: src("post({ type: 'toast' });"), owners: { session: ['toast'], root: ['open'] },
    contract: ['toast', 'open'], readFile: () => "send({ type: 'other' });" }).problems;
  assert.deepEqual(notFromSrc, ["stale NOT_FROM_SRC entry: test/sim/page.js no longer posts 'open'"]);
});

test('host wire: a page message reads through the shared schemas, or says why not', () => {
  assert.deepEqual(readPageMessage({ type: 'pos', clipId: 'a', t: 1.5 }), { ok: true, message: { type: 'pos', clipId: 'a', t: 1.5 }, problem: null });
  assert.deepEqual(readPageMessage('ready').problem, { direction: 'pageToHost', type: null, fault: 'notAMessage', issues: [] });
  assert.deepEqual(readPageMessage({ type: 'brandNew' }).problem, { direction: 'pageToHost', type: 'brandNew', fault: 'unknownType', issues: [] });
  assert.equal(readPageMessage({ type: 'brandNew' }).message, null);

  const drift = readPageMessage({ type: 'pos', clipId: 'a', t: 'soon', d: null, __proto__: { d: 2 } });
  assert.deepEqual(drift.message, { type: 'pos', clipId: 'a' }, 'the handler still gets the fields that read');
  assert.deepEqual(drift.problem, {
    direction: 'pageToHost', type: 'pos', fault: 'droppedFields', issues: [{ path: 't', message: 'dropped (a string)' }],
  }, 'null and inherited fields are unset, not dropped; the value itself is never quoted');
  assert.equal(describeWireProblem(drift.problem), "wire pageToHost 'pos' droppedFields: t: dropped (a string)");

  const hostile = { type: 'pos' };
  Object.defineProperty(hostile, 't', { enumerable: true, get() { throw new Error('boom'); } });
  const refused = readPageMessage(hostile);
  assert.equal(refused.ok, false);
  assert.equal(refused.problem.fault, 'malformed');
  assert.deepEqual(refused.problem.issues, [{ path: '', message: 'the schema threw: boom' }]);
});

test('host wire: a host message is checked as the page reads it; the port envelope is not a dropped field', () => {
  assert.deepEqual(checkHostMessage({ type: 'toast', text: 'hi', page: 3 }).problem, null);
  assert.deepEqual(checkHostMessage({ type: 'toast', text: 'hi', colour: 'red' }).problem.issues,
    [{ path: 'colour', message: 'dropped (a string)' }], 'a field the schema lacks never reaches the page');
  assert.equal(checkHostMessage({ type: 'readBlock' }).problem.fault, 'unknownType', 'a page-to-host type is not a host message');
});

test('host wire: the session reports drift and still routes; the log says each kind once', async () => {
  const problems = [];
  const copied = [];
  const s = createUnifiedSession({
    initialClip: { id: 'a', label: 'a' }, onWireProblem: (p) => problems.push(p), onCopyText: (text) => copied.push(text),
  });
  await s.onMessage({ type: 'copyText', text: 'hi', page: 'one' });
  await s.onMessage({ type: 'brandNew' });
  assert.deepEqual(copied, ['hi']);
  assert.deepEqual(problems.map(describeWireProblem), ["wire pageToHost 'copyText' droppedFields: page: dropped (a string)"],
    'an unknown type is not drift: the page posts types other host parts read');

  const lines = [];
  const log = new WireProblemLog((line) => lines.push(line));
  for (const p of [...problems, ...problems, readPageMessage({ type: 'pos', t: 'x' }).problem]) log.report(p);
  assert.equal(lines.length, 2);
});

test('host wire: the real extension posts only messages the page reads whole, and logs page drift once', async () => {
  const channels = [];
  const m = load({
    setup: (vscode) => {
      const make = vscode.window.createOutputChannel;
      vscode.window.createOutputChannel = (...a) => { const c = make(...a); channels.push(c); return c; };
    },
  });
  try {
    const h = m.open(path.join(__dirname, '..', 'media', 'h264_8_1080p.mp4'));
    await h.shown;
    await h.send({ type: 'ready' });
    await h.until((posted) => posted.some((x) => x.type === 'sessionState'));
    await h.send({ type: 'readBlock', pos: 0, len: 16 });
    await h.until((posted) => posted.some((x) => x.type === 'block'));
    for (const t of ['soon', 'later']) await h.send({ type: 'pos', t });
    const problems = h.posted.map((x) => checkHostMessage(x).problem).filter(Boolean);
    assert.deepEqual(problems.map(describeWireProblem), []);
    const wireLines = channels.flatMap((c) => c.lines).filter((l) => / wire /.test(l));
    assert.equal(wireLines.length, 1, wireLines.join('\n'));
    assert.match(wireLines[0], /wire pageToHost 'pos' droppedFields: t: dropped \(a string\)$/);
    h.panel.dispose();
  } finally {
    m.dispose();
    await m.ext.deactivate();
  }
});
