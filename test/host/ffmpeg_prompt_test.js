'use strict';
// node test/run.js unit --grep ffmpeg_prompt: src/notices/ffmpeg-prompt.js, the "no ffmpeg" prompt when a video opens,
// through the NoticeCoordinator on a fake notification port, clock and store: asked on every open until answered,
// also while an earlier prompt is unanswered (VS Code replaces it; it settles as replaced and stores nothing), waiting
// while the setup or another notice of ours is up, × versus "Don't Show Again", answers per machine (this computer,
// WSL and each remote host), earlier answers, the guards (again after the lookup), the wait for a background lookup,
// and a late "Set up ffmpeg" that finds ffmpeg already set up or meets a disposed coordinator; a "missing" is looked
// for again.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { NoticeCoordinator, SHOWING_BUDGET_MS } = require('../../src/notices/coordinator');
const { FfmpegPrompt, promptText, LOCAL_KEY, HOSTS_KEY, HINT_KEY, SET_UP, NEVER } = require('../../src/notices/ffmpeg-prompt');
const { HostContext } = require('../../src/host-context');
const { FfmpegLocator } = require('../../src/ffmpeg-locator');
const { fakeNoticePort, settle } = require('./fakes/notice-port');

const hostOf = (remoteName, hostname = 'devbox') => new HostContext({ remoteName, platform: 'linux', arch: 'x64', hostname });
const LOCAL_TEXT = "No ffmpeg found on this computer. With it, 4K, HDR, HEVC, AV1 and ProRes play "
  + 'smoothly, on your GPU when available. Set up ffmpeg: optional download (about 77 MB) or one you have.';

/** The outcome as the prompt's result: 'skipped' (not asked), 'found', 'replaced', or what the answer did. */
const result = (o) => {
  if (o.state === 'answered') return o.result;
  if (o.state === 'expired' && o.why === 'ffmpeg found') return 'found';
  return o.state === 'replaced' ? 'replaced' : 'skipped';
};

/** A real locator that finds nothing by itself; its login shell answers when `release` is called. */
function shellLocator(remoteName) {
  let release;
  const shell = new Promise((resolve) => { release = resolve; });
  const pair = { ffmpeg: '/opt/media/bin/ffmpeg', ffprobe: '/opt/media/bin/ffprobe' };
  const host = hostOf(remoteName);
  const locator = new FfmpegLocator({
    host: () => host, env: { HOME: '/home/u' }, uid: 1000,
    fs: {
      stat: async (p) => (p === pair.ffmpeg || p === pair.ffprobe || `${pair.ffmpeg}/`.startsWith(p.replace(/\/?$/, '/'))
        ? { isFile: p === pair.ffmpeg || p === pair.ffprobe, mode: 0o755, uid: 0 } : null),
      realpath: async (p) => p, listDirs: async () => [],
    },
    check: async (ffmpeg) => (ffmpeg === pair.ffmpeg ? { ...pair, version: 'ffmpeg version 8.1' } : null),
    setting: () => '', managed: () => null,
    memory: { get: () => undefined, set: async () => {} },
    loginShell: { find: async () => { await shell; return { kind: 'found', pair }; } },
    log: () => {},
  });
  return { locator, release };
}

function make({ remote, hostname, settings = {}, tools = null, settled, lateTools, store = new Map(), mb = 77 } = {}) {
  const fake = fakeNoticePort();
  const calls = { settled: 0, tools: 0, setUp: 0, refresh: 0 };
  let cached;
  const env = { host: hostOf(remote, hostname), tools };
  const logs = [];
  const current = { trusted: true, decoder: 'auto', transcode: 'auto', ...settings };
  const prompt = new FfmpegPrompt({
    store: { get: (k) => store.get(k), update: async (k, v) => { store.set(k, v); } },
    lookup: {
      get state() { return { kind: cached === undefined ? 'unknown' : cached ? 'found' : 'missing' }; },
      refresh() { calls.refresh++; cached = undefined; },
      settled: async () => {
        calls.settled++;
        if (cached === undefined) cached = (settled ? await settled() : env.tools) ?? null;
        return cached;
      },
      tools: async () => {
        calls.tools++;
        if (cached === undefined) cached = (lateTools ? await lateTools() : env.tools) ?? null;
        return cached;
      },
    },
    host: () => env.host,
    settings: () => current,
    downloadMB: (host) => (host.kind === 'remote' && mb === 'none' ? null : mb),
    setUp: async () => { calls.setUp++; },
    log: (line) => logs.push(line),
    now: () => fake.clock.now(),
  });
  const coordinator = new NoticeCoordinator(fake.port, (line) => logs.push(line), fake.clock);
  const ask = (subject = '') => coordinator.request(prompt.request(subject)).then(result);
  const counts = () => coordinator.snapshot().kinds.ffmpeg ?? { shown: 0, decided: 0 };
  return { prompt, coordinator, ask, counts, calls, logs, store, env, settings: current, ...fake };
}

