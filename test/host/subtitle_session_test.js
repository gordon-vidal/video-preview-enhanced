'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('subtitle session: all tests ran'));
const { SubtitleSession, SubtitleSettings, cueText } = require('../../media/dist/session-core');

const file = (id, text, options = {}) => ({
  id, name: id + '.srt', data: `1\n00:00:01,000 --> 00:00:03,000\n${text}\n`, ...options,
});
const streams = [
  { id: 3, kind: 'bitmap', default: true },
  { id: 5, kind: 'text', default: true },
];

function setup(saved) {
  const selected = [];
  const shared = [];
  const session = new SubtitleSession({
    saved, uiLocale: 'en-US',
    settings: new SubtitleSettings({}, (look) => shared.push(look)),
    decoders: { selectEmbedded: (clip, track) => selected.push([clip, track]) },
    feedback: { toast() {}, log() {} },
  });
  session.setClip('video-a');
  return { session, view: () => session.state.peek(), selected, shared };
}

test('sidecar scoring, parsed cues and stable selection across reload', () => {
  const { session, view, selected } = setup();
  session.onEmbeddedTracks('video-a', streams);
  assert.deepEqual(selected.at(-1), ['video-a', 5]);
  session.onEmbeddedCue('video-a', { track: 5, start: 1, end: 3, text: 'Embedded' });
  assert.equal(cueText(session.cuesAt(2)[0]), 'Embedded');
  const files = [
    file('forced', 'Forced', { exact: true, lang: 'en', flags: ['forced'] }),
    file('translated', 'Translated', { exact: true, lang: 'de' }),
    file('english', '<i>English</i>', { exact: true, lang: 'en' }),
    file('manual', 'Manual', { exact: true, lang: 'en', auto: false }),
  ];
  session.addFiles({ clipId: null, files, origin: 'sidecar' });
  const english = view().selectedKey;
  const cue = session.cuesAt(2)[0];
  assert.equal(cueText(cue), 'English');
  assert.equal(cue.lines[0][0].i, true);
  assert.deepEqual(selected.at(-1), ['video-a', null]);
  session.next();
  assert.equal(cueText(session.cuesAt(2)[0]), 'Manual');
  session.next();
  assert.equal(view().ccOn, false);
  session.toggle();
  assert.equal(cueText(session.cuesAt(2)[0]), 'Manual');
  session.select(english);
  session.adjustDelay(3);
  session.toggle();
  const restored = setup(session.saved());
  restored.session.addFiles({ clipId: null, files: files.slice().reverse(), origin: 'sidecar' });
  assert.equal(restored.view().ccOn, false);
  assert.equal(restored.view().delayMs, 150);
  restored.session.toggle();
  assert.equal(restored.view().selectedKey, english);
  restored.session.setClip('video-b');
  assert.equal(restored.view().delayMs, 0);
  assert.equal(restored.view().ccVisible, false);
});

test('gap previews clear on real cues or dismissal and bitmap look is disabled', () => {
  const { session, view, shared } = setup();
  session.addFiles({ clipId: null, files: [file('english', 'English')], origin: 'sidecar' });
  session.adjustDelay(1);
  assert.deepEqual(session.cuesAt(1.02), []);
  session.adjustSize(1);
  assert.equal(cueText(session.cuesAt(1.02)[0]), 'Subtitle preview');
  assert.equal(cueText(session.cuesAt(1.06)[0]), 'English');
  assert.equal(view().previewCueActive, false);
  session.setBackground('box');
  assert.deepEqual(session.cuesAt(4), []);
  session.adjustSize(100);
  assert.equal(view().sizePct, 250);
  assert.equal(cueText(session.cuesAt(4)[0]), 'Subtitle preview');
  session.endPreview();
  assert.deepEqual(session.cuesAt(4), []);
  session.adjustSize(-100);
  assert.equal(view().sizePct, 50);
  session.resetSize();
  assert.deepEqual(shared.at(-1), { sizePct: 100, background: 'box' });
  session.endPreview();
  session.onEmbeddedTracks('video-a', streams);
  session.select(view().tracks.find((track) => track.kind === 'bitmap').key);
  assert.equal(view().isBitmap, true);
  const writes = shared.length;
  session.adjustSize(1);
  session.setBackground('outline');
  session.adjustDelay(-2);
  assert.equal(shared.length, writes);
  assert.equal(view().delayMs, -50);
  assert.deepEqual(session.cuesAt(4), []);
});

test('selecting Off or a different track clears the gap preview', () => {
  const { session, view } = setup();
  session.addFiles({ clipId: null, files: [file('english', 'English')], origin: 'sidecar' });
  session.onEmbeddedTracks('video-a', streams);
  const text = view().selectedKey;
  const bitmap = view().tracks.find((track) => track.kind === 'bitmap').key;
  session.adjustSize(1);
  assert.equal(cueText(session.cuesAt(4)[0]), 'Subtitle preview');
  session.select(null);
  assert.equal(view().previewCueActive, false);
  assert.deepEqual(session.cuesAt(4), []);
  session.select(text);
  session.adjustSize(1);
  assert.equal(cueText(session.cuesAt(4)[0]), 'Subtitle preview');
  session.select(bitmap);
  assert.deepEqual(session.cuesAt(4), []);
  session.select(text);
  assert.equal(view().previewCueActive, false);
  assert.deepEqual(session.cuesAt(4), []);
});
