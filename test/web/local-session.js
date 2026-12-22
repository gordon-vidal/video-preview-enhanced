#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium, playing a file from this computer through
// the real session and engine: the file goes in through the browser's file chooser, opened by the visible Open video…
// button (by pointer, and by Tab then Enter or Space on a renderer slowed sixfold), and only the player's visible controls drive it. Each clip is numbered (frame N shows N in binary as eight black or white bands), so every check
// reads the number off the picture on screen, not the clock: no picture shows while the file's reads are held back,
// frame 0 once they go on; Next frame then Previous frame while paused show N, N+1 and N again, and so does the plain
// wheel over the paused picture, while it does nothing over the bars beside it; Play moves the picture
// on and Pause holds it; End and Home show the last and first frame and stepping past them stays there. An H.264 clip
// plays on the GPU through WebCodecs and an MPEG-4 Part 2 clip through the WebAssembly decoder (the info panel says which).
// Two variable-rate clips (15, then 30, then 60 fps; H.264 and MPEG-4 Part 2) step by the file's own pictures: one at
// a time across each rate change, eight quick clicks eight pictures, steps pressed while a seek waits to be drawn count
// from the picture it lands on, a speed change after a step between two pictures of one frame number leaves the
// picture alone, and a seek from far away then +1, -1, -1, +1 lands on the neighbours of where it landed.
// After a reload in the same browser, a file other than the one paused past 0.5 s starts at frame 0, not at its place.
// The player's page (/frame-by-frame-player) is served from apps/web/dist by Playwright's router with
// apps/web/public/_headers applied, which also records every request: none may leave the site, carry the file's name or carry a body, and no request may fail or console error appear. The clips are made with ffmpeg in a temporary folder and never enter dist/ or the VSIX.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/local-session.js [--no-build]
// Chromium for Playwright, once per machine: cd ui && npx playwright install chromium

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb, OUT, PLAYER } = require('../../tools/build-web');
const { LIBAV_LOG } = require('../lib/libav-log');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { fileUnder, headersFor, parseHeaders, typeOf } = require('../../tools/static-site');

const ROOT = path.resolve(__dirname, '..', '..');
// localhost is a secure context (WebCodecs needs one); the router answers it, so nothing listens on the port.
const ORIGIN = 'http://localhost:41730';
const FPS = 30;
const FRAMES = 120;
const BITS = 8;
const HOLD_MS = 1000;
const CPU_SLOWDOWN = 6;

/** Frame N: rows 15-85 % hold N in binary, bit k in the k-th eighth from the left (white = 1); grey bands above and below. */
const NUMBERED = `geq=lum='if(gt(Y\\,H*0.15)*lt(Y\\,H*0.85)\\,if(mod(floor(N/pow(2\\,floor(X*${BITS}/W)))\\,2)\\,235\\,16)\\,128)':cb=128:cr=128`;
const H264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '0', '-crf', '10'];
const MPEG4 = ['-c:v', 'mpeg4', '-q:v', '2', '-g', '30'];
const CLIPS = [
  { name: 'numbered_h264.mp4', codec: H264 },
  { name: 'numbered_mpeg4.mp4', codec: MPEG4, software: true },
];
/** 105 numbered pictures at 15, then 30, then 60 fps (pictures 0-14, 15-44, 45-104): a step must reach every one. */
const VFR = ['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=60', '-frames:v', '105', '-vf',
  `${NUMBERED},setpts='if(lt(N\\,15)\\,4*N\\,if(lt(N\\,45)\\,60+2*(N-15)\\,120+(N-45)))'`, '-fps_mode', 'passthrough', '-enc_time_base', '1/60'];
const VFR_CLIPS = [{ name: 'vfr_h264.mp4', codec: H264, vfr: true }, { name: 'vfr_mpeg4.mp4', codec: MPEG4, vfr: true }];

