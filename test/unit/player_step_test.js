'use strict';
// PlaybackCore relative steps and decoder restarts (media/playback/player.ts): a single clip steps its decoder by
// pictures and commits the answering picture before 'landed'; a restarted decoder is put on the tile's retained target
// (the committed picture, the request, the steps still owed) by presentation time, never by a frame of its provisional
// rate, and a retime of the clock's frame numbers keeps it; a seek onto the frame shown supersedes a step on its way,
// Play waits for the seek and steps before it; a Compare group steps its shared timeline.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createPlayer } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('../sim/fake-decoder');

const FRAMES = 300;
const near = (a, b) => Math.abs(a - b) < 1e-6;

function rig(tiles = ['A'], model = {}) {
  const vc = createVirtualClock();
  const r = { tab: Object.freeze({ frame: 0, playing: false, tiles, clockId: tiles[0], fps: 30, maxFrame: FRAMES - 1 }) };
  let seq = 0;
  const pl = createPlayer({
    clock: vc, targetOf: (t, id, f = t.frame) => (id === 'B' ? (f - 5 >= 0 ? f - 5 : null) : f),
    sharedFrameOf: (_t, _id, f) => f, offsetOf: (_t, id) => (id === 'B' ? -5 : null),
    rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
    log: (m) => assert.fail(m),
  });
  r.commit = (over, kind) => { r.tab = Object.freeze({ ...r.tab, ...over }); pl.setIntent(r.tab, ++seq, kind); };
  pl.on('intent', ({ frame }) => r.commit({ frame }, 'presentation'));
  const fac = createFakeDecoderFactory({ clock: vc, rng: () => 0, model: () => ({ openMs: 40, seekBaseMs: 30, ...model }) });
  r.decoder = (id = 'A') => fac({ id, name: `${id}.mp4`, fps: 30, frames: FRAMES, width: 640, height: 360 }, null, {
    onFrame: (f) => pl.onFrame(id, f), onEnded: (info) => pl.onEnded(id, info), wake() {},
  });
  r.run = (ms) => { for (let e = 0; e < ms; e += 10) { vc.advance(10); pl.tick(vc.now()); } };
  r.pl = pl;
  r.commit({});
  return r;
}

/** A decoder of the same clip that numbers frames at a provisional 35 fps until it has measured the stream. */
function provisional(d) {
  const info = d.portInfo;
  d.frameSeekTime = (i) => (Math.max(0, i) + 0.5) / 35;
  d.portInfo = () => { const i = info(); return i && { ...i, fps: 35 }; };
  return d;
}

const seekFrames = (d) => d.edge.filter((e) => e.op === 'seekFrame');

// Single clip: seek 100, +1 +1 lands on 102; +1 -1 reverses; each landing is committed before 'landed' fires.
const r = rig();
const { pl } = r;
const A = r.decoder();
const landings = [];
pl.on('landed', ({ id }) => landings.push([pl.committedOf(id)?.pts, A.shownT]));
pl.addTile({ id: 'A' }, A);
r.run(300);
assert.deepEqual([A.shownK, pl.state().loading], [0, []], 'opened and resting');
r.commit({ frame: 100 });
pl.step(1);
pl.step(1);
r.run(600);
assert.deepEqual([A.shownK, r.tab.frame], [102, 102], 'seek 100 then +1 +1 shows 102');
assert.ok(near(pl.committedOf('A').pts, 102 / 30), 'the committed picture is the receipt\'s, clip-relative');
assert.ok(landings.length >= 2 && landings.every(([c, shown]) => near(c, shown)), 'committed before landed');
pl.step(1);
pl.step(-1);
r.run(600);
assert.deepEqual([A.shownK, r.tab.frame], [102, 102], '+1 -1 comes back');

// Restart at rest: the committed picture, by time.
const B = r.decoder();
pl.restartTile('A', B);
r.run(600);
assert.equal(B.shownK, 102, 'a restart at rest shows the committed picture');
assert.deepEqual(seekFrames(B), [], 'no frame seek on the new decoder');
// Restart with a provisional rate: the committed picture, not frame 102 of 35 fps.
const P = provisional(r.decoder());
pl.restartTile('A', P);
r.run(600);
assert.equal(P.shownK, 102, 'a 35 fps provisional rate never moves the restart to another picture');

