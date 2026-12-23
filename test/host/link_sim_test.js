'use strict';
// node test/run.js unit --grep link_sim: the Live transcode ladder (src/stream-adapt.js, media/engine.js's use of it)
// reacting to the SSH / flaky-link simulator (src/link-sim.js) on a virtual clock. The simulator's own rules are in
// test/vitest/link-sim.test.ts.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { parseLinkSpec, createLinkSimulator } = require('../../src/link-sim');
const { LinkAdaptController, LINK_TIERS } = require('../../src/stream-adapt');
const { RemoteStream } = require('../../src/remotestream');
const { createVirtualClock } = require('../lib/virtual-clock');

const bytes = (n) => new Uint8Array(n);

// ---- Live transcode ladder over the simulated link --------------------------------------------------------------------
// A host sending the stream at the current tier's rate in 100 ms slices, a "webview" counting what arrives, and the
// ladder (src/stream-adapt.js) judging each 2 s window as media/engine.js sampleRemoteLink would.
const TIER_KBPS = [8000, ...LINK_TIERS.slice(1).map((t) => t.kbps)];

function playThrough(spec, seconds) {
  const clock = createVirtualClock();
  const sim = createLinkSimulator(parseLinkSpec(spec), { clock });
  const ladder = new LinkAdaptController();
  ladder.noteFirstOutput(0);
  let channel = sim.wrapChannel('stream');
  let delivered = 0;
  let offered = 0;
  const steps = [];
  for (let ms = 100; ms <= seconds * 1000; ms += 100) {
    const kbps = TIER_KBPS[ladder.tier];
    const n = Math.round(kbps * 100 / 8);
    offered += n;
    channel.sendDown(bytes(n), () => { delivered += n; });
    clock.advance(100);
    if (ms % 2000) continue;
    const kbpsGot = delivered * 8 / 2000;
    const starved = delivered < 0.9 * offered;
    const before = ladder.tier;
    const d = ladder.onSample({
      kbps: kbpsGot, videoKbps: TIER_KBPS[0], mediaRate: Math.min(1, offered ? delivered / offered : 1),
      buffer: starved ? 0.05 : 1, starved, behind: false, readMs: 2000, hostWaitMs: 0,
    }, ms, 0);
    delivered = 0;
    offered = 0;
    if (d && ladder.tier !== before) {
      steps.push({ at: ms, from: before, to: ladder.tier });
      // ffmpeg restarts at the new tier: what was in flight is dropped, and the next samples wait for its first output.
      channel.dispose();
      channel = sim.wrapChannel('stream');
      ladder.resetForRestart();
      ladder.noteFirstOutput(ms);
    }
  }
  sim.dispose();
  return { tier: ladder.tier, steps };
}

{ // Fast SSH carries the original quality; Slow and Flaky SSH make the ladder step down; it never climbs on a link that
  // cannot carry the tier above.
  const fast = playThrough('fast-ssh', 60);
  assert.strictEqual(fast.tier, 0, 'fast-ssh: full quality');
  assert.deepStrictEqual(fast.steps, []);
  const slow = playThrough('slow-ssh', 60);
  assert.ok(slow.tier >= 2, `slow-ssh: 2.5 Mb/s cannot carry 720p, ended at tier ${slow.tier}`);
  assert.ok(slow.steps.length >= 1 && slow.steps.every((s) => s.to > s.from), 'only steps down');
  assert.ok(slow.steps[0].at <= 12000, `first step down by 12 s (${slow.steps[0].at})`);
  const flaky = playThrough('flaky-ssh', 90);
  assert.ok(flaky.tier >= 1, `flaky-ssh ended at tier ${flaky.tier}`);
  assert.ok(flaky.steps.length >= 1);
  assert.ok(slow.tier >= flaky.tier && flaky.tier >= fast.tier, 'the worse the link, the lower the quality');
}

{ // One short blackout on a fast link is not a slow link: two bad windows in a row are needed to step down.
  const blip = playThrough('mbps=25,rtt=15,blackout=1500/31000', 60);
  assert.deepStrictEqual(blip.steps, [], 'a single stall is ridden out');
  assert.strictEqual(blip.tier, 0);
}

