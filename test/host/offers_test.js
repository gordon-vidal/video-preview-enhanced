'use strict';
// node test/run.js unit --grep offers: src/offers.js, the GPU test offer, with fake vscode / globalState / actions (no
// VS Code): copy and buttons, answers stored, once per session, one popup at a time (also while the ffmpeg prompt or
// the setup list is up), untrusted / remote gating, dismissal and "Don't Show Again".
const { finish } = require('../lib/finish');
const assert = require('assert');
const decide = require('../../src/decide');
const { createOffers } = require('../../src/offers');
const { HostContext } = require('../../src/host-context');

function make({ remote, trusted = true, tools = null, config = {}, answers = [], probeRecord = false, probeRunning = false } = {}) {
  const store = new Map();
  const globalState = { get: (k) => store.get(k), update: async (k, v) => { store.set(k, v); } };
  const shown = [];
  const calls = { probeUi: [], toolsCalls: 0, settings: [] };
  const queue = [...answers];
  const gates = [];
  const env = { remote, trusted, hang: false, other: false };
  const vscode = {
    workspace: { get isTrusted() { return env.trusted; } },
    window: {
      showInformationMessage: (...a) => {
        shown.push(a);
        if (env.hang) return new Promise((r) => gates.push(r));
        return Promise.resolve(queue.shift());
      },
    },
  };
  const logs = [];
  const post = [];
  const sessions = new Set([{ native: {}, disposed: false, post: (m) => post.push(['native', m]) },
    { native: null, disposed: false, post: (m) => post.push(['wasm', m]) }, { native: {}, disposed: true, post: (m) => post.push(['gone', m]) }]);
  const offers = createOffers({
    vscode, globalState, log: (m) => logs.push(m), decide,
    settledTools: async () => { calls.toolsCalls++; return tools; },
    config: () => ({ gpuDecoding: true, ...config }),
    probeRecordFor: () => (probeRecord ? { complete: true } : null),
    probeRunning: () => probeRunning,
    machine: async () => ({ gpus: [] }),
    runProbeUi: async (t, hw, o) => { calls.probeUi.push(o); return 'rec'; },
    openSettings: (id) => { calls.settings.push(id); },
    sessions, otherPending: () => env.other,
    host: () => new HostContext({ remoteName: env.remote, platform: 'linux', arch: 'x64', hostname: 'devbox' }),
  });
  return { offers, store, shown, calls, logs, post, env, gates, state: globalState };
}

const sess = { name: 'a.mp4', slowRun: 5 };
const sample = { ratio: 0.4, native: false };

(async () => {
  // ---- GPU test offer ----
  const ffmpeg = { version: '7.0', ffmpeg: '/x/ffmpeg' };
  let t = make({ tools: ffmpeg, answers: [decide.PROBE_OFFER_RUN] });
  const r = await t.offers.maybeOfferProbe(sess, { ratio: 0.4, native: true });
  assert.strictEqual(t.shown[0][0], decide.PROBE_OFFER_TEXT);
  assert.deepStrictEqual(t.shown[0].slice(1), [decide.PROBE_OFFER_RUN, decide.PROBE_OFFER_LATER, decide.PROBE_OFFER_NEVER, 'Settings']);
  assert.match(t.logs[0], /\[a\.mp4\] native ffmpeg at 0\.40x \(sample 5\), no GPU test yet: offering it/);
  assert.strictEqual(r, 'rec');
  assert.deepStrictEqual(t.post, [['native', { type: 'pauseForTest' }]], 'only live native players pause');
  assert.strictEqual(t.calls.probeUi.length, 1);
  assert.strictEqual(t.calls.probeUi[0].userAsked, true);
  assert.strictEqual(t.calls.probeUi[0].reload, sess);
  assert.strictEqual(t.store.get(decide.PROBE_OFFER_KEY).answer, decide.PROBE_OFFER_RUN);
  await t.offers.maybeOfferProbe(sess, sample);
  assert.strictEqual(t.shown.length, 1, 'once per session');

  t = make({ tools: ffmpeg, answers: [undefined] });
  assert.strictEqual(await t.offers.maybeOfferProbe(sess, sample), null);
  assert.strictEqual(t.store.get(decide.PROBE_OFFER_KEY).answer, 'dismissed');
  assert.strictEqual(t.calls.probeUi.length, 0);
  assert.match(t.logs.join('\n'), /GPU test offer: dismissed/);

  t = make({ tools: ffmpeg, answers: [decide.PROBE_OFFER_NEVER] });
  await t.offers.maybeOfferProbe(sess, sample);
  assert.strictEqual(t.store.get(decide.PROBE_OFFER_KEY).never, true);
  assert.strictEqual(t.calls.probeUi.length, 0);

  // Gating: no ffmpeg, a fitting test result, GPU decoding off, a running test, remote, untrusted, earlier "never".
  const gated = [
    {}, { probeRecord: true }, { config: { gpuDecoding: false } }, { probeRunning: true }, { remote: 'wsl' }, { trusted: false },
  ];
  for (const over of gated) {
    t = make({ tools: ffmpeg, answers: [decide.PROBE_OFFER_RUN], ...over });
    if (over === gated[0]) t = make({ tools: null, answers: [decide.PROBE_OFFER_RUN] });
    await t.offers.maybeOfferProbe(sess, sample);
    assert.strictEqual(t.shown.length, 0, JSON.stringify(over));
  }
  t = make({ tools: ffmpeg, answers: [decide.PROBE_OFFER_RUN] });
  t.store.set(decide.PROBE_OFFER_KEY, { never: true });
  await t.offers.maybeOfferProbe(sess, sample);
  assert.strictEqual(t.shown.length, 0);
  // Remote or untrusted: not even an ffmpeg lookup.
  t = make({ tools: ffmpeg, remote: 'ssh-remote' });
  await t.offers.maybeOfferProbe(sess, sample);
  assert.strictEqual(t.calls.toolsCalls, 0);

  // One popup at a time: while the GPU offer shows it is pending; while the ffmpeg prompt or the setup list is up, no offer.
  t = make({ tools: ffmpeg });
  t.env.hang = true;
  const po = t.offers.maybeOfferProbe(sess, sample);
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual([t.offers.popupPending(), t.offers.probeOfferPending()], [true, true]);
  t.env.hang = false; t.gates[0](decide.PROBE_OFFER_LATER); await po;
  assert.strictEqual(t.offers.popupPending(), false);
  t = make({ tools: ffmpeg, answers: [decide.PROBE_OFFER_RUN] });
  t.env.other = true;
  assert.strictEqual(t.offers.popupPending(), true);
  await t.offers.maybeOfferProbe(sess, sample);
  assert.strictEqual(t.shown.length, 0);
  t.env.other = false;
  await t.offers.maybeOfferProbe(sess, sample);
  assert.strictEqual(t.shown.length, 1, 'once the prompt is gone');
  t.offers.reset();

  finish('offers tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
