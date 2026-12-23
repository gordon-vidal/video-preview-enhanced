'use strict';
// Paused steps on a Live transcode served from the packets the page holds (media/engine/packet-cache.ts): a GOP's
// packets end before the picture that proves the landing whenever the step leaves or enters a keyframe.
// The recorder's time is virtual: so are the seconds printed per check.
const assert = require('node:assert/strict');
const path = require('node:path');
const { checks, ROOT } = require('./harness');
const { loadTs } = require('../lib/load-ts');
const media = require('../media/make_cases_media');

const { Recorder } = loadTs(path.join(__dirname, 'oracle', 'recorder.ts'));
const c = checks('engine frames: paused steps from the packets a remote page holds');
const recorder = new Recorder(ROOT, { vp8: media.make('vp8_2s.webm') });

const settle = { k: 'settle' };
const FPS = 30; // the scripted host's (oracle/remote-host.ts): it starts an encode, on a keyframe, at each seek's target
// Paused on frame 150, a keyframe, with the fill behind it held: 90..149, a keyframe every 15 frames.
const ON_KEYFRAME = [settle, { k: 'seek', frame: 150 }, settle, { k: 'wait', ms: 600 }];

/** The host seeks that `moves` at once take on frame 150 before any packet behind it is held, and where they rest. */
async function miss(moves) {
  const { events } = await recorder.record({
    name: 'miss', clip: 'vp8', route: 'remote', covers: [], ops: [settle, { k: 'seek', frame: 150 }, settle, ...moves, settle],
  });
  const after = events.slice(events.findIndex((e) => e.kind === 'op' && e.what.startsWith('step')));
  return {
    rest: Math.round(after.filter((e) => e.kind === 'rest').at(-1).fields.committed * FPS),
    shown: after.filter((e) => e.kind === 'picture').length,
    hostSeeks: after.filter((e) => e.kind === 'ask' && e.what === 'seek').length,
  };
}

/** Runs `moves` from frame 150, each settled: the picture on screen after each, and the host seeks they took. */
async function walk(moves) {
  const { events } = await recorder.record({
    name: 'steps', clip: 'vp8', route: 'remote', covers: [], ops: [...ON_KEYFRAME, ...moves.flatMap((m) => [m, settle])],
  });
  const failed = events.find((e) => e.kind === 'failed');
  assert.equal(failed, undefined, `${failed?.what} (after ${JSON.stringify(events.filter((e) => e.kind === 'rest').map((e) => e.fields.frame))})`);
  const from = events.findIndex((e) => e.kind === 'op' && e.what === 'wait 600');
  const after = events.slice(from);
  assert.ok(after.some((e) => e.kind === 'ask' && e.what === 'fill'), 'the packets behind frame 150 were not filled in');
  return {
    shown: after.filter((e) => e.kind === 'rest').map((e) => Math.round(e.fields.committed * FPS)),
    hostSeeks: after.filter((e) => e.kind === 'ask' && e.what === 'seek').length,
  };
}
const step = (n) => ({ k: 'step', n });
const seek = (frame) => ({ k: 'seek', frame });

(async () => {
  await c.run('one step back from a keyframe shows the last picture of the GOP before it', async () => {
    assert.deepEqual(await walk([step(-1)]), { shown: [149], hostSeeks: 0 });
  });
  await c.run('steps back go on across the next keyframe', async () => {
    assert.deepEqual(await walk([step(-1), step(-14), step(-1)]), { shown: [149, 135, 134], hostSeeks: 0 });
  });
  await c.run('one step forward from the last picture of a GOP shows the next keyframe', async () => {
    assert.deepEqual(await walk([seek(149), step(1), step(1)]), { shown: [149, 150, 151], hostSeeks: 0 });
  });
  await c.run('a step to a keyframe from a picture whose time the decoder rounded down shows that keyframe', async () => {
    assert.deepEqual(await walk([seek(133), step(2)]), { shown: [133, 135], hostSeeks: 0 }); // 4.4333... s
  });
  await c.run('a step back over whole GOPs lands on its picture', async () => {
    assert.deepEqual(await walk([step(-40)]), { shown: [110], hostSeeks: 0 });
  });
  await c.run('a step forward over whole GOPs lands on its picture', async () => {
    assert.deepEqual(await walk([seek(110), step(35)]), { shown: [110, 145], hostSeeks: 0 });
  });
  await c.run('a step forward past every packet held asks the host', async () => {
    assert.deepEqual(await walk([seek(149), step(80)]), { shown: [149, 229], hostSeeks: 1 });
  });
  // The host's encode starts at the seek's target, not at a source keyframe: one picture back per seek would be one encoder start per notch.
  await c.run('several pictures back with no packets held take one host seek', async () => {
    assert.deepEqual(await miss([step(-5)]), { rest: 145, shown: 1, hostSeeks: 1 });
  });
  await c.run('five quick notches back with no packets held take one more host seek, not one each', async () => {
    assert.deepEqual(await miss([-1, -1, -1, -1, -1].map(step)), { rest: 145, shown: 1, hostSeeks: 2 });
  });
  await c.run('a reversal after quick notches back takes no host seek of its own', async () => {
    assert.deepEqual(await miss([-1, -1, -1, 1].map(step)), { rest: 148, shown: 2, hostSeeks: 2 });
  });
  recorder.close();
  await c.done();
})();
