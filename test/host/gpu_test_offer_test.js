'use strict';
// node test/run.js unit --grep gpu_test_offer: src/notices/gpu-test-offer.js, the GPU test offer, through the
// NoticeCoordinator on a fake port and store: when playback is slow enough, copy and buttons, answers stored, once per
// session, untrusted / remote / GPU decoding off / a running test / a test result / no ffmpeg / "Don't Show Again",
// re-checked before it shows, waiting behind a notice of higher priority, and what each answer does.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { NoticeCoordinator } = require('../../src/notices/coordinator');
const offer = require('../../src/notices/gpu-test-offer');
const { HostContext } = require('../../src/host-context');
const { fakeNoticePort, settle, memoryStore } = require('./fakes/notice-port');

const ffmpeg = { version: '7.0', ffmpeg: '/x/ffmpeg' };

function make({ remote, trusted = true, tools = ffmpeg, gpu = true, probeRecord = false, running = false, store = memoryStore() } = {}) {
  const fake = fakeNoticePort();
  const env = { remote, trusted, gpu, probeRecord, running };
  const calls = { tests: [], toolsCalls: 0, settings: [] };
  const logs = [];
  const spec = new offer.GpuTestOffer({
    store, log: (line) => logs.push(line), now: () => 5,
    host: () => new HostContext({ remoteName: env.remote, platform: 'linux', arch: 'x64', hostname: 'devbox' }),
    trusted: () => env.trusted, gpuDecoding: () => env.gpu, probeRunning: () => env.running,
    settledTools: async () => { calls.toolsCalls++; return tools; },
    hasProbeRecord: () => env.probeRecord,
    runTest: async (t, session) => { calls.tests.push([t, session]); return 'rec'; },
    openSettings: (id) => calls.settings.push(id),
  });
  const coordinator = new NoticeCoordinator(fake.port, (line) => logs.push(line), fake.clock);
  const ask = (session, sample, alive) => coordinator.request(spec.request(session, sample, alive));
  return { ...fake, spec, coordinator, ask, store, calls, logs, env };
}

const sess = { name: 'a.mp4', slowRun: 5 };
const sample = { ratio: 0.4, native: false };

