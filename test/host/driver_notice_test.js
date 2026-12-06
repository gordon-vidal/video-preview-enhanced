'use strict';
// node test/run.js unit --grep driver_notice: src/notices/driver-notice.js, the notice shown when this ffmpeg's NVENC
// needs a newer NVIDIA driver (maintainer decision 2026-11-27): its text, its buttons in order, what each button
// does, and once per ffmpeg and driver (× included), through the NoticeCoordinator on a fake port and store.
const { finish } = require('../lib/finish');
const assert = require('assert');
const dn = require('../../src/notices/driver-notice');
const { NoticeCoordinator } = require('../../src/notices/coordinator');
const { HostContext } = require('../../src/host-context');
const { fakeNoticePort, settle, memoryStore } = require('./fakes/notice-port');

const notice = { requiredApi: '13.1', foundApi: '13.0', minDriver: '610.00' };

// ---- text: problem, cause, consequence ----
{
  const m = dn.driverNotice({ notice, installedDriver: '581.15' });
  assert.strictEqual(m.text, 'GPU video encoding (NVENC) isn\'t available: this ffmpeg needs NVIDIA driver 610 or newer, '
    + 'and this computer has 581.15. Live transcode encodes on the CPU instead, which is slower, uses more CPU and can stutter at 4K.');
  assert.ok(!/decod/i.test(m.text), 'GPU decoding still works: the text must not say decoding fails');
  assert.strictEqual(m.severity, 'warning');
}
{
  // Installed driver unknown: no "has" clause.
  const m = dn.driverNotice({ notice, installedDriver: null });
  assert.ok(m.text.startsWith('GPU video encoding (NVENC) isn\'t available: this ffmpeg needs NVIDIA driver 610 or newer. Live'), m.text);
}
{
  // Required driver unknown (only the API mismatch line was printed).
  const m = dn.driverNotice({ notice: { requiredApi: '13.1', foundApi: '13.0', minDriver: null }, installedDriver: '581.15' });
  assert.ok(m.text.startsWith('GPU video encoding (NVENC) isn\'t available: this ffmpeg needs a newer NVIDIA driver than '
    + 'this computer\'s 581.15. Live'), m.text);
}
{
  const m = dn.driverNotice({ notice: null });
  assert.ok(m.text.startsWith('GPU video encoding (NVENC) isn\'t available: this ffmpeg needs a newer NVIDIA driver. Live'), m.text);
}
{
  // A minimum with a real fractional part is kept as printed.
  const m = dn.driverNotice({ notice: { minDriver: '570.65' }, installedDriver: '566.36' });
  assert.ok(m.text.includes('NVIDIA driver 570.65 or newer, and this computer has 566.36.'), m.text);
}
{
  // Remote window: names the remote host, whose ffmpeg and driver these are.
  const m = dn.driverNotice({ notice, installedDriver: '581.15', host: 'gpu-box' });
  assert.ok(m.text.startsWith('GPU video encoding (NVENC) isn\'t available on gpu-box: this ffmpeg needs NVIDIA driver 610 '
    + 'or newer, and gpu-box has 581.15.'), m.text);
}
{
  // Another GPU encoder took over: the consequence is not the CPU.
  const m = dn.driverNotice({ notice, installedDriver: '581.15', otherGpuEncoder: true });
  assert.ok(m.text.endsWith('Live transcode uses another GPU encoder instead, which may be slower.'), m.text);
  assert.ok(!/CPU/.test(m.text), m.text);
  assert.strictEqual(m.actions[2].label, 'Keep current encoder');
}

// ---- buttons: matching ffmpeg first (never "Got it"), then driver, then keep the CPU ----
{
  const m = dn.driverNotice({ notice, installedDriver: '581.15' });
  assert.deepStrictEqual(m.actions.map((a) => [a.id, a.label]), [
    ['setup', 'Set up matching ffmpeg'],
    ['driver', 'Update NVIDIA driver'],
    ['keep', 'Keep CPU encoding'],
  ]);
  assert.ok(!m.actions.some((a) => /got it/i.test(a.label)));
}

// ---- what each choice does, and once per ffmpeg and driver ----
function make({ store = memoryStore(), remote } = {}) {
  const fake = fakeNoticePort();
  const current = { tools: { ffmpeg: '/x/ffmpeg', ffprobe: '/x/ffprobe', version: '8.1' } };
  const calls = { setup: [], opened: 0 };
  const logs = [];
  const spec = new dn.DriverNotice({
    store, log: (line) => logs.push(line), now: () => 7,
    host: () => new HostContext({ remoteName: remote, platform: 'linux', arch: 'x64', hostname: 'gpu-box' }),
    setupFfmpeg: async (facts) => { calls.setup.push(facts); },
    currentTools: () => current.tools,
    openDriverPage: async () => { calls.opened++; },
  });
  const coordinator = new NoticeCoordinator(fake.port, (line) => logs.push(line), fake.clock);
  const tools = { ffmpeg: '/x/ffmpeg', version: '8.1' };
  const ask = (driver = '581.15', facts = notice) => coordinator.request(spec.request(tools, facts, driver, false));
  return { ...fake, coordinator, ask, store, calls, logs, current };
}

