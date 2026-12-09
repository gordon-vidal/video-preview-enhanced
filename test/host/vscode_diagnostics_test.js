'use strict';
// Layer-3 failure dumps (test/vscode/diagnostics.js): a failed or timed-out check prints its problems, expected vs
// actual values, the last page state with its pane size and the case's recent log; lib.recorder's ok.expect feeds it.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { formatFailureDump, lastSnapshots, logSlice, paneSize } = require('../vscode/diagnostics');
const lib = require('../vscode/lib');

const state = (extra = {}) => JSON.stringify({
  id: 4, message: '', frame: 12, t: 0.4, playing: false, firstShown: true, vmode: 'webcodecs', amode: 'none',
  viewport: { w: 1000, h: 640 }, stageRect: [0, 0, 1000, 600], canvas: [1920, 1080], canvasRect: [0, 20, 1000, 560], dpr: 1.25, huge: 'x'.repeat(5000), ...extra,
});
const stateLine = (clip, extra) => `[${clip}] webview: state ${state(extra)}`;

// pane size from each snapshot shape
assert.equal(paneSize('state', JSON.parse(state())), 'viewport 1000x640, stage 1000x600@0,0, canvas 1000x560@0,20, dpr 1.3');
assert.equal(paneSize('compare playback', { stage: { w: 1920, h: 1080 } }), 'stage 1920x1080');
assert.equal(paneSize('compare ui', { stage: [0, 40, 400, 240] }), 'stage 400x240@0,40');
assert.equal(paneSize('compare report', { stage: '640x360', grid: '2x2', canvas: '640x360' }), 'stage 640x360, canvas 640x360, grid 2x2');
assert.equal(paneSize('state', null), '');
assert.equal(paneSize('state', {}), '');

// the newest snapshot of each kind, only from the case's first line on
const lines = [
  stateLine('old.mp4', { frame: 1 }),
  '[a.mp4] webview: first frame shown at 0.000 s',
  stateLine('a.mp4', { frame: 7 }),
  '[compare a] webview: compare report n=4 grid=2x2 stage=1280x720 frames=1,1,1,1',
  `compare playback ${JSON.stringify({ id: 2, stage: { w: 1280, h: 720 }, tiles: [{ frame: 3, size: [640, 360], decision: 'native', transport: 'stream' }, { frame: null, size: [0, 0], decision: null, transport: null }] })}`,
  '[compare a] webview: compare ui {"id":3,"stage":[0,0,1280,720],"cells":[]}',
  stateLine('a.mp4', { frame: 9 }),
  'garbage {not json',
  '[a.mp4] webview: state {broken',
];
const snaps = lastSnapshots(lines, 1);
assert.equal(snaps.state.data.frame, 9, 'the newest state wins');
assert.equal(snaps.state.clip, 'a.mp4');
assert.equal(snaps['compare report'].data.stage, '1280x720');
assert.deepEqual(snaps['compare ui'].data.stage, [0, 0, 1280, 720]);
assert.equal(snaps['compare playback'].data.tiles.length, 2);
assert.equal(lastSnapshots(lines, 7).state, undefined, 'lines before `from` are another case');
assert.deepEqual(lastSnapshots([]), {});

// the log slice leaves out probe replies, keeps the newest lines and shortens long ones
const noisy = ['start', ...Array.from({ length: 100 }, (_, i) => (i % 2 ? stateLine('a.mp4', { frame: i }) : `[a.mp4] line ${i} ${'y'.repeat(400)}`))];
const slice = logSlice(noisy, 0, 10);
assert.equal(slice.lines.length, 10);
assert.equal(slice.shown, 10);
assert.equal(slice.total, 101);
assert.equal(slice.omitted, 50, 'the 50 state replies are summarised, not listed');
assert.ok(slice.lines.every((l) => l.length <= 220 && !l.includes('webview: state ')));
assert.match(slice.lines.at(-1), /line 98/);
assert.deepEqual(logSlice(['a', 'b'], 1).lines, ['b']);

// the dump
const dump = formatFailureDump({
  name: 'multiview-native/native/tile-size',
  problems: ['frame sizes [[640,360]] for stage 1280x720'],
  mismatches: [{ what: 'tile A height', expected: 360, actual: 180 }, { what: 'transport', expected: 'stream', actual: undefined }],
  lines: ['[before] webview: error: another case', ...lines.slice(0, 7), '[a.mp4] engine: native frames over http'],
  from: 1,
  waiting: 'four native tiles showing pictures (12 s so far)',
});
assert.match(dump, /^--- diagnostics: multiview-native\/native\/tile-size\n/);
assert.match(dump, /problem: frame sizes \[\[640,360\]\] for stage 1280x720/);
assert.match(dump, /waiting for: four native tiles showing pictures \(12 s so far\)/);
assert.match(dump, /tile A height: expected 360, actual 180/);
assert.match(dump, /transport: expected "stream", actual undefined/);
assert.match(dump, /last page state \[a\.mp4\]: \{"frame":9,/);
assert.match(dump, /pane: viewport 1000x640, stage 1000x600@0,0/);
assert.match(dump, /last compare playback: pane: stage 1280x720; tiles A:#3\/640x360\/native\/stream B:-\/0x0/);
assert.match(dump, /last compare ui: pane: stage 1280x720@0,0\n/);
assert.match(dump, /last compare report: pane: stage 1280x720, grid 2x2;/);
assert.match(dump, /log \(last \d+ of 8 lines since the case started; \d+ state\/report replies left out\):/);
assert.match(dump, /native frames over http/);
assert.ok(!dump.includes('another case'), 'the previous case is not in the dump');
assert.ok(!dump.includes('xxxx'), 'a huge state is shortened to its brief');
assert.ok(dump.endsWith('\n---'));

// a failure before any page answered, and a later failure of the same case
assert.match(formatFailureDump({ name: 'x/y/z', problems: ['boom'], lines: ['[host] activated'], from: 0 }), /no page state in the log of this case \(the page never answered\)[\s\S]*\[host\] activated/);
const later = formatFailureDump({ name: 'x/y/w', problems: ['p'], mismatches: [{ what: 'n', expected: 1, actual: 2 }], lines, context: false });
assert.match(later, /n: expected 1, actual 2/);
assert.ok(!later.includes('log ('), 'a later failure of the case leaves out the log it shares');
assert.ok(!later.includes('last page state'));

// ok.expect records the mismatch for the dump
const R = lib.recorder();
const ok = R.t('sizes');
assert.equal(ok.expect([1, 2], [1, 2], 'same'), true);
assert.equal(ok.expect(100.5, 100, 'near', { tol: 1 }), true);
assert.equal(ok.expect(103, 100, 'far', { tol: 1 }), false);
assert.equal(ok.expect({ a: 1 }, { a: 2 }, 'object'), false);
assert.equal(R.out[0].ok, false);
assert.deepEqual(R.out[0].mismatches, [{ what: 'far', expected: 100, actual: 103 }, { what: 'object', expected: { a: 2 }, actual: { a: 1 } }]);
assert.deepEqual(R.out[0].problems, ['far: expected 100 (±1), got 103', 'object: expected {"a":2}, got {"a":1}']);
const passed = lib.recorder().t('fine');
passed.expect(1, 1, 'x');
assert.equal(lib.withSelection((n) => n !== 'skipped', () => lib.recorder().t('skipped').expect(1, 2, 'x')), true, 'an unselected result accepts everything');

finish('failure dumps: problems, expected vs actual, page state with pane size, case log');