const cases = {
  'slow enough: two slow samples, or one hopeless one'() {
    assert.strictEqual(offer.isSlowEnough(2, 0.7), true);
    assert.strictEqual(offer.isSlowEnough(1, 0.7), false, 'one mild slow sample is a blip');
    assert.strictEqual(offer.isSlowEnough(1, 0.2), true, 'one hopeless sample is enough');
    assert.strictEqual(offer.isSlowEnough(0, 0.2), false);
  },

  'the stored record keeps its shape: label or "dismissed", never only on "Don\'t Show Again"'() {
    assert.deepStrictEqual(offer.recordAnswer(undefined, 'never', 5), { shownAt: 5, answer: "Don't Show Again", never: true });
    assert.deepStrictEqual(offer.recordAnswer(undefined, 'closed', 5), { shownAt: 5, answer: 'dismissed' }, 'asked again next session');
    assert.deepStrictEqual(offer.recordAnswer({ never: true, shownAt: 1 }, 'run', 5), { never: true, shownAt: 5, answer: 'Run test' });
  },

  async '"Run test": its text and buttons, the log line, the test runs and the answer is stored; once per session'() {
    const t = make();
    const asking = t.ask(sess, { ratio: 0.4, native: true });
    await settle();
    assert.deepStrictEqual([t.shown[0].text, t.shown[0].labels, t.shown[0].severity],
      [offer.OFFER_TEXT, ['Run test', 'Not now', "Don't Show Again", 'Settings'], 'info']);
    assert.strictEqual(offer.OFFER_TEXT, 'This video is playing slower than normal. Test ffmpeg on this computer (about 20 seconds) '
      + 'to find the fastest way to play on your GPU?');
    assert.match(t.logs[0], /\[a\.mp4\] native ffmpeg at 0\.40x \(sample 5\), no GPU test yet: offering it/);
    t.shown[0].answer('Run test');
    assert.deepStrictEqual(await asking, { state: 'answered', answer: 'run', result: 'rec' });
    assert.deepStrictEqual(t.calls.tests, [[ffmpeg, sess]]);
    assert.deepStrictEqual(t.store.map.get(offer.OFFER_KEY), { shownAt: 5, answer: 'Run test' });
    assert.match(t.logs.join('\n'), /GPU test offer: Run test/);
    assert.deepStrictEqual(await t.ask(sess, sample), { state: 'dropped', why: 'offered this session' });
    t.spec.resetSession();
    const again = t.ask(sess, sample);
    await settle();
    assert.strictEqual(t.shown.length, 2, 'a new session offers again');
    t.shown[1].answer('Not now');
    await again;
  },

  async '× is "dismissed"; "Don\'t Show Again" is kept; "Settings" opens the setting; none runs the test'() {
    let t = make();
    let asking = t.ask(sess, sample);
    await settle();
    t.shown[0].answer(undefined);
    assert.strictEqual((await asking).result, null);
    assert.strictEqual(t.store.map.get(offer.OFFER_KEY).answer, 'dismissed');
    assert.match(t.logs.join('\n'), /GPU test offer: dismissed/);

    const store = memoryStore();
    t = make({ store });
    asking = t.ask(sess, sample);
    await settle();
    t.shown[0].answer("Don't Show Again");
    await asking;
    assert.strictEqual(store.map.get(offer.OFFER_KEY).never, true);
    assert.deepStrictEqual(await make({ store }).ask(sess, sample), { state: 'dropped', why: 'declined' });

    t = make();
    asking = t.ask(sess, sample);
    await settle();
    t.shown[0].answer('Settings');
    await asking;
    assert.deepStrictEqual(t.calls.settings, ['videoPreviewEnhanced.gpuDecoding']);
    assert.strictEqual(t.calls.tests.length, 0);
  },

  async 'not offered: no ffmpeg, a test result, GPU decoding off, a running test, remote, untrusted, not slow enough'() {
    for (const [what, over, s] of [
      ['no ffmpeg', { tools: null }], ['a test result', { probeRecord: true }], ['GPU decoding off', { gpu: false }],
      ['a running test', { running: true }], ['WSL', { remote: 'wsl' }], ['SSH', { remote: 'ssh-remote' }],
      ['untrusted', { trusted: false }], ['one mild sample', {}, { name: 'b.mp4', slowRun: 1 }],
    ]) {
      const t = make(over);
      const outcome = await t.ask(s || sess, { ratio: 0.7 });
      assert.ok(['dropped', 'expired'].includes(outcome.state), `${what}: ${JSON.stringify(outcome)}`);
      assert.strictEqual(t.shown.length, 0, what);
    }
    const remote = make({ remote: 'ssh-remote' });
    await remote.ask(sess, sample);
    const untrusted = make({ trusted: false });
    await untrusted.ask(sess, sample);
    assert.strictEqual(remote.calls.toolsCalls + untrusted.calls.toolsCalls, 0, 'remote or untrusted: not even an ffmpeg lookup');
  },

  async 'waits behind a notice of higher priority, and is checked again before it shows'() {
    const t = make();
    const problem = {
      name: 'driver', kind: 'nvencDriver', key: 'd', priority: 'problem', reask: 'once',
      eligible: () => true, render: () => ({ severity: 'warning', text: 'driver', actions: [] }), shown() {}, answered: async () => null,
    };
    t.coordinator.request(problem);
    const session = { name: 'a.mp4', slowRun: 3 };
    const asking = t.ask(session, sample);
    await settle();
    assert.deepStrictEqual(t.shown.map((s) => s.text), ['driver']);
    session.slowRun = 0;
    t.shown[0].answer(undefined);
    assert.deepStrictEqual(await asking, { state: 'expired', why: 'not slow enough' }, 'back to real time meanwhile');

    const u = make();
    u.coordinator.request(problem);
    let open = true;
    const closing = u.ask(sess, sample, () => open);
    await settle();
    open = false;
    u.shown[0].answer(undefined);
    assert.deepStrictEqual(await closing, { state: 'expired', why: 'tab closed' });
  },

  async 'a late "Run test" while a test runs, or after one left a result, starts no second one; the answer is stored'() {
    for (const [what, change, why] of [
      ['a running test', (env) => { env.running = true; }, 'the test runs'],
      ['"Re-test ffmpeg" meanwhile', (env) => { env.probeRecord = true; }, 'tested already'],
    ]) {
      const t = make();
      const asking = t.ask(sess, sample);
      await settle();
      change(t.env);
      t.shown[0].answer('Run test');
      assert.strictEqual((await asking).result, null, what);
      assert.strictEqual(t.calls.tests.length, 0, what);
      assert.deepStrictEqual(t.store.map.get(offer.OFFER_KEY), { shownAt: 5, answer: 'Run test' }, what);
      assert.ok(t.logs.some((l) => l.includes(`run after it stopped applying (${why})`)), `${what}: ${t.logs.join('\n')}`);
    }
  },

  async 'the tab closing or a "Don\'t Show Again" in another window after it showed does not cancel a "Run test"'() {
    const t = make();
    let live = true;
    const asking = t.ask(sess, sample, () => live);
    await settle();
    live = false;
    t.shown[0].answer('Run test');
    assert.strictEqual((await asking).result, 'rec');
    assert.strictEqual(t.calls.tests.length, 1);

    const u = make();
    const declined = u.ask(sess, sample);
    await settle();
    await u.store.update(offer.OFFER_KEY, { never: true });
    u.shown[0].answer('Run test');
    assert.strictEqual((await declined).result, 'rec');
    assert.deepStrictEqual(u.store.map.get(offer.OFFER_KEY), { never: true, shownAt: 5, answer: 'Run test' });
  },
};

let complete = false;
process.on('beforeExit', () => {
  if (!complete) { console.error('gpu test offer: a case never settled'); process.exitCode = 1; }
});

(async () => {
  for (const [name, fn] of Object.entries(cases)) {
    try { await fn(); } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
  }
  complete = true;
  finish(`gpu test offer: ${Object.keys(cases).length} cases ok`);
})().catch((e) => { console.error(e); process.exit(1); });