/** Starts an ask and waits until it shows (or ends). Boxed: an async function returning the ask would wait for it. */
async function opened(t, subject = 'a.mp4') {
  const result = t.ask(subject);
  await settle();
  return { result };
}

const cases = {
  async 'asked on every open: two buttons, the local text, × asks again on the next open'() {
    const t = make();
    let { result: asking } = await opened(t);
    assert.deepStrictEqual([t.shown.length, t.shown[0].text, t.shown[0].labels, t.shown[0].severity],
      [1, LOCAL_TEXT, [SET_UP, NEVER], 'info']);
    assert.match(t.logs[0], /^\[a\.mp4\] ffmpeg prompt: no ffmpeg found on this computer, asking to set it up$/);
    t.shown[0].answer(undefined);
    assert.strictEqual(await asking, 'closed');
    assert.strictEqual(t.store.get(LOCAL_KEY).choice, 'dismissed', 'kept for the setup guide, but suppresses nothing');
    assert.match(t.logs.at(-1), /ffmpeg prompt: closed/);
    ({ result: asking } = await opened(t, 'b.mp4'));
    assert.strictEqual(t.shown.length, 2, 'the next open asks again');
    t.shown[1].answer(undefined);
    await asking;
    assert.deepStrictEqual([t.counts().shown, t.counts().decided], [2, 2]);
    t.coordinator.resetSession();
    assert.deepStrictEqual(t.coordinator.snapshot().kinds, {});
  },

  async 'an unanswered prompt (parked in the notification centre) never silences the next open: shown again'() {
    const t = make();
    const { result: first } = await opened(t);
    await t.advance(SHOWING_BUDGET_MS);
    const { result: second } = await opened(t, 'b.mp4');
    assert.strictEqual(t.shown.length, 2, 'VS Code replaces the identical older one with this one');
    assert.deepStrictEqual([t.shown[1].text, t.shown[1].labels], [t.shown[0].text, t.shown[0].labels],
      'identical: what lets VS Code replace it');
    assert.match(t.logs.at(-1), /^\[b\.mp4\] ffmpeg prompt: no ffmpeg found on this computer, asking to set it up$/);
    assert.strictEqual(t.coordinator.snapshot().showing, 'ffmpeg');
    t.shown[0].answer(undefined);
    assert.strictEqual(await first, 'replaced', 'VS Code closed the older one');
    assert.deepStrictEqual([t.store.size, t.logs.at(-1)], [0, '[a.mp4] ffmpeg prompt: replaced by a newer one'],
      'nothing stored, not "closed"');
    assert.strictEqual(t.coordinator.snapshot().showing, 'ffmpeg', 'the newer prompt is still up');
    t.shown[1].answer(NEVER);
    assert.strictEqual(await second, 'never');
    assert.strictEqual(t.store.get(LOCAL_KEY).choice, 'builtin');
    assert.strictEqual(t.coordinator.snapshot().showing, null);
    assert.deepStrictEqual([t.counts().shown, t.counts().decided], [2, 2]);
  },

  async 'the replaced prompt settling after the newer one was answered loses nothing'() {
    const t = make();
    const { result: first } = await opened(t);
    const { result: second } = await opened(t, 'b.mp4');
    t.shown[1].answer(NEVER);
    await second;
    t.shown[0].answer(undefined);
    assert.strictEqual(await first, 'replaced');
    assert.strictEqual(t.store.get(LOCAL_KEY).choice, 'builtin', '"Don\'t Show Again" stays');
    assert.strictEqual(await t.ask('c.mp4'), 'skipped');
  },

  async 'while the setup or another notice of ours is up: waits, and asks afterwards unless ffmpeg was found meanwhile'() {
    const t = make();
    let hold = t.coordinator.hold('ffmpeg setup', { budgeted: false });
    let { result: asking } = await opened(t);
    assert.deepStrictEqual([t.shown.length, t.calls.settled], [0, 0], 'not even a lookup yet');
    hold.dispose();
    await settle();
    assert.strictEqual(t.shown.length, 1, 'the setup ended without ffmpeg: asked');
    t.shown[0].answer(undefined);
    await asking;

    hold = t.coordinator.hold('ffmpeg setup', { budgeted: false });
    ({ result: asking } = await opened(t, 'b.mp4'));
    t.env.tools = { version: 'ffmpeg version 8.1' };
    hold.dispose();
    assert.strictEqual(await asking, 'found', 'set up meanwhile: nothing asked');
    assert.strictEqual(t.shown.length, 1);
  },

  async 'two tabs opening together while the lookup runs ask once'() {
    let release;
    const t = make({ settled: () => new Promise((resolve) => { release = () => resolve(null); }) });
    const a = t.ask('a.mp4');
    const b = t.ask('b.mp4');
    assert.strictEqual(await b, 'skipped');
    release();
    await settle();
    assert.strictEqual(t.shown.length, 1);
    t.shown[0].answer(undefined);
    assert.strictEqual(await a, 'closed');
  },

  async 'an unanswered prompt holds back our other notices for the budget of focused window only'() {
    const t = make();
    const { result: first } = await opened(t);
    await t.advance(SHOWING_BUDGET_MS - 1000);
    assert.strictEqual(t.coordinator.busy, true);
    t.setFocus(false);
    await t.advance(10 * SHOWING_BUDGET_MS);
    assert.strictEqual(t.coordinator.busy, true, 'time without focus does not count');
    t.setFocus(true);
    await t.advance(1000);
    assert.strictEqual(t.coordinator.busy, false);
    const { result: second } = await opened(t, 'b.mp4');
    assert.strictEqual(t.coordinator.busy, true, 'counted again from the newer prompt');
    t.shown[0].answer(undefined);
    await first;
    t.shown[1].answer(undefined);
    assert.strictEqual(await second, 'closed');
    assert.strictEqual(t.coordinator.busy, false);
  },

  async '"Don\'t Show Again" is kept; "Set up ffmpeg" runs the setup and asks again while none is found'() {
    let t = make();
    let { result: asking } = await opened(t);
    t.shown[0].answer(NEVER);
    assert.strictEqual(await asking, 'never');
    assert.strictEqual(t.store.get(LOCAL_KEY).choice, 'builtin');
    assert.deepStrictEqual([await t.ask('b.mp4'), t.shown.length, t.calls.setUp], ['skipped', 1, 0]);

    t = make();
    ({ result: asking } = await opened(t));
    t.shown[0].answer(SET_UP);
    assert.strictEqual(await asking, 'setUp');
    assert.deepStrictEqual([t.calls.setUp, t.store.get(LOCAL_KEY).choice], [1, 'ffmpeg']);
    ({ result: asking } = await opened(t, 'b.mp4'));
    assert.strictEqual(t.shown.length, 2, 'the setup ended without ffmpeg: asked again');
    t.shown[1].answer(undefined);
    await asking;
  },

  async 'a late "Set up ffmpeg" checks first whether ffmpeg was set up meanwhile'() {
    const t = make();
    const { result: asking } = await opened(t);
    t.env.tools = { version: 'ffmpeg version 8.1' };
    t.shown[0].answer(SET_UP);
    assert.strictEqual(await asking, 'alreadySetUp');
    assert.strictEqual(t.calls.setUp, 0);
    assert.match(t.logs.at(-1), /ffmpeg is set up already/);
  },

  async 'a "missing" is looked for again on the next open: ffmpeg installed outside the extension is found'() {
    const t = make();
    const { result: asking } = await opened(t);
    t.shown[0].answer(undefined);
    await asking;
    t.env.tools = { version: 'ffmpeg version 8.1' };
    assert.strictEqual(await t.ask('b.mp4'), 'found');
    assert.deepStrictEqual([t.shown.length, t.calls.refresh], [1, 1]);
    assert.strictEqual(await t.ask('c.mp4'), 'found');
    assert.strictEqual(t.calls.refresh, 1, 'a found ffmpeg is not looked for again');
  },

  async 'waits for a background lookup: found late, nothing is asked'() {
    let release;
    const t = make({ settled: () => new Promise((resolve) => { release = resolve; }) });
    const asking = t.ask('a.mp4');
    await settle();
    assert.strictEqual(t.shown.length, 0, 'not while the lookup still looks');
    release({ version: 'ffmpeg version 8.1' });
    assert.strictEqual(await asking, 'found');
    assert.strictEqual(t.shown.length, 0);
    assert.strictEqual(t.store.get(LOCAL_KEY).choice, 'had-ffmpeg', 'the setup guide does not open by itself later');
    const kept = make({ tools: { version: '8.1' }, store: new Map([[LOCAL_KEY, { at: 1, choice: 'dismissed' }]]) });
    assert.strictEqual(await kept.ask(), 'found');
    assert.strictEqual(kept.store.get(LOCAL_KEY).choice, 'dismissed', 'an earlier answer stays');
  },

  async 'checked again after the lookup: a setting changed meanwhile wins; the setup started meanwhile goes first'() {
    let release;
    let t = make({ settled: () => new Promise((resolve) => { release = resolve; }) });
    let asking = t.ask('a.mp4');
    await settle();
    t.settings.decoder = 'builtin';
    release(null);
    assert.strictEqual(await asking, 'skipped', 'built-in decoder chosen');
    assert.strictEqual(t.shown.length, 0);

    const looking = new Promise((resolve) => { release = resolve; });
    t = make({ settled: () => looking });
    asking = t.ask('a.mp4');
    await settle();
    const hold = t.coordinator.hold('ffmpeg setup', { budgeted: false });
    release(null);
    await settle();
    assert.strictEqual(t.shown.length, 0, 'not beside the setup list');
    hold.dispose();
    await settle();
    assert.strictEqual(t.shown.length, 1);
    t.shown[0].answer(undefined);
    await asking;
  },

  async 'WSL and Remote-SSH: the login shell answers after tools(), and the prompt waits for it'() {
    for (const remote of ['wsl', 'ssh-remote']) {
      const { locator, release } = shellLocator(remote);
      const t = make({ remote, settled: () => locator.settled() });
      const asking = t.ask();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.strictEqual(locator.state.kind, 'missing', `${remote}: tools() answered before the shell`);
      assert.strictEqual(t.shown.length, 0, `${remote}: nothing asked while the shell still looks`);
      release();
      assert.strictEqual(await asking, 'found', remote);
      assert.deepStrictEqual([locator.state.kind, t.shown.length], ['found', 0]);
      locator.dispose();
    }
  },

  async 'guards: untrusted, built-in decoder only, a remote window with Live transcode off'() {
    for (const [what, over] of [['untrusted', { settings: { trusted: false } }], ['builtin', { settings: { decoder: 'builtin' } }],
      ['remote, transcode off', { remote: 'ssh-remote', settings: { transcode: 'off' } }]]) {
      const t = make(over);
      assert.strictEqual(await t.ask(), 'skipped', what);
      assert.deepStrictEqual([t.shown.length, t.calls.settled], [0, 0], `${what}: no ffmpeg lookup either`);
    }
    const local = make({ settings: { transcode: 'off' } });
    await opened(local);
    assert.strictEqual(local.shown.length, 1, 'Live transcode off does not matter locally');
  },

  async 'answers per machine: this computer, WSL and each remote host each have their own'() {
    const store = new Map();
    let t = make({ remote: 'wsl', store });
    let { result: asking } = await opened(t);
    assert.match(t.shown[0].text, /^No ffmpeg found in WSL\. With it, 4K.* one you have\.$/);
    assert.match(t.logs[0], /no ffmpeg found on WSL, asking/);
    t.shown[0].answer(NEVER);
    await asking;
    assert.strictEqual(await make({ remote: 'wsl', store }).ask(), 'skipped', 'WSL keeps its answer');
    assert.strictEqual(store.get(LOCAL_KEY).choice, 'dismissed', 'kept for the setup guide, but suppresses nothing');
    t = make({ store });
    ({ result: asking } = await opened(t));
    assert.strictEqual(t.shown.length, 1, 'this computer is not silenced by the WSL answer');
    t.shown[0].answer(NEVER);
    await asking;
    assert.strictEqual(await make({ store }).ask(), 'skipped', 'this computer keeps its answer');

    const local = new Map([[LOCAL_KEY, { at: 1, choice: 'builtin' }], [HINT_KEY, { never: true }]]);
    t = make({ remote: 'wsl', store: local });
    ({ result: asking } = await opened(t));
    assert.strictEqual(t.shown.length, 1, 'WSL is not silenced by the answer on this computer');
    t.shown[0].answer(SET_UP);
    await asking;
    assert.strictEqual(local.get(LOCAL_KEY).choice, 'builtin', 'nor does WSL undo it');

    t = make({ remote: 'ssh-remote', hostname: 'alpha', store });
    ({ result: asking } = await opened(t));
    assert.strictEqual(t.shown.length, 1, 'a remote host is not silenced by the local answer');
    t.shown[0].answer(NEVER);
    await asking;
    assert.deepStrictEqual(Object.keys(store.get(HOSTS_KEY)).sort(), ['ssh-remote:alpha', 'wsl:devbox']);
    assert.strictEqual(await make({ remote: 'ssh-remote', hostname: 'alpha', store }).ask(), 'skipped');
    const beta = make({ remote: 'ssh-remote', hostname: 'beta', store });
    ({ result: asking } = await opened(beta));
    assert.strictEqual(beta.shown.length, 1, 'another host still asks');
    beta.shown[0].answer(undefined);
    await asking;
    assert.deepStrictEqual(Object.keys(store.get(HOSTS_KEY)).sort(), ['ssh-remote:alpha', 'wsl:devbox'], 'a remote × stores nothing');
  },

  async 'remote: the host in the text, with and without a download; Set up kept per host, 20 hosts at most'() {
    const store = new Map([[HOSTS_KEY, Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`ssh-remote:h${i}`, { at: i, answer: 'later', never: i < 3 }]))]]);
    let t = make({ remote: 'ssh-remote', store, mb: 135 });
    let { result: asking } = await opened(t);
    assert.strictEqual(t.shown[0].text, "No ffmpeg found on devbox. With it, Live transcode "
      + 'streams 4K, HDR, HEVC, AV1 and ProRes to this window as light H.264. Set up ffmpeg: optional download (about 135 MB) '
      + 'or one already there.');
    t.shown[0].answer(SET_UP);
    await asking;
    const kept = store.get(HOSTS_KEY);
    assert.deepStrictEqual({ ...kept['ssh-remote:devbox'], at: 0 }, { at: 0, answer: 'setup', never: false });
    assert.strictEqual(Object.keys(kept).length, 20);
    assert.ok(['h0', 'h1', 'h2'].every((h) => kept[`ssh-remote:${h}`]), '"Don\'t Show Again" answers are kept first');
    assert.ok(!kept['ssh-remote:h3'], 'then the newest');
    t = make({ remote: 'ssh-remote', mb: 'none' });
    ({ result: asking } = await opened(t));
    assert.match(t.shown[0].text, /Set up ffmpeg: install it or use one already there\.$/);
    t.shown[0].answer(undefined);
    await asking;
  },

  async 'a parked "Set up ffmpeg" after the built-in decoder was chosen is stored and runs no setup'() {
    const t = make();
    const { result: asking } = await opened(t);
    t.settings.decoder = 'builtin';
    t.shown[0].answer(SET_UP);
    assert.strictEqual(await asking, 'skipped');
    assert.strictEqual(t.calls.setUp, 0);
    assert.strictEqual(t.store.get(LOCAL_KEY).choice, 'ffmpeg');
    assert.ok(t.logs.some((l) => l.includes('setUp after it stopped applying (built-in decoder chosen)')), t.logs.join('\n'));
  },

  async 'a later answer never undoes a stored decline: two prompts, one store'() {
    const store = new Map();
    const a = make({ store });
    const { result: first } = await opened(a);
    const { result: second } = await opened(a, 'b.mp4');
    const b = make({ store });
    const { result: other } = await opened(b);
    assert.strictEqual(a.shown.length + b.shown.length, 3, 'a replaced prompt in this window, a newer one, one in another window');
    a.shown[1].answer(NEVER);
    await second;
    a.shown[0].answer(undefined);
    assert.strictEqual(await first, 'replaced');
    assert.strictEqual(store.get(LOCAL_KEY).choice, 'builtin');
    b.shown[0].answer(SET_UP);
    assert.strictEqual(await other, 'setUp', 'the setup still runs');
    assert.strictEqual(store.get(LOCAL_KEY).choice, 'builtin', '"Set up ffmpeg" in another window');
    assert.strictEqual(await make({ store }).ask(), 'skipped');

    const set = new Map([[LOCAL_KEY, { at: 1, choice: 'ffmpeg' }]]);
    const t = make({ store: set });
    const { result: closed } = await opened(t);
    t.shown[0].answer(undefined);
    await closed;
    assert.strictEqual(set.get(LOCAL_KEY).choice, 'ffmpeg', '× only writes "dismissed" when nothing is stored');

    const remote = new Map();
    const r1 = make({ remote: 'ssh-remote', store: remote });
    const r2 = make({ remote: 'ssh-remote', store: remote });
    const { result: r1asking } = await opened(r1);
    const { result: r2asking } = await opened(r2);
    r1.shown[0].answer(NEVER);
    await r1asking;
    r2.shown[0].answer(SET_UP);
    await r2asking;
    assert.strictEqual(remote.get(HOSTS_KEY)['ssh-remote:devbox'].never, true, 'remote: "Set up ffmpeg" keeps the decline for the host');
  },

  async 'earlier answers: "Don\'t Show Again" survives, also the old slow-playback hint\'s; "Not now" does not'() {
    const skip = [
      [undefined, [LOCAL_KEY, { at: 1, choice: 'builtin' }]],
      [undefined, [HINT_KEY, { never: true }]],
      ['wsl', [HOSTS_KEY, { 'wsl:devbox': { at: 1, answer: 'never', never: true } }]],
      ['ssh-remote', [HOSTS_KEY, { 'ssh-remote:devbox': { at: 1, answer: 'never', never: true } }]],
    ];
    for (const [remote, entry] of skip) assert.strictEqual(await make({ remote, store: new Map([entry]) }).ask(), 'skipped', JSON.stringify(entry));
    const ask = [
      [undefined, [LOCAL_KEY, { at: 1, choice: 'later' }]],
      [undefined, [HINT_KEY, { snoozedUntil: 9e15 }]],
      ['ssh-remote', [HINT_KEY, { never: true }]],
      ['wsl', [HINT_KEY, { never: true }]],
      ['wsl', [LOCAL_KEY, { at: 1, choice: 'builtin' }]],
      [undefined, [HOSTS_KEY, { 'wsl:devbox': { at: 1, answer: 'never', never: true } }]],
      ['ssh-remote', [LOCAL_KEY, { at: 1, choice: 'builtin' }]],
      ['ssh-remote', [HOSTS_KEY, { 'ssh-remote:devbox': { at: 1, answer: 'later', never: false } }]],
    ];
    for (const [remote, entry] of ask) {
      const t = make({ remote, store: new Map([entry]) });
      const { result: asking } = await opened(t);
      assert.strictEqual(t.shown.length, 1, JSON.stringify([remote, entry]));
      t.shown[0].answer(undefined);
      await asking;
    }
  },

  async 'the setup guide\'s Skip and the player offer: decline() and declined() per machine'() {
    const store = new Map();
    const wsl = make({ remote: 'wsl', store });
    assert.strictEqual(wsl.prompt.declined(), false);
    await wsl.prompt.decline();
    assert.strictEqual(wsl.prompt.declined(), true);
    assert.strictEqual(make({ store }).prompt.declined(), false, 'this computer is not declined by WSL');
  },

  async 'disposed: an answer after dispose stores and runs nothing'() {
    const t = make();
    const { result: asking } = await opened(t);
    t.coordinator.dispose();
    t.shown[0].answer(SET_UP);
    assert.strictEqual(await asking, 'skipped');
    await settle();
    assert.deepStrictEqual([t.store.size, t.calls.setUp], [0, 0]);
    assert.strictEqual(await t.ask(), 'skipped');
  },

  async 'disposed while the late check runs: "Set up ffmpeg" does not start the setup'() {
    let release;
    const t = make({ lateTools: () => new Promise((resolve) => { release = resolve; }) });
    const { result: asking } = await opened(t);
    t.shown[0].answer(SET_UP);
    await settle();
    t.coordinator.dispose();
    release(null);
    assert.strictEqual(await asking, 'skipped');
    await settle();
    assert.strictEqual(t.calls.setUp, 0);
  },

  'promptText: without a download size locally'() {
    assert.match(promptText(hostOf(undefined), null), /Set up ffmpeg: use one you have\.$/);
  },
};

let complete = false;
process.on('beforeExit', () => {
  if (!complete) { console.error('ffmpeg prompt: a case never settled'); process.exitCode = 1; }
});

(async () => {
  for (const [name, fn] of Object.entries(cases)) {
    try { await fn(); } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
  }
  complete = true;
  finish(`ffmpeg prompt: ${Object.keys(cases).length} cases ok`);
})().catch((e) => { console.error(e); process.exit(1); });
