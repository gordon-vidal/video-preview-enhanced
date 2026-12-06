'use strict';
// node test/run.js unit --grep no_video_guard: test/lib/no_video_guard.js, which the millisecond UI tests use instead of
// a wall-clock budget: it fails a run that waited on a real timer or loaded a decoder, and passes a slow one.
const assert = require('assert');
const { finish } = require('../lib/finish');
const { guardNoVideo } = require('../lib/no_video_guard');

(async () => {
  const guard = guardNoVideo();
  await new Promise((r) => setImmediate(r));
  const skipped = setTimeout(() => {}, 10);
  clearTimeout(skipped);
  const busyUntil = Date.now() + 50;
  while (Date.now() < busyUntil) { /* a slow machine */ }
  assert.doesNotThrow(() => guard.assertNoVideo('immediate ticks and a cleared timer', { backstopMs: 30000 }));

  await new Promise((r) => setTimeout(r, 1));
  assert.throws(() => guard.assertNoVideo('a real timer wait'), /no timer ran/);

  const decoding = guardNoVideo();
  const engine = require.resolve('../../media/engine');
  require.cache[engine] = new (require('module'))(engine);
  assert.throws(() => decoding.assertNoVideo('the engine loaded'), /no decoder module loaded/);
  delete require.cache[engine];

  const slow = guardNoVideo();
  assert.throws(() => slow.assertNoVideo('a hang', { backstopMs: -1 }), /backstop/);
  finish('no video guard: ok (timer waits, decoder modules and the backstop are caught; slowness alone is not)');
})().catch((e) => { console.error(e); process.exit(1); });
