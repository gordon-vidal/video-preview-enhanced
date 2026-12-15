#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: the overview's hover preview, read off the
// preview canvas's own pixels (each clip is numbered: frame N shows N in binary, test/web/local-session.js). While the
// preview decoder cannot start, the preview says it is pending and never presented; once it runs, the picture drawn is the
// frame the canvas says it presents, near the hovered one. Hovering at about 25 % and 75 % shows those places while the
// stage stays on frame 0 and the clock on 0:00. A fast sweep over the bar settles on its last place and never presents
// an earlier one after it; leaving closes the preview. Replacing the file under a still pointer wipes the old clip's
// picture, and the new clip's preview shows only the new clip's frames (numbered from 128). An H.264 clip (WebCodecs)
// and an MPEG-4 Part 2 clip (WebAssembly); no request leaves the site or names a file, no page or console error.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/hover-preview.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, NUMBERED, ORIGIN, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const FPS = 30;
const SECOND_FROM = 128;
// The preview cache holds one picture per slot of the bar: 0.2 s (6 frames) for these 4 s clips.
const SLOT_FRAMES = 6;

/** Clip B: the same numbered picture counting from 128, so no frame of it can be mistaken for one of clip A. */
function makeSecond(dir) {
  const file = path.join(dir, 'second_mpeg4.mp4');
  const vf = NUMBERED.replace('floor(N/', `floor((N+${SECOND_FROM})/`);
  const r = spawnSync(process.env.VPE_FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=${FPS}:d=4`, '-vf', vf, '-c:v', 'mpeg4', '-q:v', '2', '-g', '30', file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`ffmpeg could not make clip B: ${r.error ? r.error.message : r.stderr}`);
  return file;
}

/** Holds the preview decoder's start (the fetch of its worker script) until `release()`. */
function workerGate() {
  let held = null;
  return {
    install: (page) => page.route('**/thumbs-worker.js*', async (route) => {
      if (held) await held.wait;
      await route.fallback();
    }),
    hold() { if (!held) { let go; held = { wait: new Promise((r) => { go = r; }) }; held.go = go; } },
    release() { const h = held; held = null; if (h) h.go(); },
  };
}

/** The preview as the page shows it: its state attributes, its label's frame and the number its canvas pixels show. */
function preview(p) {
  return p.page.evaluate(() => {
    const c = document.querySelector('canvas[data-seek-thumbnail]');
    if (!c) return null;
    const label = document.querySelector('[data-seek-preview-label]')?.textContent || '';
    const { data, width, height } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    const luma = (x, y) => { const i = 4 * (Math.round(y) * width + Math.round(x)); return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]; };
    const grey = (x) => Math.abs(luma(x, height * 0.07) - 128) < 40;
    let left = 0, right = width - 1;
    while (left < width && !grey(left)) left++;
    while (right > left && !grey(right)) right--;
    let shows = null;
    if (right - left + 1 >= 32) {
      shows = 0;
      for (let k = 0; k < 8 && shows !== null; k++) {
        const x = left + (k + 0.5) * ((right - left + 1) / 8);
        const ys = [0.3, 0.5, 0.7].map((f) => luma(x, height * f));
        if (ys.every((y) => y > 170)) shows |= 1 << k;
        else if (!ys.every((y) => y < 70)) shows = null;
      }
    }
    const m = / · f(\d+)/.exec(label);
    return {
      pending: c.hasAttribute('data-pending'),
      painted: c.hasAttribute('data-painted'),
      frame: c.dataset.frame === undefined ? null : Number(c.dataset.frame),
      target: m ? Number(m[1]) : null,
      shows,
    };
  });
}

async function hover(p, fraction) {
  const box = await p.page.getByRole('slider', { name: 'Seek' }).boundingBox();
  await p.page.mouse.move(box.x + box.width * fraction, box.y + box.height / 2);
}

/** Waits for a presented preview whose pixels are the frame it names, within a slot of the hovered frame. */
async function presented(p, what, from = 0, timeout = 10000) {
  const t0 = Date.now();
  let s = null;
  for (;;) {
    s = await preview(p);
    if (s && s.painted && !s.pending && s.shows === from + s.frame && Math.abs(s.frame - s.target) <= SLOT_FRAMES) return s;
    if (Date.now() - t0 > timeout) assert.fail(`${what}: no presented picture of the hovered place after ${timeout} ms (${JSON.stringify(s)})`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

async function stageAtZero(p, what, from = 0) {
  assert.strictEqual(await p.shown(), from, `${what}: the stage picture moved`);
  const { now, text } = await p.clock();
  assert.strictEqual(now, 0, `${what}: the clock moved (${text})`);
}

function checks(file, second, gate) {
  return (p, requests) => [
    ['pending while the preview decoder cannot start: no picture is presented as the hovered one', async () => {
      gate.hold();
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      await hover(p, 0.75);
      const t0 = Date.now();
      while (Date.now() - t0 < 600) {
        const s = await preview(p);
        assert.ok(s && s.pending && !s.painted && s.frame === null, `presented while nothing for the hovered place could decode: ${JSON.stringify(s)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      gate.release();
      const s = await presented(p, 'after the preview decoder starts');
      assert.strictEqual(s.target, 90);
      await stageAtZero(p, 'after the first preview');
    }],
    ['hovering at about 25 % and 75 % shows those places; the stage stays on frame 0', async () => {
      for (const [fraction, target] of [[0.25, 30], [0.75, 90]]) {
        await hover(p, fraction);
        const s = await presented(p, `hover at ${fraction * 100} %`);
        assert.strictEqual(s.target, target, `the label names frame ${target}`);
        await stageAtZero(p, `hover at ${fraction * 100} %`);
      }
    }],
    ['a fast sweep settles on its last place and presents no earlier one after it; leaving closes the preview', async () => {
      for (const f of [0.1, 0.9, 0.2, 0.8, 0.3, 0.7]) await hover(p, f);
      await hover(p, 0.5);
      const t0 = Date.now();
      const seen = [];
      while (Date.now() - t0 < 1500) {
        const s = await preview(p);
        if (s && s.painted) {
          seen.push(s.frame);
          assert.ok(Math.abs(s.frame - 60) <= SLOT_FRAMES && s.shows === s.frame, `after the sweep ended at frame 60 the preview presents ${JSON.stringify(s)} (seen ${seen})`);
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(seen.length, 'the last place was presented');
      await stageAtZero(p, 'after the sweep');
      await p.page.mouse.move(5, 5);
      await p.page.locator('[data-seek-preview]').waitFor({ state: 'detached', timeout: 2000 });
      assert.strictEqual(await preview(p), null, 'no preview canvas after leaving');
    }],
    ['replacing the file under a still pointer wipes the old picture; the new clip presents only its own frames', async () => {
      await hover(p, 0.75);
      await presented(p, 'clip A at 75 %');
      gate.hold();
      await p.page.locator('input[type=file]').setInputFiles(second);
      // A pick replaces the clip once its header's rotation is read; B's own reads are held from then on.
      await p.page.waitForFunction((name) => document.querySelector('.vpe-web-file-name')?.textContent === name, path.basename(second));
      await p.page.evaluate(() => window.__vpeReads.hold());
      const t0 = Date.now();
      while (Date.now() - t0 < 600) {
        const s = await preview(p);
        assert.ok(!s || (!s.painted && (s.shows === null || s.shows >= SECOND_FROM)), `clip A's picture under clip B: ${JSON.stringify(s)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      await p.page.evaluate(() => window.__vpeReads.release());
      await p.until((n) => n === SECOND_FROM, 'clip B\'s first picture on the stage');
      assert.ok(!(await preview(p)).painted, 'clip B presents nothing before its preview decoder runs');
      gate.release();
      const s = await presented(p, 'clip B at 75 %', SECOND_FROM);
      assert.strictEqual(s.target, 90, `clip B at 75 %: ${JSON.stringify(s)}`);
      await stageAtZero(p, 'clip B while hovering', SECOND_FROM);
    }],
    ['no request leaves the site or names a file', async () => {
      const offsite = requests.filter((u) => !u.startsWith(`${ORIGIN}/`) && !/^(blob|data):/.test(u));
      assert.deepStrictEqual(offsite, []);
      const stems = [file, second].map((n) => path.parse(n).name);
      assert.deepStrictEqual(requests.filter((u) => stems.some((s) => decodeURIComponent(u).includes(s))), []);
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-hover-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const second = makeSecond(dir);
    for (const clip of CLIPS) {
      console.log(clip.name);
      const file = makeClip(dir, clip);
      const gate = workerGate();
      const failed = await runCase(browser, clip, file, checks(file, second, gate), { onPage: (page) => gate.install(page) });
      problems.push(...failed.map((n) => `${clip.name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web hover preview: ${problems.length} failed` : 'web hover preview: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web hover preview: ${e && e.stack || e}`); process.exitCode = 1; });
}