(async () => {
  {
    const t = make();
    const asking = t.ask();
    await settle();
    assert.deepStrictEqual([t.shown[0].severity, t.shown[0].labels], ['warning', ['Set up matching ffmpeg', 'Update NVIDIA driver', 'Keep CPU encoding']]);
    assert.ok(t.shown[0].text.startsWith('GPU video encoding (NVENC) isn\'t available: this ffmpeg needs NVIDIA driver 610'));
    assert.deepStrictEqual(t.store.map.get(dn.DRIVER_NOTICE_KEY), { '/x/ffmpeg|8.1|581.15': 7 }, 'recorded when it shows');
    assert.match(t.logs[0], /^\[live transcode\] GPU video encoding \(NVENC\) isn't available: .* \(NVENC API 13\.1 vs 13\.0\)$/);
    t.shown[0].answer('Set up matching ffmpeg');
    assert.deepStrictEqual(await asking, { state: 'answered', answer: 'setup', result: 'setup' });
    assert.deepStrictEqual([t.calls.setup, t.calls.opened], [[notice], 0]);
  }
  {
    const t = make();
    const asking = t.ask();
    await settle();
    t.shown[0].answer('Update NVIDIA driver');
    assert.strictEqual((await asking).result, 'driver');
    assert.deepStrictEqual([t.calls.setup.length, t.calls.opened], [0, 1]);
    assert.strictEqual(dn.DRIVER_PAGE, 'https://www.nvidia.com/Download/index.aspx');
  }
  for (const answer of ['Keep CPU encoding', undefined]) {
    const store = memoryStore();
    const t = make({ store });
    const asking = t.ask();
    await settle();
    t.shown[0].answer(answer);
    assert.strictEqual((await asking).result, answer ? 'keep' : null);
    assert.deepStrictEqual([t.calls.setup.length, t.calls.opened], [0, 0]);
    const again = make({ store });
    assert.deepStrictEqual(await again.ask(), { state: 'dropped', why: 'shown for this ffmpeg and driver' },
      `${answer || '×'}: not again for this ffmpeg and driver`);
    const newer = again.ask('600.10');
    await settle();
    assert.strictEqual(again.shown.length, 1, 'another driver: asked again');
    again.shown[0].answer(undefined);
    await newer;
    assert.deepStrictEqual(Object.keys(store.map.get(dn.DRIVER_NOTICE_KEY)).sort(), ['/x/ffmpeg|8.1|581.15', '/x/ffmpeg|8.1|600.10']);
  }
  {
    // While the setup list is open: waits, then shows (it went before every other notice of ours).
    const t = make({ remote: 'ssh-remote' });
    const hold = t.coordinator.hold('ffmpeg setup', { budgeted: false });
    const asking = t.ask();
    const dup = await t.ask();
    assert.deepStrictEqual(dup, { state: 'dropped', why: 'already queued' }, 'every transcode start asks: queued once');
    await settle();
    assert.strictEqual(t.shown.length, 0);
    assert.strictEqual(t.store.map.get(dn.DRIVER_NOTICE_KEY), undefined, 'not recorded before it shows');
    hold.dispose();
    await settle();
    assert.ok(t.shown[0].text.startsWith('GPU video encoding (NVENC) isn\'t available on gpu-box:'), 'remote: names the host');
    t.shown[0].answer(undefined);
    await asking;
  }
  {
    // Queued behind the setup list, which downloaded a matching build: the notice about the old ffmpeg expires.
    for (const [what, next] of [
      ['another ffmpeg', { ffmpeg: '/managed/ffmpeg', ffprobe: '/managed/ffprobe', version: '8.1' }],
      ['another version at the same path', { ffmpeg: '/x/ffmpeg', ffprobe: '/x/ffprobe', version: '8.2' }],
      ['no ffmpeg any more', null],
    ]) {
      const t = make();
      const hold = t.coordinator.hold('ffmpeg setup', { budgeted: false });
      const asking = t.ask();
      await settle();
      t.current.tools = next;
      hold.dispose();
      assert.deepStrictEqual(await asking, { state: 'expired', why: 'ffmpeg changed' }, what);
      assert.strictEqual(t.shown.length, 0, what);
      assert.strictEqual(t.store.map.get(dn.DRIVER_NOTICE_KEY), undefined, `${what}: nothing stored`);
    }
    const searching = make();
    const hold = searching.coordinator.hold('ffmpeg setup', { budgeted: false });
    const asking = searching.ask();
    searching.current.tools = undefined;
    hold.dispose();
    await settle();
    assert.strictEqual(searching.shown.length, 1, 'still looking: no reason to drop it');
    searching.shown[0].answer(undefined);
    await asking;
  }
  {
    // Answered from the notification centre after ffmpeg changed: stored when shown, no setup for the old ffmpeg.
    for (const label of ['Set up matching ffmpeg', 'Update NVIDIA driver']) {
      const t = make();
      const asking = t.ask();
      await settle();
      t.current.tools = { ffmpeg: '/managed/ffmpeg', ffprobe: '/managed/ffprobe', version: '8.1' };
      t.shown[0].answer(label);
      assert.strictEqual((await asking).state, 'answered');
      assert.deepStrictEqual([t.calls.setup.length, t.calls.opened], [0, 0], label);
      assert.ok(t.logs.some((l) => l.includes('after it stopped applying (ffmpeg changed)')), label);
      assert.deepStrictEqual(Object.keys(t.store.map.get(dn.DRIVER_NOTICE_KEY)), ['/x/ffmpeg|8.1|581.15']);
    }
  }
  finish('driver_notice_test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
