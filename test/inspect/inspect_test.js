'use strict';
// Unit tests for the pure helpers in media/inspect.js: node test/inspect/inspect_test.js
const { finish } = require('../lib/finish');
const assert = require('assert');
const I = require('../../media/inspect.js');

let n = 0;
const t = (name, fn) => { fn(); n++; };

t('parseFragment', () => {
  assert.deepStrictEqual(I.parseFragment('#t=12.3'), { t: 12.3 });
  assert.deepStrictEqual(I.parseFragment('frame=42'), { frame: 42 });
  assert.deepStrictEqual(I.parseFragment('t=1:02.5&frame=7'), { t: 62.5, frame: 7 });
  assert.deepStrictEqual(I.parseFragment('L10'), {});
  assert.deepStrictEqual(I.parseFragment('t=1:75&frame=7'), { frame: 7 }, 'minutes or seconds past 59 are a typo');
  assert.deepStrictEqual(I.parseFragment('#t=50%25'), {}, 'a stray % does not throw');
  assert.deepStrictEqual(I.parseFragment('t=%E0%A4%A&frame=3'), { frame: 3 });
});

t('displayToSource matches the shader rotation', () => {
  // 4x2 source shown turned 90 degrees clockwise is 2x4. Display top-left shows source bottom-left.
  assert.deepStrictEqual(I.displayToSource(0, 0, 2, 4, 90, 4, 2), [0, 1]);
  assert.deepStrictEqual(I.displayToSource(1, 0, 2, 4, 90, 4, 2), [0, 0]);
  assert.deepStrictEqual(I.displayToSource(0, 3, 2, 4, 90, 4, 2), [3, 1]);
  assert.deepStrictEqual(I.displayToSource(0, 0, 4, 2, 180, 4, 2), [3, 1]);
  assert.deepStrictEqual(I.displayToSource(0, 0, 2, 4, 270, 4, 2), [3, 0]);
  assert.deepStrictEqual(I.displayToSource(3, 1, 4, 2, 0, 4, 2), [3, 1]);
});

t('yuvAt 8-bit 4:2:0 and 10-bit 4:2:2', () => {
  // 4x2 yuv420p: Y stride 4, U/V 2x1.
  const data = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 100, 101, 200, 201]);
  const f = { width: 4, height: 2, data, layout: [{ offset: 0, stride: 4 }, { offset: 8, stride: 2 }, { offset: 10, stride: 2 }] };
  assert.deepStrictEqual(I.yuvAt(f, 3, 1), { y: 7, u: 101, v: 201, depth: 8 });
  assert.deepStrictEqual(I.yuvAt(f, 0, 0), { y: 0, u: 100, v: 200, depth: 8 });
  assert.strictEqual(I.softFormat(f), 'yuv420p');
  // 2x2 yuv422p10 at a byte offset inside a bigger buffer.
  const words = new Uint16Array([999, 940, 64, 100, 512, 513, 300, 301]);
  const buf = new Uint8Array(4 + words.byteLength);
  buf.set(new Uint8Array(words.buffer), 4);
  const g = { width: 2, height: 2, depth: 10, cw: 1, ch: 0, data: buf.subarray(4), layout: [{ offset: 0, stride: 4 }, { offset: 8, stride: 2 }, { offset: 12, stride: 2 }] };
  assert.deepStrictEqual(I.yuvAt(g, 1, 1), { y: 100, u: 513, v: 301, depth: 10 });
  assert.strictEqual(I.softFormat(g), 'yuv422p10');
  // Detached data: no values.
  assert.strictEqual(I.yuvAt({ ...f, data: new Uint8Array(0) }, 0, 0), null);
});

t('vfSample', () => {
  // NV12 2x2 rect: Y plane 2x2 (stride 2), UV interleaved one pair.
  const nv = new Uint8Array([10, 11, 12, 13, 128, 129]);
  assert.deepStrictEqual(I.vfSample('NV12', nv, [{ offset: 0, stride: 2 }, { offset: 4, stride: 2 }], 1, 1), { y: 13, u: 128, v: 129, depth: 8 });
  const i420 = new Uint8Array([10, 11, 12, 13, 90, 240]);
  assert.deepStrictEqual(I.vfSample('I420', i420, [{ offset: 0, stride: 2 }, { offset: 4, stride: 1 }, { offset: 5, stride: 1 }], 0, 1), { y: 12, u: 90, v: 240, depth: 8 });
  assert.strictEqual(I.vfSample('RGBA', i420, [{ offset: 0, stride: 8 }], 0, 0), null);
});

t('HDR stats label', () => {
  const player = {
    queue: [], audio: [], queuedBytes: () => 0,
    meta: { width: 1920, height: 1080 },
    info: { video: { codec: 'hevc', colorTrc: 16 } },
    hdrOutput: { on: true },
  };
  for (const [trc, name] of [[16, 'PQ'], [18, 'HLG']]) {
    player.info.video.colorTrc = trc;
    assert.match(I.formatStats(player, 0).text, new RegExp(`^HDR\\s+${name} .* HDR output`, 'm'));
  }
});

finish(`inspect: ${n} groups passed`);