function makeClip(dir, clip) {
  const file = path.join(dir, clip.name);
  const ff = process.env.VPE_FFMPEG || 'ffmpeg';
  const input = clip.input || (clip.vfr ? VFR : ['-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=${FPS}:d=${FRAMES / FPS}`, '-vf', clip.vf || NUMBERED]);
  const r = spawnSync(ff, ['-v', 'error', '-y', ...input, ...clip.codec, file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`${ff} could not make ${clip.name}: ${r.error ? r.error.message : r.stderr}`);
  return file;
}

function playwright() {
  for (const p of [path.join(ROOT, 'ui', 'node_modules', 'playwright'), path.join(ROOT, 'ui', 'node_modules', 'playwright-core')]) {
    try { return require(p); } catch { /* next */ }
  }
  throw new Error('Playwright is missing: run `npm --prefix ui ci` (this test reuses ui/node_modules/playwright)');
}

/** Before any page script: `__vpeReads.hold()` keeps every Blob read (the file's slices) waiting until `release()`. */
function readGate() {
  const read = Blob.prototype.arrayBuffer;
  let held = null;
  let waiting = 0;
  Object.defineProperty(window, '__vpeReads', {
    value: {
      hold() { if (!held) { let go; held = new Promise((r) => { go = r; }); held.go = go; } },
      release() { const h = held; held = null; if (h) h.go(); },
      get waiting() { return waiting; },
    },
  });
  Blob.prototype.arrayBuffer = function () {
    if (!held) return read.call(this);
    waiting++;
    return held.then(() => { waiting--; return read.call(this); });
  };
  // `__vpeFrames.hold()` keeps the page's animation frames, so no picture is drawn (or confirmed), until `release()`.
  const raf = window.requestAnimationFrame.bind(window);
  let frames = null;
  window.requestAnimationFrame = (cb) => (frames ? frames.push(cb) : raf(cb));
  Object.defineProperty(window, '__vpeFrames', {
    value: {
      hold() { frames = frames || []; },
      release() { const q = frames || []; frames = null; for (const cb of q) raf(cb); },
      get held() { return frames ? frames.length : 0; },
    },
  });
}

/** "1:02.50", "0:00.00 / 0:04.00" -> seconds. */
function seconds(text) {
  const m = /(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/.exec(String(text || ''));
  return m ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
}

class Player {
  constructor(page) { this.page = page; }

  button(name) { return this.page.getByRole('button', { name, exact: true }); }

  openButton() { return this.button('Open video…'); }

  async clock() {
    const text = await this.page.locator('#vpe-svelte [data-timecode]').innerText();
    const [now, dur] = text.split('/');
    return { now: seconds(now), dur: seconds(dur), text };
  }

  /**
   * The number on the largest visible canvas as the screen shows it (a screenshot, so WebGL and 2D read the same), or
   * null while it is not a clean numbered picture (none yet, mid-scale, a blend of two frames).
   */
  async shown() {
    const box = await this.page.evaluate(() => {
      let best = null;
      for (const c of document.querySelectorAll('canvas')) {
        const r = c.getBoundingClientRect();
        const s = getComputedStyle(c);
        if (r.width < 8 || r.height < 8 || s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) continue;
        if (!best || r.width * r.height > best.width * best.height) best = { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      if (!best) return null;
      const x = Math.max(0, best.x), y = Math.max(0, best.y);
      return { x, y, width: Math.min(innerWidth - x, best.width), height: Math.min(innerHeight - y, best.height) };
    });
    if (!box || box.width < 32 || box.height < 32) return null;
    const png = await this.page.screenshot({ clip: box, type: 'png' });
    return this.page.evaluate(async ({ b64, bits }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = new OffscreenCanvas(img.width, img.height);
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const { data, width, height } = g.getImageData(0, 0, img.width, img.height);
      const luma = (x, y) => { const i = 4 * (Math.round(y) * width + Math.round(x)); return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]; };
      // The picture's edges: where the grey band runs (the canvas may be letterboxed inside its box).
      const grey = (x) => Math.abs(luma(x, height * 0.07) - 128) < 40;
      let left = 0, right = width - 1;
      while (left < width && !grey(left)) left++;
      while (right > left && !grey(right)) right--;
      const w = right - left + 1;
      if (w < bits * 4) return null;
      let n = 0;
      for (let k = 0; k < bits; k++) {
        const x = left + (k + 0.5) * (w / bits);
        const ys = [0.3, 0.5, 0.7].map((f) => luma(x, height * f));
        if (ys.every((y) => y > 170)) n |= 1 << k;
        else if (!ys.every((y) => y < 70)) return null;
      }
      return n;
    }, { b64: png.toString('base64'), bits: BITS });
  }

  /** The share of an element's on-screen pixels brighter than its dark background. */
  async litShare(locator) {
    const png = await locator.screenshot({ type: 'png' });
    return this.page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = new OffscreenCanvas(img.width, img.height);
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, img.width, img.height).data;
      let lit = 0;
      for (let i = 0; i < d.length; i += 4) if (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2] > 60) lit++;
      return lit / (d.length / 4);
    }, png.toString('base64'));
  }

  /** Polls what is shown until `ok(n)`; throws with the last picture after `timeout`. */
  async until(ok, what, timeout = 10000) {
    const t0 = Date.now();
    let n = null;
    for (;;) {
      n = await this.shown();
      if (n !== null && ok(n)) return n;
      if (Date.now() - t0 > timeout) assert.fail(`timed out after ${timeout} ms waiting for ${what} (picture shows ${n === null ? 'no clean number' : n}; clock ${(await this.clock()).text})`);
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  /** Waits for picture `n`, then checks it stays and the clock agrees: a paused, settled frame. */
  async settledAt(n, what) {
    await this.stays(n, what);
    const { now, text } = await this.clock();
    assert.strictEqual(Math.round(now * FPS), n, `${what}: the clock says ${text}, the picture ${n}`);
  }

  /** Waits for picture `n` and checks it stays (the clock of a variable-rate clip is not its picture number). */
  async stays(n, what, ms = 300) {
    await this.until((x) => x === n, `${what}: picture ${n}`);
    await new Promise((r) => setTimeout(r, ms));
    assert.strictEqual(await this.shown(), n, `${what}: picture ${n} did not stay`);
  }

  /** Clicks a frame button once per expected picture, each time waiting for that picture alone. */
  async walk(button, pictures, what) {
    for (const n of pictures) {
      await this.button(button).click();
      await this.stays(n, `${what}, ${button}`, 150);
    }
  }

  /** The picture a digit key (0-90 %) seeks to. */
  async seekKey(digit, what) {
    await this.page.keyboard.press(digit);
    return this.settle(what);
  }

  /** The picture once it stops changing. */
  async settle(what) {
    let a = await this.until(() => true, what);
    for (let b = null; b !== a; a = b ?? a) {
      await new Promise((r) => setTimeout(r, 300));
      b = await this.shown();
      if (b === a) break;
    }
    return a;
  }
}

const range = (from, to) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + Math.sign(to - from) * i);

/** Variable rate: Next and Previous frame reach every source picture, cold or warm, one at a time or in a burst. */
function vfrChecksOf(p, file) {
  return [
    ['opens on picture 0', async () => {
      await chooseFile(p, file);
      await p.stays(0, 'after open');
    }],
    ['Next frame walks the 15 fps stretch into 30 fps one picture at a time', async () => {
      await p.walk('Next frame', range(1, 17), 'from 0');
    }],
    ['steps while a seek waits to be drawn count from the picture it lands on', async () => {
      await p.page.keyboard.press('Home');
      await p.stays(0, 'Home');
      await p.page.evaluate(() => window.__vpeFrames.hold());
      try {
        await p.page.keyboard.press('9');
        await p.button('Next frame').click();
        await p.button('Next frame').click();
        assert.ok(await p.page.evaluate(() => window.__vpeFrames.held) > 0, 'the seek asked for no frame');
        assert.strictEqual(await p.shown(), 0, 'the seek was drawn before the steps: nothing waited');
      } finally {
        await p.page.evaluate(() => window.__vpeFrames.release());
      }
      const stepped = await p.settle('seek then two steps');
      await p.page.keyboard.press('Home');
      await p.stays(0, 'Home again');
      const landed = await p.seekKey('9', 'the seek alone');
      assert.ok(landed > 45, `the 90 % seek lands in the 60 fps stretch, not on ${landed}`);
      assert.strictEqual(stepped, landed + 2, 'two steps from the picture the seek lands on');
    }],
    ['Next frame across 30 to 60 fps shows 43 to 50, Previous frame 50 back to 43', async () => {
      const from = await p.seekKey('5', 'the 50 % seek');
      assert.ok(from >= 15 && from < 43, `the 50 % seek lands in the 30 fps stretch, not on ${from}`);
      await p.walk('Next frame', range(from + 1, 50), `from ${from}`);
      await p.walk('Previous frame', range(49, 38), 'from 50');
    }],
    ['eight rapid Next frame clicks from 38 show 46', async () => {
      for (let i = 0; i < 8; i++) await p.button('Next frame').click();
      await p.stays(46, 'eight clicks from 38');
    }],
    ['a cold seek into 60 fps, then +1, -1, -1, +1', async () => {
      await p.page.keyboard.press('End');
      await p.stays(104, 'End');
      await p.walk('Previous frame', [103], 'from the end');
      await p.walk('Next frame', [104], 'two pictures in the last nominal slot');
      // A speed change then must not seek back to the frame number 103 and 104 share.
      for (const key of [']', '[']) {
        await p.page.keyboard.press(key);
        await p.stays(104, `${key} after a step within one frame number`, 400);
      }
      const n = await p.seekKey('8', 'the 80 % seek');
      assert.ok(n > 46 && n < 103, `the 80 % seek lands in the 60 fps stretch, not on ${n}`);
      await p.walk('Next frame', [n + 1], 'cold');
      await p.walk('Previous frame', [n, n - 1], 'cold');
      await p.walk('Next frame', [n], 'cold');
    }],
  ];
}

/** One page, one file, every check in order; each throws on failure. */
function checksOf(p, clip, file, requests) {
  return [
    ['the Open video… button is reached by Tab and opens the chooser on Enter and on Space; the input is not', async () => {
      const open = p.openButton();
      assert.strictEqual(await open.count(), 1, 'one Open video… button by role and name');
      assert.strictEqual(await p.page.locator('input[type=file]').evaluate((i) => i.tabIndex), -1, 'the hidden file input is not in the tab order');
      // A slow renderer, as on a busy CI runner: a keypress reaches the page before a lazily armed chooser interception.
      const cdp = await p.page.context().newCDPSession(p.page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_SLOWDOWN });
      try {
        for (const key of ['Enter', ' ']) {
          await p.page.evaluate(() => { document.activeElement?.blur(); });
          let reached = false;
          for (let i = 0; i < 200 && !reached; i++) {
            await p.page.keyboard.press('Tab');
            reached = await open.evaluate((b) => document.activeElement === b);
          }
          assert.ok(reached, 'Tab never reaches the Open video… button');
          await Promise.all([p.page.waitForEvent('filechooser', { timeout: 5000 }), p.page.keyboard.press(key)])
            .catch(() => assert.fail(`${key === ' ' ? 'Space' : key} on the focused button opened no file chooser`));
        }
      } finally {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        await cdp.detach();
      }
    }],
    ['opens through the Open video… button: no picture while its reads wait, then frame 0', async () => {
      await p.page.evaluate(() => window.__vpeReads.hold());
      await chooseFile(p, file);
      const t0 = Date.now();
      await p.page.waitForFunction(() => window.__vpeReads.waiting > 0, null, { timeout: 10000 })
        .catch(() => assert.fail('no read of the file began within 10 s: the page never opened it'));
      const held = [];
      while (Date.now() - t0 < HOLD_MS) held.push(await p.shown());
      await p.page.evaluate(() => window.__vpeReads.release());
      assert.deepStrictEqual(held.filter((n) => n !== null), [], `pictures shown before any byte of the file was read: ${held.join(', ')}`);
      await p.settledAt(0, 'after open');
      const { dur } = await p.clock();
      assert.ok(Math.abs(dur - FRAMES / FPS) < 0.05, `duration in the bar: ${dur}`);
    }],
    [`is played by ${clip.software ? 'the WebAssembly decoder' : 'WebCodecs'}`, async () => {
      await p.page.keyboard.press('i');
      await p.page.getByText('Played by', { exact: true }).waitFor({ timeout: 5000 });
      const text = await p.page.locator('body').innerText();
      await p.page.keyboard.press('Escape');
      const by = /Played by\s*\n\s*([^\n]+)/.exec(text);
      assert.ok(by, `no "Played by" in the info panel:\n${text.slice(0, 600)}`);
      console.log(`       the info panel: played by ${by[1]}`);
      if (clip.software) assert.match(by[1], /WebAssembly/);
      else assert.match(by[1], /^your GPU\b/);
    }],
    ['Next frame then Previous frame while paused show 0, 1, 0', async () => {
      await p.button('Next frame').click();
      await p.settledAt(1, 'Next frame');
      await p.button('Previous frame').click();
      await p.settledAt(0, 'Previous frame');
    }],
    ['Play moves the picture on and Pause holds it', async () => {
      await p.button('Play').click();
      const seen = new Set();
      await p.until((n) => { seen.add(n); return n >= 20; }, 'playback past frame 20', 15000);
      await p.button('Pause').click();
      await p.button('Play').waitFor({ timeout: 5000 });
      assert.ok(seen.size >= 3, `pictures seen while playing: ${[...seen].join(', ')}`);
      // A frame already in flight may still land after Pause: settle, then the picture must hold.
      let a = await p.until(() => true, 'a picture after Pause');
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const b = await p.shown();
        if (b === a) break;
        a = b;
      }
      await p.settledAt(a, 'paused');
      p.paused = a;
    }],
    ['Next frame then Previous frame mid-clip show N, N+1, N', async () => {
      const n = p.paused;
      assert.ok(n < FRAMES - 1, `paused at frame ${n}: no frame after it to step to`);
      await p.button('Next frame').click();
      await p.settledAt(n + 1, 'Next frame');
      await p.button('Previous frame').click();
      await p.settledAt(n, 'Previous frame');
    }],
    ['the plain wheel over the paused picture steps a frame each way; over the bars it does not', async () => {
      const n = p.paused;
      const spots = await p.page.evaluate(() => {
        const stage = document.querySelector('#vpe-svelte [data-stage]').getBoundingClientRect();
        const c = document.querySelector('#vpe-svelte [data-canvas-slot] canvas');
        const r = c.getBoundingClientRect();
        const s = Math.min(r.width / c.width, r.height / c.height);
        const w = c.width * s, h = c.height * s;
        const pic = { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, w, h };
        const midY = stage.top + stage.height / 2, midX = stage.left + stage.width / 2;
        const bar = pic.left - stage.left > 8 ? { x: stage.left + (pic.left - stage.left) / 2, y: midY }
          : pic.top - stage.top > 8 ? { x: midX, y: pic.top + pic.h + (stage.bottom - pic.top - pic.h) / 2 } : null;
        return { picture: { x: pic.left + w / 2, y: pic.top + h / 2 }, bar };
      });
      assert.ok(spots.bar, 'the 16:9 clip shows no bars in this window: nothing to check beside the picture');
      await p.page.mouse.move(spots.picture.x, spots.picture.y);
      await p.page.mouse.wheel(0, 100);
      await p.settledAt(n + 1, 'wheel down');
      await p.page.mouse.wheel(0, -100);
      await p.settledAt(n, 'wheel up');
      await p.page.mouse.move(spots.bar.x, spots.bar.y);
      await p.page.mouse.wheel(0, 100);
      await new Promise((r) => setTimeout(r, 500));
      await p.settledAt(n, 'wheel over the bars');
    }],
    ['End shows the last frame; Next frame stays there', async () => {
      await p.page.keyboard.press('End');
      await p.settledAt(FRAMES - 1, 'End');
      await p.button('Next frame').click();
      await new Promise((r) => setTimeout(r, 500));
      await p.settledAt(FRAMES - 1, 'Next frame at the end');
    }],
    ['Home shows the first frame; Previous frame stays there', async () => {
      await p.page.keyboard.press('Home');
      await p.settledAt(0, 'Home');
      await p.button('Previous frame').click();
      await new Promise((r) => setTimeout(r, 500));
      await p.settledAt(0, 'Previous frame at the start');
    }],
    ['Scopes (W) draw the waveform with the classic scopes widget the page reads by name', async () => {
      await p.page.keyboard.press('w');
      const view = p.page.locator('#vpe-svelte [data-scopes-view]');
      await view.waitFor({ timeout: 5000 });
      let lit = 0;
      for (let t0 = Date.now(); Date.now() - t0 < 5000 && lit < 0.002; await new Promise((r) => setTimeout(r, 100))) lit = await p.litShare(view);
      await p.page.keyboard.press('w');
      assert.ok(lit >= 0.002, `the waveform stays empty (${(lit * 100).toFixed(2)} % lit): no VpeScopes reached the page (a classic script const, not on window)`);
    }],
    ['no request leaves the site or names the file', async () => {
      assert.ok(requests.length > 0, 'the router saw no request');
      const offsite = requests.filter((u) => !u.startsWith(`${ORIGIN}/`) && !/^(blob|data):/.test(u));
      assert.deepStrictEqual(offsite, []);
      const named = requests.filter((u) => u.includes(path.parse(clip.name).name));
      assert.deepStrictEqual(named, []);
    }],
  ];
}

