#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: Save frame as PNG… writes the picture on
// screen as a browser download of the video's own pixels. Each clip is numbered (test/web/local-session.js), so every
// check decodes the downloaded PNG and reads the frame number off its pixels: frame 0 after open, a stepped frame and
// a frame after a seek, by S, by the stage's context menu and by Quick actions (/), from WebCodecs (H.264) and from the
// WebAssembly decoder (MPEG-4 Part 2). The PNG has the video's size and every pixel is the numbered picture's: no zoom
// or pan crop, no control, toast or menu burned in. After a replacement the PNG is the new file's (whose numbers start
// higher), never the old one's. The download's object URL is revoked a moment after the save, and at once on pagehide.
// Requests stay on the site (local-session.js's router fails the case otherwise).
//   npm ci && npm --prefix ui ci && npm run build && node test/web/frame-export.js [--no-build]

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, NUMBERED, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const W = 320;
const H = 180;
const BITS = 8;
const SEEK_KEY = '5';
const SEEK_FRAME = 60;
/** Clip B's frame N shows N + B_OFFSET: a PNG of A's frames can never pass as B's. */
const B_OFFSET = 100;
const B_NUMBERED = NUMBERED.replace(/floor\(N\//, `floor((N+${B_OFFSET})/`);

/** PNG signature and IHDR size, read off the bytes. */
function pngSize(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(sig), 'the download is not a PNG');
  assert.strictEqual(buf.toString('latin1', 12, 16), 'IHDR', 'no IHDR after the signature');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * Decodes the PNG in the page and reads it as a numbered picture: the number, and how many pixels are not what that
 * number's picture holds (grey above 15 % and below 85 %, black or white bands between).
 */
function readPng(page, buf) {
  return page.evaluate(async ({ b64, bits }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    const { data, width, height } = g.getImageData(0, 0, bmp.width, bmp.height);
    /** The farthest of R, G and B from `v`: a coloured overlay is off even where its luma matches. */
    const dist = (x, y, v) => { const i = 4 * (y * width + x); return Math.max(...[0, 1, 2].map((c) => Math.abs(data[i + c] - v))); };
    let n = 0;
    for (let k = 0; k < bits; k++) {
      const x = Math.floor((k + 0.5) * width / bits);
      if (dist(x, Math.floor(height / 2), 0) > 128) n |= 1 << k;
    }
    let off = 0;
    for (let y = 0; y < height; y++) {
      const inside = y > height * 0.15 && y < height * 0.85;
      if (Math.abs(y - height * 0.15) < 3 || Math.abs(y - height * 0.85) < 3) continue;
      for (let x = 0; x < width; x++) {
        const k = Math.floor(x * bits / width);
        // Codec ringing at a band's edges.
        if (inside && (Math.abs(x - Math.round(k * width / bits)) < 3 || Math.abs(x - Math.round((k + 1) * width / bits)) < 3)) continue;
        const want = !inside ? 130 : (n >> k) & 1 ? 255 : 0;
        if (dist(x, y, want) > 40) off++;
      }
    }
    return { n, off, width, height };
  }, { b64: buf.toString('base64'), bits: BITS });
}

/** Runs `trigger`, waits for the browser download and returns its name and bytes. */
async function download(p, trigger) {
  const [dl] = await Promise.all([p.page.waitForEvent('download', { timeout: 15000 }), trigger()]);
  const file = await dl.path();
  assert.ok(file, `the download failed: ${await dl.failure()}`);
  return { name: dl.suggestedFilename(), bytes: fs.readFileSync(file) };
}

const BY = {
  S: (p) => p.page.keyboard.press('s'),
  'the context menu': async (p) => {
    const box = await stageBox(p);
    await p.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
    await p.page.getByRole('menuitem', { name: /^Save frame as PNG…/ }).click();
  },
  'Quick actions': async (p) => {
    await p.page.keyboard.press('/');
    await p.page.getByPlaceholder('Type a command…').fill('Save frame');
    await p.page.getByRole('option', { name: /Save frame as PNG…/ }).click();
  },
};

/** The largest visible canvas: the stage's picture. */
async function stageBox(p) {
  const box = await p.page.evaluate(() => {
    let best = null;
    for (const c of document.querySelectorAll('canvas')) {
      const r = c.getBoundingClientRect();
      if (getComputedStyle(c).visibility === 'hidden') continue;
      if (!best || r.width * r.height > best.width * best.height) best = { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    return best;
  });
  assert.ok(box, 'no picture on the stage');
  return box;
}

/** Saves the frame through `how` and checks the PNG is the clean, full-size picture of frame `n`. */
async function savedIs(p, how, n, what) {
  const { name, bytes } = await download(p, () => BY[how](p));
  assert.strictEqual(name, `frame-${n % B_OFFSET + 1}.png`, `${what}: the file name`);
  assert.deepStrictEqual(pngSize(bytes), { width: W, height: H }, `${what}: the PNG is not the video's size`);
  const got = await readPng(p.page, bytes);
  assert.strictEqual(got.n, n, `${what}: the PNG shows frame ${got.n}, the screen ${n}`);
  assert.ok(got.off < W * H * 0.002, `${what}: ${got.off} of ${W * H} pixels are not the numbered picture's (crop or overlay)`);
}

/** Before any page script: records the PNG object URLs the page makes and every URL it revokes. */
function urlLog() {
  const made = [];
  const revoked = [];
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (b) => { const u = create(b); if (b && b.type === 'image/png') made.push(u); return u; };
  URL.revokeObjectURL = (u) => { revoked.push(u); return revoke(u); };
  Object.defineProperty(window, '__vpeUrls', { value: { made, revoked } });
}

/** Next frame from frame 0 to `n`, paused. */
async function stepTo(p, n) {
  for (let i = 1; i <= n; i++) {
    await p.button('Next frame').click();
    await p.until((x) => x === i, `Next frame to ${i}`);
  }
  await p.settledAt(n, `stepped to ${n}`);
}

function checksOf(a, b) {
  return (p) => [
    [`${a.name}: frame 0 after open, saved by S`, async () => {
      await chooseFile(p, a.file);
      await p.settledAt(0, 'after open');
      await savedIs(p, 'S', 0, 'frame 0 by S');
      await p.page.waitForFunction(() => __vpeUrls.made.length === 1 && __vpeUrls.revoked.includes(__vpeUrls.made[0]), null, { timeout: 3000 })
        .catch(() => assert.fail('the download\'s object URL was not revoked after the save'));
    }],
    ['a stepped frame, saved by the context menu', async () => {
      await stepTo(p, 3);
      await savedIs(p, 'the context menu', 3, 'frame 3 by the context menu');
    }],
    [`a frame after a seek (${SEEK_KEY}), saved by Quick actions and by S`, async () => {
      await p.page.keyboard.press(SEEK_KEY);
      await p.settledAt(SEEK_FRAME, `after the seek to ${SEEK_KEY}0 %`);
      await savedIs(p, 'Quick actions', SEEK_FRAME, `frame ${SEEK_FRAME} by Quick actions`);
      await savedIs(p, 'S', SEEK_FRAME, `frame ${SEEK_FRAME} by S`);
    }],
    ['zoomed in 3x and panned, with the controls showing: the PNG is the whole picture, nothing on it', async () => {
      for (let i = 0; i < 5; i++) await p.page.keyboard.press('+');
      const box = await stageBox(p);
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      await p.page.mouse.move(cx, cy);
      await p.page.mouse.down();
      await p.page.mouse.move(cx + box.width / 5, cy + box.height / 6, { steps: 8 });
      await p.page.mouse.up();
      await savedIs(p, 'S', SEEK_FRAME, 'zoomed and panned');
      for (let i = 0; i < 5; i++) await p.page.keyboard.press('-');
      await p.settledAt(SEEK_FRAME, 'zoomed back out');
    }],
    [`replaced by ${b.name} after a seek: the PNG is the new file's frame, never the old one's`, async () => {
      await chooseFile(p, b.file);
      await p.until((x) => x === B_OFFSET, `${b.name} frame 0 (shows ${B_OFFSET})`);
      await savedIs(p, 'S', B_OFFSET, `${b.name} frame 0`);
      await p.button('Next frame').click();
      await p.until((x) => x === B_OFFSET + 1, `${b.name} Next frame`);
      await savedIs(p, 'the context menu', B_OFFSET + 1, `${b.name} frame 1`);
    }],
    ['pagehide right after a save revokes its object URL at once', async () => {
      const count = await p.page.evaluate(() => __vpeUrls.made.length);
      await p.page.keyboard.press('s');
      await p.page.waitForFunction((n) => __vpeUrls.made.length > n, count, { timeout: 5000 });
      const r = await p.page.evaluate(() => {
        const u = __vpeUrls.made.at(-1);
        const before = __vpeUrls.revoked.includes(u);
        window.dispatchEvent(new Event('pagehide'));
        return { before, after: __vpeUrls.revoked.includes(u) };
      });
      assert.deepStrictEqual(r, { before: false, after: true }, 'pagehide left the download\'s object URL alive');
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-png-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const clips = CLIPS.map((c) => ({ ...c, file: makeClip(dir, c) }));
    const offset = (c) => ({ ...c, name: c.name.replace('numbered_', 'offset_'), vf: B_NUMBERED });
    const later = clips.map((c) => ({ ...offset(c), file: makeClip(dir, offset(c)) }));
    const [h264, mpeg4] = clips;
    const [h264B, mpeg4B] = later;
    for (const [a, b] of [[h264, mpeg4B], [mpeg4, h264B]]) {
      const name = `${a.name} -> ${b.name}`;
      console.log(name);
      problems.push(...(await runCase(browser, null, null, checksOf(a, b), { init: [urlLog] })).map((n) => `${name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web frame export: ${problems.length} failed` : 'web frame export: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web frame export: ${e && e.stack || e}`); process.exitCode = 1; });
}
