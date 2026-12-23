'use strict';
// Exact frames during reduced-quality playback: real extraction by src/exact_frame.js and media/exactframe.js
// (page: one request at a time, cache per frame). Arguments and the cancellable run: test/vitest/exact-frame.test.ts.
// A real ffmpeg is used for the picture itself when it is on PATH (the test skips that part otherwise).
const { finish } = require('../lib/finish');
const { removeTempDir } = require('../lib/remove-temp-dir');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const { ExactFrameGrabber } = require('../../src/exact_frame');
const { exactPixel } = require('../../media/dist/playback-core').inspect;
const { load, webviewConfig } = require('./mock_vscode');

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const opts = (over = {}) => ({ tools: { ffmpeg: 'ffmpeg' }, file: 'clip.mp4', t: 1.5, video: { index: 0, width: 1920, height: 1080 }, page: 1, isCurrent: () => true, ...over });

function haveFfmpeg() {
  const r = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  return !r.error && r.status === 0;
}

async function nativeSession(file, height) {
  const h = load({ settings: {
    'videoPreviewEnhanced.decoder': 'ffmpeg',
    'videoPreviewEnhanced.gpuDecoding': false,
    'videoPreviewEnhanced.transcode': 'off',
    'videoPreviewEnhanced.nativeMaxHeight': height,
  }, setup: (vscode) => { vscode.env.remoteName = 'wsl'; } });
  const s = h.open(file);
  try {
    await s.send({ type: 'ready' });
    assert.ok(s.cfg().clips[0].native, 'native ffmpeg plays it');
    await s.send({ type: 'nd', m: { type: 'open' } });
    const streams = s.posted.find((m) => m.type === 'nd' && m.m.type === 'streams').m.info.video;
    assert.equal(streams.height, height);
    await s.send({ type: 'grabExactFrame', page: webviewConfig(s.panel.webview).page, reqId: 1, t: 1 });
    return s.posted.find((m) => m.type === 'exactFrame' && m.reqId === 1);
  } finally {
    s.panel.dispose();
    h.dispose();
  }
}

async function real() {
  if (!haveFfmpeg()) { console.log('exact_frame: ffmpeg not on PATH, real extraction skipped'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-exact-'));
  try {
    const file = path.join(dir, 'clip.mp4');
    // 3 s of a counting test picture, 96x64, 10 fps: the frame at 1.0 s is frame 10 (0-based).
    const mk = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=3', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-g', '30', file], { windowsHide: true });
    if (mk.status !== 0) { console.log('exact_frame: no libx264 to make the clip, real extraction skipped'); return; }
    const video = { index: 0, width: 96, height: 64, colorSpace: '' };
    const g = new ExactFrameGrabber();
    const a = await g.grab(opts({ tools: { ffmpeg: 'ffmpeg' }, file, t: 1.0, video }));
    assert.ok(a.png && a.png.length > 100, a.error);
    assert.deepEqual([a.w, a.h], [96, 64]);
    const b = await g.grab(opts({ tools: { ffmpeg: 'ffmpeg' }, file, t: 2.0, video }));
    assert.ok(!a.png.equals(b.png), 'another time gives another picture');
    const again = await g.grab(opts({ tools: { ffmpeg: 'ffmpeg' }, file, t: 1.0, video }));
    assert.ok(again.png.equals(a.png), 'the same time gives the same picture');
    const native = await nativeSession(file, 32);
    assert.deepEqual([native.w, native.h], [96, 64], native.error);
    assert.deepEqual(Buffer.from(native.png), a.png, 'downscaled playback grabs the original picture');
    const fullSize = await nativeSession(file, 64);
    assert.equal(fullSize.error, 'exact frames are for Live transcode or downscaled native ffmpeg of a video file');
    // VFR hold: frames at 0, .1, .2 then a gap to .7. Live transcode shows frame .2 at .3 to .6; not the one at .7.
    const vfr = path.join(dir, 'vfr.mp4');
    const mv = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=10:duration=3', '-vf', "select='not(between(n,3,6))'", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-g', '30', vfr], { windowsHide: true });
    assert.equal(mv.status, 0);
    const at = (t) => g.grab(opts({ tools: { ffmpeg: 'ffmpeg' }, file: vfr, t, video }));
    const held = await at(0.2);
    for (const t of [0.3, 0.45, 0.6]) assert.ok((await at(t)).png.equals(held.png), `the held frame at ${t} s`);
    const next = await at(0.7);
    assert.ok(!next.png.equals(held.png), 'the frame after the gap is another one');
    assert.ok(!(await at(0.1)).png.equals(held.png));
    assert.ok((await at(0.2 + 0.0004)).png.equals(held.png));
    // Turned 90°: the picture is 64x96.
    const r90 = await g.grab(opts({ tools: { ffmpeg: 'ffmpeg' }, file, t: 1.0, video, rotation: 90 }));
    assert.deepEqual([r90.w, r90.h], [64, 96]);
  } finally {
    removeTempDir(dir);
  }
}

