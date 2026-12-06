'use strict';
// node test/run.js unit --grep bar_view: what the player bar shows for what the player knows (media/ui/barView.ts): the
// time readout in each format, the A–B marks, the step badges, sound, picture size, and which facts change only the
// slider and the readout.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('bar view: all tests ran'));
const { barView, barFrame, sameControls } = require('../../media/dist/webview-ui');
const picture = require('../../media/picture');
const AB = require('../../media/abloop');

const fmt = { clock: (s) => `c${s}`, timecode: (f, r) => `tc${f}@${r}` };
const facts = (o = {}) => ({
  playing: false, tiles: 1, frame: 48, maxFrame: 240, fps: 24, timeMode: 0, live: false, rate: 1, picMode: 'fit', subs: null,
  hasAudio: true, muted: false, audioBlocked: false, volume: 0.5, stepSize: 'frame', range: { a: false, b: false },
  marks: AB.create().marks(10), remote: null, layout: 'grid', showSplit: false, showSync: false, syncMode: false,
  capture: false, captureTitle: 'Compare', captureLabel: 'Compare', ...o,
});
const view = (o, drag = null) => barView(facts(o), drag, fmt, picture);
const readout = (o) => { const { now, dur } = view(o).time; return { now, dur }; };

test('the time readout: clock, timecode, frame number, and a live stream with no end', () => {
  assert.deepEqual(readout({ timeMode: 0 }), { now: 'c2', dur: '/ c10' });
  assert.deepEqual(readout({ timeMode: 1 }), { now: 'tc48@24', dur: '/ tc241@24' });
  assert.deepEqual(readout({ timeMode: 1, fps: 0 }), { now: 'c0', dur: '/ c0' }, 'no timecode, and no time, without a frame rate');
  assert.deepEqual(readout({ timeMode: 2 }), { now: 'frame 49', dur: '/ 241' });
  assert.deepEqual(readout({ timeMode: 2, maxFrame: -1 }), { now: 'frame 49', dur: '/ ?' }, 'no frame count yet');
  assert.deepEqual(readout({ timeMode: 1, live: true }), { now: 'c2', dur: '· LIVE' });
  assert.equal(view({}).time.label, 'Position c2, frame 49. Click to change the format.');
  assert.equal(view({ live: true }).seek.disabled, true, 'a live stream cannot be seeked');
});

test('Compare names the clock video; a seek drag shows where the drag is until it ends', () => {
  const v = view({ tiles: 2, clockLetter: 'B', soundLetter: 'A' });
  assert.equal(v.time.letter, 'B ');
  assert.match(v.time.label, /^Position B c2, frame 49/);
  assert.equal(view({}).time.letter, '', 'one video: no letter');
  const dragged = view({}, 120);
  assert.deepEqual([dragged.time.now, dragged.seek.frame], ['c5', 48], 'the readout follows the drag, the slider value stays');
  assert.equal(view({}, 999).time.now, 'c10', 'a drag past the end shows the end');
});

test('the A–B marks: a pin per end, the band only with both', () => {
  const ab = AB.create();
  const marks = () => view({ marks: ab.marks(10) });
  ab.set('a', 1, 1);
  assert.deepEqual([marks().marks.hasRange, marks().pinA, marks().pinB], [false, '10%', null]);
  ab.set('b', 10, 10);
  assert.deepEqual([marks().marks.hasRange, marks().pinB, marks().marks.width], [true, '100%', '90%']);
  ab.clear();
  assert.deepEqual([marks().marks.hidden, marks().pinA, marks().pinB], [true, null, null]);
});

test('the step badges: the size, quiet when it is the default', () => {
  assert.deepEqual(view({ stepSize: 'frame' }).step, { text: '1f', isDefault: true, title: 'Step size: 1 frame. Click to change', label: 'Step size: 1 frame' });
  assert.deepEqual(view({ stepSize: 10 }).step, { text: '10s', isDefault: false, title: 'Step size: 10 s. Click to change', label: 'Step size: 10 s' });
});

test('sound: mute, unmute, a refused autoplay, no audio track, and Compare names the sound video', () => {
  assert.deepEqual(view({}).sound, { noAudio: false, muted: false, pressed: false, label: 'Mute', title: 'Mute  M' });
  assert.equal(view({ muted: true }).sound.label, 'Unmute');
  assert.equal(view({ muted: true }).volume, '0', 'muted: the slider shows 0');
  assert.equal(view({ audioBlocked: true }).sound.label, 'Click to unmute');
  assert.deepEqual(view({ hasAudio: false }).sound, { noAudio: true, muted: true, pressed: null, label: 'No audio track', title: 'No audio track' });
  assert.equal(view({ tiles: 2, clockLetter: 'A', soundLetter: 'B' }).sound.label, 'Mute (sound from B)');
});

test('picture size: the mode, its words, what a click picks, and Compare names its scope', () => {
  const v = view({ picMode: 'fit' }).picture;
  assert.equal(v.mode, 'fit');
  assert.match(v.title, /^Picture size: Fit \([^)]+\)\. Click for Fill {2}Z$/);
  assert.equal(v.label, 'Picture size: Fit. Next: Fill');
  assert.match(view({ picMode: 'actual', tiles: 2, clockLetter: 'A', soundLetter: 'A' }).picture.title, /^Picture size: 100% \([^)]+\), all videos\. Click for Fit {2}Z$/);
});

test('a playing frame changes only the slider and the readout; anything else redraws the controls', () => {
  assert.ok(sameControls(facts(), facts({ frame: 49 })));
  assert.ok(sameControls(facts(), facts({ timeMode: 2, maxFrame: 300, live: true })));
  assert.ok(!sameControls(facts(), facts({ playing: true })));
  assert.ok(!sameControls(facts(), facts({ marks: { ...facts().marks, hidden: false } })), 'a nested change counts');
  const frame = barFrame(facts({ frame: 49 }), null, fmt);
  const full = view({ frame: 49 });
  assert.deepEqual(frame, { seek: full.seek, time: full.time }, 'the quick path draws what the full view would');
});