/**
 * One viewport holds the whole player although reading sections follow it: unscrolled, its frame is inside the window
 * and nothing scrolls sideways. With a file open (`full`) the frame also takes all of the window below the header.
 */
async function assertOneViewport(p, what, { full = true } = {}) {
  const m = await p.page.evaluate(() => {
    const f = document.querySelector('.vpe-web-frame').getBoundingClientRect();
    return {
      sideways: document.documentElement.scrollWidth, scrollY, w: innerWidth, h: innerHeight,
      frame: { left: f.left, top: f.top, right: f.right, bottom: f.bottom }, header: document.querySelector('header').getBoundingClientRect().bottom,
    };
  });
  const seen = JSON.stringify(m);
  assert.ok(m.sideways <= m.w, `${what}: the page scrolls sideways: ${seen}`);
  assert.strictEqual(m.scrollY, 0, `${what}: the page is scrolled: ${seen}`);
  assert.ok(m.frame.left >= 0 && m.frame.top >= m.header - 0.5 && m.frame.right <= m.w + 0.5 && m.frame.bottom <= m.h + 0.5, `${what}: the player leaves the window: ${seen}`);
  if (full) assert.ok(m.frame.top - m.header <= 8 && m.h - m.frame.bottom <= 16, `${what}: the open player does not take the first screen: ${seen}`);
}