/** The page half: media/exactframe.js in a bare context. */
async function page() {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'exactframe.js'), 'utf8');
  const ctx = { setTimeout, clearTimeout, console, module: undefined };
  vm.createContext(ctx);
  vm.runInContext(`${src}\nthis.out = VpeExact;`, ctx);
  const { create, available, failureText } = ctx.out;
  const native = { nativeLossy: true, currentTime: () => 1.5, shownMarkTime: () => 0 };
  const live = { ...native, remoteStream: true };
  for (const player of [native, live]) {
    assert.ok(available(player, {}));
    assert.ok(!available(player, { url: {} }));
    assert.ok(!available(player, { sequence: true }));
  }
  assert.ok(!available({ nativeLossy: false }, {}));
  assert.equal(failureText(live, 'HDR'), 'Exact frame unavailable (HDR); showing live-transcode pixels');
  assert.equal(failureText(native, 'HDR'), 'Exact frame unavailable (HDR); showing reduced-resolution pixels');
  const posted = [];
  const toasts = [];
  let closed = 0;
  const x = create({
    page: 7, post: (m) => posted.push(m), toast: (t) => toasts.push(t),
    decode: async (png) => ({ width: 1, height: 1, close() { closed++; } }),
  });
  const reply = (m) => x.onReply({ page: 7, w: 1, h: 1, png: PNG_1x1, ...m });

  const g1 = x.grab('a', 1.5, { notify: false });
  assert.equal(JSON.stringify(posted[0]), JSON.stringify({ type: 'grabExactFrame', page: 7, reqId: 1, t: 1.5 }));
  assert.ok(x.inflight('a'));
  await reply({ reqId: 99 }); // another request's answer: ignored
  await x.onReply({ page: 6, reqId: 1, png: PNG_1x1 }); // another page's answer: ignored
  assert.ok(x.inflight('a'));
  await reply({ reqId: 1 });
  const a = await g1;
  assert.equal(a.w, 1);
  assert.equal(x.peek('a'), a, 'cached for the paused frame');
  assert.equal(await x.grab('a', 1.5), a, 'no second request for the same frame');
  assert.equal(posted.length, 1);
  assert.equal(x.peek('b'), null);

  // A newer frame supersedes a request in flight (the older promise resolves null).
  const gb = x.grab('b', 2, { notify: false });
  const gc = x.grab('c', 3, { notify: false });
  assert.equal(await gb, null);
  await reply({ reqId: 3 });
  assert.equal((await gc).w, 1);
  assert.equal(closed, 1, 'the replaced picture is released');

  // Failure is remembered for that frame; the host's error text is returned.
  const gd = x.grab('d', 4, { notify: false });
  await x.onReply({ page: 7, reqId: 4, error: 'HDR' });
  assert.equal((await gd).error, 'HDR');
  assert.ok(x.failed('d'));
  assert.ok(!x.failed('c'));

  // invalidate (play, seek, close): picture gone, request dropped.
  x.invalidate();
  assert.equal(x.peek('c'), null);
  assert.ok(!x.failed('d'));
  const ge = x.grab('e', 5, { notify: false });
  x.invalidate();
  assert.equal(await ge, null);

  // The host's error and a page-side timeout both record the failed frame (no retry loop) and say so once.
  const fails = [];
  const timers = [];
  const z = create({
    page: 3, post: () => {}, onFail: (k, e) => fails.push([k, e]), decode: async () => ({ width: 1, height: 1 }),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
  });
  const gz = z.grab('k', 1, { notify: false });
  timers.find((t) => t.ms === ctx.out.GIVE_UP_MS).fn();
  assert.equal((await gz).error, 'no answer from the extension host');
  assert.ok(z.failed('k'));
  assert.ok(!z.inflight('k'));
  assert.equal(JSON.stringify(fails), JSON.stringify([['k', 'no answer from the extension host']]));
  const gz2 = z.grab('m', 2, { notify: false });
  await z.onReply({ page: 3, reqId: 2, error: 'HDR' });
  await gz2;
  assert.equal(fails.length, 2);
  assert.equal(fails[1][1], 'HDR');
  // The source's matrix rides along for the scopes.
  const gz3 = z.grab('n', 3, { notify: false });
  await z.onReply({ page: 3, reqId: 3, png: PNG_1x1, w: 1, h: 1, matrix: 'bt2020' });
  assert.equal((await gz3).matrix, 2020);

  // The inspector maps the fractional pointer place straight into the exact picture (one rounding).
  assert.deepEqual(exactPixel(480.75 / 1920, 10.5 / 1080, 3840, 2160), [961, 21], 'odd columns of a 4K source are reachable');
  assert.deepEqual(exactPixel(1, 1, 3840, 2160), [3839, 2159]);
  assert.deepEqual(exactPixel(-0.1, 0, 10, 10), [0, 0]);

  // A slow grab says so once; a fast one does not.
  const y = create({ page: 1, post: () => {}, toast: (t) => toasts.push(t), decode: async () => ({ width: 1, height: 1 }) });
  const gs = y.grab('s', 1);
  await tick(320);
  assert.equal(JSON.stringify(toasts), JSON.stringify(['Fetching exact frame…']));
  await y.onReply({ page: 1, reqId: 1, png: PNG_1x1, w: 1, h: 1 });
  await gs;
  toasts.length = 0;
  const gf = y.grab('f', 2);
  await y.onReply({ page: 1, reqId: 2, png: PNG_1x1, w: 1, h: 1 });
  await gf;
  await tick(320);
  assert.equal(JSON.stringify(toasts), JSON.stringify([]));
}

(async () => {
  await real();
  await page();
  finish('exact_frame_test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