// Restart mid-step: a step in flight and one held behind it go to the new decoder from the committed picture.
pl.step(3);
pl.step(2);
const C = r.decoder();
pl.restartTile('A', C);
r.run(600);
assert.equal(C.shownK, 107, 'restart mid-step: 102 + 3 + 2');

// Restart during an opening restart, with a step taken while the decoder opens: nothing is lost.
const D = r.decoder();
pl.restartTile('A', D);
pl.step(1);
const E = r.decoder();
pl.restartTile('A', E);
r.run(600);
assert.equal(E.shownK, 108, 'the retained target and the step taken while opening survive a second restart');

// Restart from inside 'landed': the landing is already committed, the steps behind it follow.
let swapped = null;
const stepsOf = (d) => d.edge.filter((e) => e.op === 'stepFrame').length;
let replacedSteps = -1;
const off = pl.on('landed', () => {
  off();
  replacedSteps = stepsOf(E);
  swapped = r.decoder();
  pl.restartTile('A', swapped);
});
r.commit({ frame: 60 });
pl.step(2);
r.run(600);
assert.equal(swapped.shownK, 62, 'a restart inside landed keeps the landing and the steps after it');
assert.equal(stepsOf(E), replacedSteps, 'the replaced decoder is sent nothing after landed');

// Play at the end while the restarted decoder opens: play from the start, as when running or resting.
r.commit({ frame: FRAMES - 1 });
r.run(600);
const F = r.decoder();
pl.restartTile('A', F);
r.commit({ playing: true }, 'play');
r.run(400);
assert.ok(F.isPlaying() && F.shownK > 0 && F.shownK < 30, `play at the end while opening restarts (${F.shownK})`);
pl.dispose();

// Cold open: steps taken before the first picture count from the requested time; a newer seek supersedes them.
{
  const c = rig();
  c.commit({ frame: 40 });
  const G = c.decoder();
  c.pl.addTile({ id: 'A' }, G);
  c.pl.step(2);
  c.run(600);
  assert.equal(G.shownK, 42, 'steps while opening count from the requested time');
  const H = c.decoder();
  c.pl.restartTile('A', H);
  c.pl.step(3);
  c.commit({ frame: 70 });
  c.run(600);
  assert.equal(H.shownK, 70, 'a seek while opening supersedes the held target and steps');
  c.pl.dispose();
}

// Compare: a step moves the shared timeline k clock frames; each tile is mapped there with its offset.
{
  const c = rig(['A', 'B']);
  c.commit({ frame: 50 });
  const [CA, CB] = [c.decoder('A'), c.decoder('B')];
  c.pl.addTile({ id: 'A' }, CA);
  c.pl.addTile({ id: 'B' }, CB);
  c.run(600);
  c.pl.step(2);
  c.run(600);
  assert.deepEqual([c.tab.frame, CA.shownK, CB.shownK], [52, 52, 47], 'Compare steps the shared timeline');
  assert.equal(c.pl.committedOf('B') !== null && near(c.pl.committedOf('B').pts, 47 / 30), true);
  c.pl.dispose();
}

// Direct decoder seek + presentation commit clears stale committed picture before restart (e.g. frame export).
{
  const c = rig();
  c.commit({ frame: 100 });
  const P = c.decoder();
  c.pl.addTile({ id: 'A' }, P);
  c.run(600);
  assert.equal(P.shownK, 100, 'settled on 100');
  P.seekFrame(200);
  c.run(400);
  c.commit({ frame: 200 }, 'presentation');
  const Q = c.decoder();
  c.pl.restartTile('A', Q);
  c.run(600);
  assert.deepEqual([c.tab.frame, Q.shownK], [200, 200], 'restart follows presentation commit, not stale committed 100');
  c.pl.dispose();
}

// A seek onto the frame the session shows (Home on 0) while a step from it lands: the seek wins.
{
  const c = rig();
  const H = c.decoder();
  c.pl.addTile({ id: 'A' }, H);
  c.run(300);
  c.pl.step(1);
  c.commit({}, 'change');
  c.run(600);
  assert.deepEqual([H.shownK, c.tab.frame], [0, 0], '0, +1, Home: back on 0');
  c.pl.dispose();
}

