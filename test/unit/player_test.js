'use strict';

const assert = require('assert');
const { createPlayer } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');
const { withPage } = require('../sim/page');

const clock = createVirtualClock();
const clip = (id) => ({ id, name: `${id}.mp4`, fps: 30, frames: 120, width: 640, height: 360 });
const tab = (frame, playing = false, tiles = ['A']) => Object.freeze({
  frame, playing, tiles, clockId: tiles[0], fps: 30, maxFrame: 119,
});
const targetOf = (intent, id, frame = intent.frame) => {
  const target = id === 'B' ? frame - 5 : frame;
  return target >= 0 && target <= 119 ? target : null;
};
const player = createPlayer({
  clock, targetOf, sharedFrameOf: (_t, _id, frame) => frame, offsetOf: (_t, id) => id === 'B' ? -5 : null,
  rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A',
  scheduleTick: () => {}, log: (message) => assert.fail(message),
});
let commit = 0;
let intent = tab(0);
const commitIntent = (next, kind) => {
  intent = next;
  player.setIntent(intent, ++commit, kind);
};
const factory = createFakeDecoderFactory({ clock, rng: () => 0, model: () => ({ openMs: 90 }) });
const decoder = (id) => factory(clip(id), null, {
  onFrame: (frame) => player.onFrame(id, frame),
  onEnded: (info) => player.onEnded(id, info),
  wake() {},
});
const advance = (ms) => {
  for (let elapsed = 0; elapsed < ms; elapsed += 10) {
    clock.advance(10);
    player.tick(clock.now());
  }
};

const events = [];
for (const name of ['state', 'discontinuity', 'landed', 'intent', 'ended', 'error']) {
  player.on(name, (data) => events.push([name, data]));
}
player.on('intent', ({ frame }) => commitIntent(tab(frame, intent.playing, intent.tiles), 'presentation'));
commitIntent(tab(6));
player.addTile({ id: 'A' }, decoder('A'));
assert.strictEqual(player.tick(clock.now()).busy, true);
advance(1500);
assert.strictEqual(player.tick(clock.now()).busy, false);
assert.strictEqual(player.state().settled, true);
assert.strictEqual(player.state().shown.A, 6);

commitIntent(tab(28));
player.setIntent(tab(73), commit);
player.setIntent(tab(75), commit - 1);
assert.strictEqual(player.state().target.A, 28);
advance(1600);
assert.strictEqual(player.state().shown.A, 28);
assert.ok(player.state().landedGen.A > 0);
assert.ok(events.some(([name, data]) => name === 'discontinuity' && data.target === 28));
assert.ok(events.some(([name, data]) => name === 'landed' && data.id === 'A'));

const replacement = decoder('A');
player.restartTile('A', replacement);
assert.strictEqual(player.state().phase, 'loading');
commitIntent(tab(39, true));
commitIntent(tab(41, false));
assert.strictEqual(player.state().target.A, 41);
assert.strictEqual(player.state().owesFrame, true);
advance(1600);
assert.strictEqual(player.state().shown.A, 41);
assert.strictEqual(replacement.isPlaying(), false);

player.addTile({ id: 'B' }, decoder('B'));
commitIntent(tab(3, false, ['A', 'B']));
assert.strictEqual(player.state().outOfRange.B, true);
commitIntent(tab(38, false, ['A', 'B']));
advance(1600);
assert.deepStrictEqual({ ...player.state().shown }, { A: 38, B: 33 });
assert.strictEqual(player.state().outOfRange.B, false);
commitIntent(tab(38, true, ['A', 'B']), 'play');
advance(200);
assert.strictEqual(player.state().busy, true);
assert.ok(events.some(([name, data]) => name === 'intent' && data.frame > 38));
player.onEnded('A', { stopped: true });
assert.strictEqual(player.state().endReason, 'stopped');
assert.ok(events.some(([name, data]) => name === 'ended' && data.id === 'A'));

let errors = 0;
const unsubscribe = player.on('error', () => errors++);
player.restartTile('B', { tick() { throw Error('decoder tick failed'); } });
player.tick(clock.now());
assert.strictEqual(errors, 1);
unsubscribe();
player.tick(clock.now());
assert.strictEqual(errors, 1);
player.removeTile('B');
commitIntent(tab(50));
assert.deepStrictEqual(Object.keys(player.state().shown), ['A']);

// The actual page and controller publish the same facade state from their decoder boundary.
withPage('player-facade-boundary', { clips: [clip('A'), clip('B')], tiles: ['A', 'B'] }, (page) => {
  page.open();
  page.act('seek', 32);
  page.runUntil(() => page.player('A').currentFrame() === 32 && page.player('B').currentFrame() === 32, 2000, 'both seeks land');
  assert.deepStrictEqual({ ...page.app.playback.state().shown }, { A: 32, B: 32 });
});

console.log('player: commit ordering, restart, Compare, rest, events, and page wiring passed');
