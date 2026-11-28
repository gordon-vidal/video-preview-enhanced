'use strict';

const assert = require('node:assert/strict');
const { followerTime, followerSeekAction } = require('../../media/stepgoal');
/** A Compare offset in seconds: milliseconds, or frames at the tile's rate. */
const offsetSeconds = (offset, fps) => (offset.unit === 'ms' ? offset.v / 1000 : offset.v / fps);

// Coalescing steps and scrubs: test/unit/seek_planner_test.js (media/playback/seek-planner.ts).

{
  const clockOffset = offsetSeconds({ unit: 'frames', v: 3 }, 30);
  const followers = [
    { offset: { unit: 'ms', v: 300 }, rate: 25 },
    { offset: { unit: 'frames', v: -12 }, rate: 24 },
  ];
  const time = 60 / 30; // the clock's step target
  const targets = followers.map(({ offset, rate }) => followerTime(time, clockOffset, offsetSeconds(offset, rate), rate));
  assert.ok(Math.abs(targets[0] - 2.21) < 1e-9);
  assert.ok(Math.abs(targets[1] - (1.4 + 0.25 / 24)) < 1e-9);
}

{
  const targets = [90, 60].map((frame) => [followerTime(frame / 30, 0, 0.25, 25), followerTime(frame / 30, 0, -0.5, 25)]);
  assert.deepEqual(targets, [[3.26, 2.51], [2.26, 1.51]], 'followers of each dispatched scrub target');
}

{
  const early = 0.25 / 25;
  const predicted = 1.01;
  const actual = 1.025; // A VFR correction of 15 ms still selects the same 25 fps follower picture.
  const tile = { gen: 7, seekTarget: predicted, pauseT: predicted, shownT: 0.96, queue: [], eof: false };
  assert.equal(followerSeekAction(tile, actual, early, 7), 'wait', 'keep the current step seek in flight');
  assert.equal(followerSeekAction(tile, actual, early, 6), 'seek', 'an unrelated seek can be replaced');
  tile.seekTarget = null;
  tile.queue = [{ t: 1 }, { t: 1.04 }];
  assert.equal(followerSeekAction(tile, actual, early, 7), 'wait', 'let the due frame present first');
  tile.shownT = tile.queue.shift().t;
  assert.equal(followerSeekAction(tile, actual, early, 7), 'keep', 'the decoded picture covers the corrected goal');
  assert.equal(followerSeekAction(tile, 0.98, early, 7), 'seek', 'a correction outside that picture still seeks');
  // A picture from before the tile's last seek does not continue into its queue (frames between were never shown).
  const stale = { gen: 8, seekTarget: null, pauseT: 5.008, shownT: 0.3, queue: [{ t: 5.033 }], eof: false, current: false };
  assert.equal(followerSeekAction(stale, 4.975, early), 'seek', 'a step back never keeps a stale picture');
  assert.equal(followerSeekAction({ ...stale, current: true }, 4.975, early), 'keep');
}

console.log('step goals: follower times and follower seek actions');