// A RemoteStream with s16 sound over phases of simulated links ([untilMs, spec], each on its own simulator), driven as
// media/engine.js does: one `more` in flight while less than 3.25 s is queued, each answered with up to 128 KiB at the
// current rate, and every 2 s a remoteLink window (kb/s over the reads' time, starved when < 0.2 s queued for 60%).
function playStream(phases, topKbps = 5500) {
  const clock = createVirtualClock();
  const hostClock = { now: () => clock.now(), set: () => 0, clear: () => {} };
  const rs = new RemoteStream({
    hostClock, file: 'x.mkv', post: () => {}, log: () => {}, onFail: assert.fail,
    probed: { duration: 600, video: { index: 0, codec: 'hevc', pixFmt: 'yuv420p', width: 3840, height: 2160, fps: 30 }, audio: { index: 1, codec: 'aac' } },
  });
  rs.proc = {};
  rs.fps = 30;
  let restarted = true;
  rs.transitionVideo = () => { rs.link.resetForRestart(); restarted = true; };
  rs.sizeVideo();
  const sims = [];
  let sim = null;
  let phase = -1;
  let reading = false;
  let got = 0;
  let played = 0;
  let stallMs = 0;
  const w = { bytes: 0, readMs: 0, media: 0, lowMs: 0, bufferMs: 0 };
  const events = [];
  for (let ms = 10; ms <= phases.at(-1)[0]; ms += 10) {
    if (phase < 0 || ms > phases[phase][0]) sims.push((sim = createLinkSimulator(parseLinkSpec(phases[++phase][1]), { clock })));
    if (restarted) { rs.link.noteFirstOutput(ms); restarted = false; }
    if (!reading && got - played < 3.25) {
      reading = true;
      const askedAt = clock.now();
      const link = sim;
      link.sendUp(bytes(64), () => {
        const kbps = (rs.tier ? LINK_TIERS[rs.tier].kbps : topKbps) + rs.linkSound.kbps();
        const n = 128 * 1024;
        link.sendDown(bytes(n), () => {
          reading = false;
          got += (n * 8) / (kbps * 1000);
          Object.assign(w, { bytes: w.bytes + n, readMs: w.readMs + clock.now() - askedAt, media: w.media + (n * 8) / kbps });
        });
      });
    }
    clock.advance(10);
    if (got - played >= 0.01) played += 0.01;
    else if (played > 0) stallMs += 10;
    if (got - played < 0.2) w.lowMs += 10;
    w.bufferMs += (got - played) * 10;
    if (ms % 2000) continue;
    const before = { tier: rs.tier, muted: rs.linkSound.muted };
    rs.adapt({
      type: 'remoteLink', gen: rs.gen, kbps: w.readMs ? (w.bytes * 8) / w.readMs : 0, videoKbps: topKbps,
      mediaRate: w.media / 2000, buffer: w.bufferMs / 2000, starved: w.lowMs > 1200, behind: false, readMs: w.readMs, hostWaitMs: 0,
    });
    Object.assign(w, { bytes: 0, readMs: 0, media: 0, lowMs: 0, bufferMs: 0 });
    if (rs.tier !== before.tier) events.push({ at: ms, kind: rs.tier > before.tier ? 'down' : 'up', tier: rs.tier });
    if (rs.linkSound.muted !== before.muted) events.push({ at: ms, kind: rs.linkSound.muted ? 'mute' : 'unmute' });
  }
  for (const x of sims) x.dispose();
  return { rs, events, stallMs };
}

/** Every step down comes before every step up, and a step up waits out the 28 s cooldown after the last step down. */
function assertNoFlap(events, label) {
  const kinds = events.map((e) => e.kind);
  const firstUp = kinds.indexOf('up');
  const lastDown = events.filter((e) => e.kind === 'down' || e.kind === 'mute').at(-1);
  if (firstUp >= 0) {
    assert.ok(kinds.slice(firstUp).every((k) => k !== 'down' && k !== 'mute'), `${label}: no reversal: ${kinds}`);
    assert.ok(!lastDown || events[firstUp].at - lastDown.at >= 28000, `${label}: up within the cooldown: ${JSON.stringify(events)}`);
  }
  assert.ok(kinds.filter((k) => k === 'mute').length <= 1 && kinds.filter((k) => k === 'unmute').length <= 1, `${label}: ${kinds}`);
}

{ // S4: a dip from 12 to 1.5 Mb/s and back steps the picture down, then back up only after the cooldown, never both
  // ways, and the sound is not left off.
  const { rs, events } = playStream([[20000, 'mbps=12,rtt=40'], [50000, 'mbps=1.5,rtt=40'], [200000, 'mbps=12,rtt=40']]);
  assertNoFlap(events, 'dip');
  assert.ok(events.some((e) => e.kind === 'down' && e.at <= 26000), `down within 6 s of the dip: ${JSON.stringify(events)}`);
  assert.ok(events.some((e) => e.kind === 'up'), 'and back up once the link recovers');
  assert.strictEqual(rs.linkSound.muted, false);
}

{ // S4: RTT rising to 500 ms mid-play on a 10-12 Mb/s link only steps down (one 128 KiB read per round trip
  // carries ~1.8 Mb/s), never back and forth.
  for (const mbps of [10, 12]) {
    const { events } = playStream([[30000, `mbps=${mbps},rtt=40`], [90000, `mbps=${mbps},rtt=500`]]);
    assertNoFlap(events, `${mbps} Mb/s`);
    assert.ok(events.length > 0 && events.every((e) => e.kind === 'down' && e.at > 30000), `${mbps} Mb/s: ${JSON.stringify(events)}`);
  }
}

finish('link_sim ok');