/** The browser's chooser, opened by a pointer click on the Open video… button. */
async function openChooser(p) {
  const [chooser] = await Promise.all([p.page.waitForEvent('filechooser', { timeout: 5000 }), p.openButton().click({ timeout: 5000 })]);
  return chooser;
}

/** Opens `file` through the Open video… button and the browser's chooser. */
async function chooseFile(p, file) {
  await (await openChooser(p)).setFiles(file);
}

/** After a reload in the same browser (same localStorage), an unrelated file starts at frame 0, not at the last file's place. */
function resumeChecksOf(p, fileA, fileB) {
  return [
    ['the first file, paused past 0.5 s, saves its place in localStorage', async () => {
      await chooseFile(p, fileA);
      await p.settledAt(0, 'after open');
      await p.button('Play').click();
      await p.until((n) => n >= 30, 'playback past frame 30', 15000);
      await p.button('Pause').click();
      await p.button('Play').waitFor({ timeout: 5000 });
      await p.page.waitForFunction(() => (JSON.parse(localStorage.getItem('vpe.page') || '{}').time ?? 0) > 0.5, null, { timeout: 10000 })
        .catch(async () => assert.fail(`no saved place past 0.5 s: ${await p.page.evaluate(() => localStorage.getItem('vpe.page'))}`));
    }],
    ['after a reload an unrelated file starts at frame 0 with no resume toast', async () => {
      await p.page.reload();
      await p.page.waitForFunction(() => document.documentElement.dataset.vpeWeb === 'ready', null, { timeout: 20000 });
      await chooseFile(p, fileB);
      const t0 = Date.now();
      let text = '';
      while (Date.now() - t0 < 3000 && !/Resumed at/.test(text)) {
        text = await p.page.locator('body').innerText();
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.doesNotMatch(text, /Resumed at/, 'the new file resumed at the previous file\'s place');
      await p.settledAt(0, 'the unrelated file after reload');
    }],
  ];
}

/** `options.viewport`, `options.init` (more init scripts) and `options.onPage(page, context)` before the first load. */
async function runCase(browser, clip, file, checks = (p, requests) => checksOf(p, clip, file, requests), options = {}) {
  const context = await browser.newContext({ viewport: options.viewport || { width: 1280, height: 720 } });
  const rules = parseHeaders(fs.readFileSync(path.join(OUT, '_headers'), 'utf8'));
  const requests = [];
  const errors = [];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    requests.push(url.href);
    // A static player sends no body: none may carry the file's bytes anywhere, the site included.
    const body = route.request().postDataBuffer();
    if (body && body.length) errors.push(`a request carried a body (${body.length} bytes): ${url.href}`);
    if (url.origin !== ORIGIN) return route.abort();
    const f = fileUnder(OUT, decodeURIComponent(url.pathname));
    if (!f || !fs.existsSync(f)) return route.fulfill({ status: 404 });
    return route.fulfill({ path: f, contentType: typeOf(f), headers: headersFor(rules, url.pathname) });
  });
  await context.addInitScript(readGate);
  for (const init of options.init || []) await context.addInitScript(init);
  const page = await context.newPage();
  if (options.onPage) await options.onPage(page, context);
  // Trap: each waitForEvent('filechooser') alone arms Playwright's chooser interception without awaiting it, and a
  // keypress can win that race (the chooser then opens unintercepted and no event comes). Armed here, it stays on.
  page.on('filechooser', () => {});
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !LIBAV_LOG.test(m.text())) errors.push(`console: ${m.text()}`); });
  page.on('requestfailed', (r) => errors.push(`request failed: ${r.url()} (${r.failure()?.errorText})`));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()}: ${r.url()}`); });
  const failed = [];
  try {
    const main = await page.goto(`${ORIGIN}${PLAYER}`);
    assert.strictEqual(main.headers()['cross-origin-embedder-policy'], 'require-corp', 'apps/web/public/_headers reaches the page');
    await page.waitForFunction(() => document.documentElement.dataset.vpeWeb === 'ready', null, { timeout: 20000 });
    const p = new Player(page);
    for (const [name, fn] of checks(p, requests)) {
      try { await fn(); console.log(`  ok   ${name}`); } catch (e) {
        failed.push(name);
        console.log(`  FAIL ${name}\n${String(e.message).replace(/^/gm, '       ')}`);
        break;
      }
    }
    if (errors.length) { failed.push('page errors'); console.log(`  FAIL no page error, console error or failed request\n       ${errors.join('\n       ')}`); }
  } finally {
    await context.close();
  }
  return failed;
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-local-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    for (const clip of CLIPS) {
      console.log(clip.name);
      clip.file = makeClip(dir, clip);
      problems.push(...(await runCase(browser, clip, clip.file)).map((n) => `${clip.name}: ${n}`));
    }
    for (const clip of VFR_CLIPS) {
      console.log(clip.name);
      const file = makeClip(dir, clip);
      problems.push(...(await runCase(browser, clip, file, (p) => vfrChecksOf(p, file))).map((n) => `${clip.name}: ${n}`));
    }
    console.log('reload, then an unrelated file');
    const [a, b] = CLIPS;
    problems.push(...(await runCase(browser, a, a.file, (p) => resumeChecksOf(p, a.file, b.file))).map((n) => `reload: ${n}`));
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web local session: ${problems.length} failed` : 'web local session: all passed');
  return problems.length ? 1 : 0;
}

module.exports = { CLIPS, NUMBERED, VFR_CLIPS, ORIGIN, assertOneViewport, chooseFile, makeClip, openChooser, playwright, runCase, vfrChecksOf };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web local session: ${e && e.stack || e}`); process.exitCode = 1; });
}