// An explicit seek supersedes the steps before it, even onto the frame the tab names or a step on its way predicts.
{
  const c = rig();
  const H = c.decoder();
  c.pl.addTile({ id: 'A' }, H);
  c.run(300);
  c.commit({ frame: 10 }, 'seek');
  c.run(600);
  c.commit({ frame: 0 }, 'seek');
  c.run(600);
  c.pl.step(1);
  c.commit({}, 'seek');
  c.run(600);
  assert.deepEqual([H.shownK, c.tab.frame], [0, 0], 'seek 10, Home, +1, Home: back on 0');
  c.pl.step(1);
  c.pl.step(1);
  c.commit({ frame: 1 }, 'seek');
  c.run(600);
  assert.deepEqual([H.shownK, c.tab.frame], [1, 1], '+2, seek 1: on 1, not on the steps\' 2');
  const R = c.decoder();
  c.commit({ frame: 0 }, 'seek');
  c.run(600);
  c.pl.restartTile('A', R);
  c.pl.step(1);
  c.commit({}, 'seek');
  c.run(600);
  assert.deepEqual([R.shownK, c.tab.frame], [0, 0], 'reopening at 0, +1, Home: the retained step is superseded');
  c.pl.dispose();
}

// Play pressed behind steps held behind a seek: the seek lands, the steps go from there, then it plays; also behind a
// seek held behind another and while a restarted decoder opens.
for (const [label, before] of [
  ['seek 100', null],
  ['seek 50, seek 100', (c) => c.commit({ frame: 50 }, 'seek')],
  ['reopening, seek 100', (c) => c.pl.restartTile('A', c.G = c.decoder())],
]) {
  const c = rig();
  let G = c.decoder();
  const atPlay = [];
  c.pl.addTile({ id: 'A' }, G);
  c.run(300);
  before?.(c);
  G = c.G ?? G;
  const play = G.play;
  G.play = () => { atPlay.push(G.shownK); play(); };
  c.commit({ frame: 100 }, 'seek');
  c.pl.step(1);
  c.pl.step(1);
  c.commit({ playing: true }, 'play');
  c.run(400);
  assert.equal(atPlay[0], 102, `${label}, +1, +1, Play: plays from 102`);
  assert.ok(G.isPlaying() && G.shownK > 102, `and plays on (${G.shownK})`);
  c.pl.dispose();
}

// Dense variable rate: two pictures share frame 30. A speed change after stepping onto the second never seeks back to
// the frame number, nor to the step's guess of it.
{
  const c = rig(['A'], { dense: [[30, 30]] });
  c.commit({ frame: 30 });
  const V = c.decoder();
  c.pl.addTile({ id: 'A' }, V);
  c.run(600);
  const first = V.shownT;
  c.pl.step(1);
  c.run(300);
  const second = V.shownT;
  assert.ok(second > first && c.tab.frame === 30, `stepped onto the second picture of frame 30 (${first} -> ${second})`);
  const seeks = seekFrames(V).length;
  c.commit({}, 'prefs');
  c.run(300);
  assert.deepEqual([V.shownT, seekFrames(V).length], [second, seeks], 'the picture stays, no seek');
  c.pl.dispose();
}

// A restarted decoder measures its rate while it opens: the page renumbers the clock's frame (102 at 30 fps is 119
// at 35), which neither moves the retained picture nor drops the steps taken meanwhile.
{
  const c = rig();
  c.commit({ frame: 102 });
  const A0 = c.decoder();
  c.pl.addTile({ id: 'A' }, A0);
  c.run(600);
  assert.equal(A0.shownK, 102, 'settled on 102');
  const R = provisional(c.decoder());
  c.pl.restartTile('A', R);
  c.pl.step(3);
  c.commit({ fps: 35, frame: 119 }, 'retime');
  c.run(600);
  assert.equal(R.shownK, 105, 'the retained picture and +3: 105');
  c.pl.dispose();
}

finish('player steps: relative single-clip steps, restart lifetime, cold open, Compare timeline');
