'use strict';
// node test/run.js unit --grep workspace_model: the page's workspace (media/page/WorkspaceModel.ts): one capturing tab,
// opens that join or replace, tile order and replacement, and the clock's meta carrying the moment across frame rates.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { WorkspaceModel: S } = require('../../media/dist/page-entry');

{ // Capture: only one tab captures; an open joins the active capturing tab, otherwise replaces a single or opens a tab.
  let ws = S.createWorkspaceState({ tiles: ['clip-0', 'clip-1'], capture: true });
  ws = S.toggleCapture(ws).state;
  assert.strictEqual(S.getTab(ws).capture, false);
  const opened = S.openVideo(ws, 'clip-2', { label: 'shot_02.mkv' });
  ws = opened.state;
  assert.strictEqual(opened.toast, 'Opened shot_02.mkv in new tab');
  assert.strictEqual(ws.tabs.length, 2);
  assert.deepStrictEqual(S.getTab(ws).tiles, ['clip-2']);

  ws = S.toggleCapture(ws, 1).state;
  const away = S.openVideo(ws, 'clip-3');
  assert.deepStrictEqual(S.getTab(away.state).tiles, ['clip-3'], 'an inactive capturing tab does not take opens from another editor');
  assert.deepStrictEqual(S.getTab(away.state, 1).tiles, ['clip-0', 'clip-1']);
  const added = S.openVideo({ ...ws, activeTabId: 1 }, 'clip-3');
  assert.deepStrictEqual(S.getTab(added.state, 1).tiles, ['clip-0', 'clip-1', 'clip-3']);
  assert.strictEqual(added.toast, 'Added clip-3 (3 videos)');
  assert.strictEqual(S.openVideo(added.state, 'clip-3').toast, 'clip-3 is already in this view');
  assert.strictEqual(S.getTab(ws, 1).capture && !S.getTab(ws, 2).capture, true, 'one capturing tab');

  const moved = S.moveTile(added.state, 2, 0);
  assert.deepStrictEqual(S.getTab(moved).tiles, ['clip-3', 'clip-0', 'clip-1']);
  assert.strictEqual(S.moveTile(moved, 0, 9), moved, 'out of range: the same state');
  const replaced = S.replaceTile(moved, 'clip-0', 'clip-4');
  assert.deepStrictEqual(S.getTab(replaced).tiles, ['clip-3', 'clip-4', 'clip-1']);
  assert.deepStrictEqual(S.getOffset(S.getTab(replaced), 'clip-4'), { unit: 'frames', v: 0 });
  assert.strictEqual(S.replaceTile(moved, 'clip-0', 'clip-1'), moved, 'a duplicate replacement is a no-op');
  const removed = S.removeTile(replaced, 'clip-4');
  assert.deepStrictEqual(S.getTab(removed.state).tiles, ['clip-3', 'clip-1']);
  assert.strictEqual(S.removeTile(removed.state, 'clip-1').toast, 'Back to single video');
}

{ // replaceVideo: a single tab navigates in place, from the start, paused.
  const ws = S.createWorkspaceState({ tiles: ['a'], frame: 30 });
  const next = S.replaceVideo(ws, 'b');
  assert.deepStrictEqual([S.getTab(next).tiles, S.getTab(next).frame, S.getTab(next).playing], [['b'], 0, false]);
  assert.strictEqual(S.replaceVideo(ws, 'a'), ws);
}

{ // syncClockMeta: mixed frame rates carry the moment across clock changes.
  const meta = { a: { fps: 24, frames: 48 }, b: { fps: 60, frames: 600 } };
  let ws = S.createWorkspaceState({ tiles: ['a', 'b'], frame: 30 });
  ws = S.syncClockMeta(ws, meta.a);
  assert.deepStrictEqual([S.getTab(ws).fps, S.getTab(ws).maxFrame, S.getTab(ws).frame], [24, 47, 24]);
  assert.strictEqual(S.syncClockMeta(ws, meta.a), ws, 'nothing new: the same state');
  ws = S.syncClockMeta(ws, meta.b);
  assert.deepStrictEqual([S.getTab(ws).fps, S.getTab(ws).maxFrame, S.getTab(ws).frame], [60, 599, 60], '1 s is frame 60 at 60 fps');
  ws = S.syncClockMeta(S.seekFrame(ws, 300), meta.a);
  assert.strictEqual(S.getTab(ws).frame, 47, 'clamps past the end');
  ws = S.syncClockMeta(ws, { fps: 30, frames: 100, frame: 7 });
  assert.strictEqual(S.getTab(ws).frame, 7, 'an explicit frame wins');
  ws = S.syncClockMeta(ws, { fps: -1, frames: NaN });
  assert.deepStrictEqual([S.getTab(ws).fps, S.getTab(ws).maxFrame], [30, 99], 'invalid fields keep the tab own');
}

{ // Picture, zoom and play.
  let ws = S.createWorkspaceState({ tiles: ['a'] });
  ws = S.setPicMode(ws, 'fill');
  assert.strictEqual(S.getTab(ws).picMode, 'fill');
  ws = S.togglePlay(ws);
  assert.strictEqual(S.getTab(ws).playing, true);
  assert.strictEqual(S.TILE_KEYS[1], 'B');
}

finish('workspace_model_test: ok');
