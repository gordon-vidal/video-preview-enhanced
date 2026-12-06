'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const path = require('node:path');
const { slowNotice } = require('../../media/dist/session-core');
const { load } = require('./mock_vscode');

const every = slowNotice('every');
const fast = slowNotice('fast');

(async () => {
  const h = load();
  const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
  const first = h.open(clip);
  await first.send({ type: 'ready' });
  const existing = h.open(clip);
  await existing.send({ type: 'ready' });
  assert.ok(!first.posted.some((m) => m.type === 'hideSlowPlaybackNotice'), 'shown until hidden');
  h.vscode.executed = [];
  for (const notice of [every, fast]) await first.send({ type: 'action', id: notice.settings.id });
  assert.deepEqual(h.vscode.executed, [
    ['workbench.action.openSettings', '@id:videoPreviewEnhanced.whenSlow'],
    ['workbench.action.openSettings', '@id:videoPreviewEnhanced.fastPreviewWhenBehind'],
  ]);
  await first.send({ type: 'action', id: every.hide.id });
  assert.equal(h.context.globalState.get('videoPreviewEnhanced.hideSlowPlaybackNotice'), true);
  for (const session of [first, existing]) {
    assert.ok(session.posted.some((message) => message.type === 'hideSlowPlaybackNotice'));
  }
  // A page opened later hears it as soon as it is ready.
  const next = h.open(clip);
  await next.send({ type: 'ready' });
  assert.ok(next.posted.some((message) => message.type === 'hideSlowPlaybackNotice'));
  for (const session of [first, existing, next]) session.panel.dispose();
  h.dispose();
  finish('slow playback notice: ok');
})().catch((error) => { console.error(error); process.exit(1); });
