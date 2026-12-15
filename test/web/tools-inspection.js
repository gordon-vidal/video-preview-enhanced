#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: the Tools sidebar's Inspect switches drive
// the shared Pixel inspector, Scopes and Media info. A clip of four coloured quarters (red, lime, blue, yellow) is
// sampled with the pointer, and each read-out's pixel and colour is checked against ffmpeg's own upright first frame:
// at Fit, zoomed past 300 % and panned, for H.264 on the GPU and MPEG-4 in WebAssembly, and for a file whose track
// header turns it 90° (upright pixels, never the stored ones). Turning the inspector off leaves no overlay and no
// pointer listener on the stage; a file replacing the inspected one under a still pointer is read at once, and no
// read-out in between names a pixel of neither picture. Scopes and Media info follow the replacement and close cleanly.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/tools-inspection.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { chooseFile, playwright, runCase } = require('./local-session');

const QUARTERS = 'color=c=red:s=320x180:r=30:d=2,'
  + 'drawbox=x=160:y=0:w=160:h=90:c=lime:t=fill,drawbox=x=0:y=90:w=160:h=90:c=blue:t=fill,drawbox=x=160:y=90:w=160:h=90:c=yellow:t=fill';
const PALETTE = { red: [255, 0, 0], lime: [0, 255, 0], blue: [0, 0, 255], yellow: [255, 255, 0], cyan: [0, 255, 255], black: [0, 0, 0] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ffmpeg(args) {
  const ff = process.env.VPE_FFMPEG || 'ffmpeg';
  const r = spawnSync(ff, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`${ff} ${args.join(' ')}: ${r.error ? r.error.message : r.stderr}`);
}

function makeClips(dir) {
  const out = (name) => path.join(dir, name);
  const h264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '0', '-crf', '10', '-movflags', '+faststart'];
  ffmpeg(['-f', 'lavfi', '-i', QUARTERS, ...h264, out('quarters_h264.mp4')]);
  ffmpeg(['-f', 'lavfi', '-i', QUARTERS, '-c:v', 'mpeg4', '-q:v', '2', '-g', '30', out('quarters_mpeg4.mp4')]);
  ffmpeg(['-display_rotation', '90', '-i', out('quarters_h264.mp4'), '-c', 'copy', '-movflags', '+faststart', out('quarters_turned.mp4')]);
  ffmpeg(['-f', 'lavfi', '-i', 'color=c=cyan:s=640x360:r=30:d=2', ...h264, out('cyan.mp4')]);
  const clip = (name) => {
    const file = out(name);
    const png = file.replace(/\.mp4$/, '.png');
    ffmpeg(['-i', file, '-frames:v', '1', png]);
    return { name, file, png: fs.readFileSync(png).toString('base64') };
  };
  return { h264: clip('quarters_h264.mp4'), mpeg4: clip('quarters_mpeg4.mp4'), turned: clip('quarters_turned.mp4'), cyan: clip('cyan.mp4') };
}

const nameOf = (rgb) => Object.entries(PALETTE)
  .map(([n, q]) => [n, q.reduce((s, v, i) => s + (v - rgb[i]) ** 2, 0)])
  .sort((a, b) => a[1] - b[1])[0][0];

/** ffmpeg's upright frame at picture pixel (x, y), decoded once per page. */
async function truth(p, clip, x, y) {
  const rgb = await p.page.evaluate(async ({ b64, x, y }) => {
    window.__truth = window.__truth || {};
    if (!window.__truth[b64]) {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const g = new OffscreenCanvas(img.width, img.height).getContext('2d');
      g.drawImage(img, 0, 0);
      window.__truth[b64] = g.getImageData(0, 0, img.width, img.height);
    }
    const d = window.__truth[b64];
    const i = 4 * (y * d.width + x);
    return [d.data[i], d.data[i + 1], d.data[i + 2], d.width, d.height];
  }, { b64: clip.png, x, y });
  return { name: nameOf(rgb), width: rgb[3], height: rgb[4] };
}

/** The picture's box on screen: the stage canvas under object-fit: contain. */
const pictureBox = (p) => p.page.evaluate(() => {
  const c = document.querySelector('#vpe-svelte [data-canvas-slot] canvas');
  const r = c.getBoundingClientRect();
  const s = Math.min(r.width / c.width, r.height / c.height);
  return { left: r.left + (r.width - c.width * s) / 2, top: r.top + (r.height - c.height * s) / 2, scale: s, width: c.width, height: c.height };
});

/** The read-out as numbers, or null while none shows. */
async function readout(p) {
  const text = await p.page.locator('[data-pixel-readout] pre').innerText({ timeout: 300 }).catch(() => null);
  const m = text && /x (\d+)\s+y (\d+)[^\n]*\nRGB (\d+) (\d+) (\d+)\s+(#[0-9A-F]{6})/.exec(text);
  return m ? { x: +m[1], y: +m[2], rgb: [+m[3], +m[4], +m[5]], hex: m[6], text } : null;
}

/** The colour the screen shows at a client point, with the pointer moved off the stage first (no crosshair). */
async function onScreen(p, at) {
  await p.page.mouse.move(5, 5);
  await sleep(100);
  const png = await p.page.screenshot({ clip: { x: Math.floor(at.x), y: Math.floor(at.y), width: 1, height: 1 }, type: 'png' });
  return nameOf(await p.page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const g = new OffscreenCanvas(1, 1).getContext('2d');
    g.drawImage(img, 0, 0);
    return [...g.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }, png.toString('base64')));
}

/** Hovers the centre of picture pixel (x, y) and checks the read-out against the pixel, ffmpeg's frame and the screen. */
async function sample(p, clip, x, y, what) {
  const box = await pictureBox(p);
  const at = { x: box.left + (x + 0.5) * box.scale, y: box.top + (y + 0.5) * box.scale };
  const want = await truth(p, clip, x, y);
  assert.deepStrictEqual([box.width, box.height], [want.width, want.height], `${what}: the stage canvas is the upright picture's size`);
  await p.page.mouse.move(at.x - 3, at.y);
  await p.page.mouse.move(at.x, at.y);
  let got = null;
  for (let i = 0; i < 40 && !(got && got.x === x && got.y === y); i++) { await sleep(50); got = await readout(p); }
  assert.ok(got, `${what}: no read-out at pixel ${x},${y}`);
  assert.deepStrictEqual([got.x, got.y], [x, y], `${what}: the read-out's pixel\n${got.text}`);
  assert.strictEqual(nameOf(got.rgb), want.name, `${what}: the read-out's colour against ffmpeg's frame\n${got.text}`);
  assert.strictEqual(got.hex, `#${got.rgb.map((c) => c.toString(16).padStart(2, '0')).join('').toUpperCase()}`);
  assert.strictEqual(await onScreen(p, at), want.name, `${what}: the screen under the pointer`);
}

/** Pixels well inside each quarter, and either side of the middle lines. */
function spots(w, h) {
  const fx = [0.25, 0.75], fy = [0.25, 0.75];
  return fx.flatMap((a) => fy.map((b) => [Math.floor(a * w), Math.floor(b * h)]));
}

async function openTools(p) {
  const box = await p.page.locator('#vpe-svelte main[aria-label="Video"]').boundingBox();
  await p.page.mouse.move(box.x + box.width - 10, box.y + box.height / 2);
  await sleep(250);
  await p.button('Open tools sidebar').click();
  await p.page.locator('[data-tools-inspect]').waitFor({ timeout: 5000 });
}

const inspectorSwitch = (p) => p.page.getByRole('switch', { name: 'Pixel inspector' });
const scopesSwitch = (p) => p.page.getByRole('switch', { name: 'Scopes' });

async function shows(p, clip) {
  await p.page.waitForFunction((name) => document.title.includes(name) || document.body.innerText.includes(name), clip.name, { timeout: 10000 });
  await p.page.locator('#vpe-svelte [data-canvas-slot] canvas').first().waitFor({ timeout: 10000 });
  await sleep(600);
}

/** The pointer listeners on the stage's <main>, as DevTools lists them. */
async function stageListeners(p) {
  const cdp = await p.page.context().newCDPSession(p.page);
  try {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'document.querySelector(\'#vpe-svelte main[aria-label="Video"]\')' });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    return listeners.filter((l) => /^pointer|^click$/.test(l.type)).map((l) => l.type).sort().join(' ');
  } finally {
    await cdp.detach();
  }
}

async function zoomTo(p, pct) {
  await p.page.evaluate(() => { document.activeElement?.blur(); });
  for (let i = 0; i < 20; i++) {
    const chip = await p.page.locator('[data-picture-chip]').innerText({ timeout: 200 }).catch(() => '100%');
    if (parseInt(chip, 10) >= pct) return;
    await p.page.keyboard.press('+');
    await sleep(80);
  }
  assert.fail(`the zoom never reached ${pct}%`);
}

async function pan(p, dx, dy) {
  const box = await p.page.locator('#vpe-svelte main[aria-label="Video"]').boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await p.page.mouse.move(cx, cy);
  await p.page.mouse.down();
  await p.page.mouse.move(cx + dx, cy + dy, { steps: 6 });
  await p.page.mouse.up();
  await sleep(200);
}

function samplingChecks(clip) {
  return (p) => [
    [`${clip.name}: Tools > Pixel inspector reads each quarter's pixel and colour at Fit`, async () => {
      await chooseFile(p, clip.file);
      await shows(p, clip);
      await openTools(p);
      await inspectorSwitch(p).click();
      const { width, height } = await truth(p, clip, 0, 0);
      for (const [x, y] of spots(width, height)) await sample(p, clip, x, y, `Fit ${x},${y}`);
    }],
    [`${clip.name}: zoomed past 300 % and panned, the pixel under the pointer is still exact`, async () => {
      await zoomTo(p, 300);
      await pan(p, 90, -40);
      const { width, height } = await truth(p, clip, 0, 0);
      const box = await pictureBox(p);
      assert.ok(box.scale >= 5, `the zoomed picture shows at least 5 screen px per pixel: ${box.scale}`);
      const mid = { x: width >> 1, y: height >> 1 };
      for (const [dx, dy] of [[-4, -4], [3, -4], [-4, 3], [3, 3]]) await sample(p, clip, mid.x + dx, mid.y + dy, `zoomed ${mid.x + dx},${mid.y + dy}`);
      await p.page.keyboard.press('z');
    }],
  ];
}

function cleanupChecks(clips) {
  const a = clips.h264, b = clips.cyan;
  return (p) => [
    ['turning the inspector off (switch, then Esc) leaves no overlay, read-out or stage listener', async () => {
      await chooseFile(p, a.file);
      await shows(p, a);
      await openTools(p);
      const before = await stageListeners(p);
      for (const off of [() => inspectorSwitch(p).click(), () => p.page.keyboard.press('Escape')]) {
        await inspectorSwitch(p).click();
        await sample(p, a, 80, 45, 'on');
        assert.notStrictEqual(await stageListeners(p), before, 'the inspector listens on the stage while on');
        await p.page.evaluate(() => { document.activeElement?.blur(); });
        await off();
        await p.page.locator('[data-pixel-overlay]').waitFor({ state: 'detached', timeout: 3000 });
        assert.strictEqual(await inspectorSwitch(p).getAttribute('aria-checked'), 'false');
        await p.page.mouse.move(400, 300);
        await sleep(200);
        assert.strictEqual(await readout(p), null, 'a read-out after the inspector turned off');
        assert.strictEqual(await stageListeners(p), before, 'the stage listeners after the inspector turned off');
      }
    }],
    ['a file replacing the inspected one under a still pointer is read at once; nothing in between names a stray pixel', async () => {
      await inspectorSwitch(p).click();
      await sample(p, a, 80, 45, 'clip A');
      const box = await pictureBox(p);
      const at = { x: Math.round(box.left + 80.5 * box.scale), y: Math.round(box.top + 45.5 * box.scale) };
      await p.page.mouse.move(at.x, at.y);
      await sleep(200);
      await p.page.evaluate(() => {
        window.__seen = [];
        const note = () => { const t = document.querySelector('[data-pixel-readout] pre')?.textContent || null; if (window.__seen.at(-1) !== t) window.__seen.push(t); };
        new MutationObserver(note).observe(document.body, { subtree: true, childList: true, characterData: true });
        note();
      });
      await p.page.locator('input[type=file]').setInputFiles(b.file);
      await shows(p, b);
      const now = await pictureBox(p);
      const want = { x: Math.floor((at.x - now.left) / now.scale), y: Math.floor((at.y - now.top) / now.scale) };
      let got = null;
      for (let i = 0; i < 40 && !(got && nameOf(got.rgb) === 'cyan'); i++) { await sleep(50); got = await readout(p); }
      assert.ok(got && nameOf(got.rgb) === 'cyan', `the read-out after the replacement: ${got && got.text}`);
      assert.deepStrictEqual([got.x, got.y], [want.x, want.y], 'the replacement\'s pixel under the still pointer');
      const seen = await p.page.evaluate(() => window.__seen);
      const ok = (t) => t === null || /^x 80 {2}y 45\nRGB 25[45] 0 0 /.test(t) || new RegExp(`^x ${want.x} {2}y ${want.y}\\nRGB [0-2] 25[45] 25[45] `).test(t);
      assert.deepStrictEqual(seen.filter((t) => !ok(t)), [], 'read-outs that named neither picture\'s pixel under the pointer');
      await sample(p, b, 600, 20, 'clip B');
    }],
  ];
}

function rotationReplaceChecks(clips) {
  return (p) => [
    ['a turned file replacing an unrotated one under the inspector reads upright pixels; back again reads unturned', async () => {
      await chooseFile(p, clips.h264.file);
      await shows(p, clips.h264);
      await openTools(p);
      await inspectorSwitch(p).click();
      await sample(p, clips.h264, 240, 45, 'unrotated');
      await p.page.locator('input[type=file]').setInputFiles(clips.turned.file);
      await shows(p, clips.turned);
      for (const [x, y] of spots(180, 320)) await sample(p, clips.turned, x, y, `turned ${x},${y}`);
      await zoomTo(p, 300);
      await pan(p, -70, 50);
      for (const [dx, dy] of [[-4, -4], [3, -4], [-4, 3], [3, 3]]) await sample(p, clips.turned, 90 + dx, 160 + dy, `turned zoomed ${90 + dx},${160 + dy}`);
      await p.page.keyboard.press('z');
      await p.page.locator('input[type=file]').setInputFiles(clips.h264.file);
      await shows(p, clips.h264);
      for (const [x, y] of spots(320, 180)) await sample(p, clips.h264, x, y, `unrotated again ${x},${y}`);
    }],
  ];
}

function toolsChecks(clips) {
  const a = clips.h264, b = clips.cyan;
  return (p) => [
    ['Tools > Scopes draws the clip, follows a replacement and closes', async () => {
      await chooseFile(p, a.file);
      await shows(p, a);
      await openTools(p);
      await scopesSwitch(p).click();
      const card = p.page.locator('[data-scopes-card]');
      await card.waitFor({ timeout: 5000 });
      const lit = () => p.litShare(p.page.locator('[data-scopes-view]'));
      const t0 = Date.now();
      while ((await lit()) < 0.002 && Date.now() - t0 < 5000) await sleep(100);
      assert.ok((await lit()) >= 0.002, 'the scope shows nothing for the quarters');
      await p.page.locator('input[type=file]').setInputFiles(b.file);
      await shows(p, b);
      assert.strictEqual(await card.count(), 1, 'the scope stays open across the replacement');
      await scopesSwitch(p).click();
      await card.waitFor({ state: 'detached', timeout: 3000 });
    }],
    ['Media info (I) names the clip shown, also after a replacement', async () => {
      await p.page.evaluate(() => { document.activeElement?.blur(); });
      await p.page.keyboard.press('i');
      const title = p.page.locator('[data-media-info] [data-media-title]');
      await title.waitFor({ timeout: 5000 });
      assert.strictEqual(await title.innerText(), b.name);
      await p.page.locator('input[type=file]').setInputFiles(a.file);
      await shows(p, a);
      await p.page.waitForFunction((n) => document.querySelector('[data-media-info] [data-media-title]')?.textContent === n, a.name, { timeout: 5000 })
        .catch(async () => assert.fail(`Media info names ${await title.innerText()} after ${a.name} replaced ${b.name}`));
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-inspect-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const clips = makeClips(dir);
    const cases = [
      ['H.264 (WebCodecs)', clips.h264, samplingChecks(clips.h264)],
      ['MPEG-4 (WebAssembly)', clips.mpeg4, samplingChecks(clips.mpeg4)],
      ['turned 90°', clips.turned, samplingChecks(clips.turned)],
      ['close and replace', clips.h264, cleanupChecks(clips)],
      ['turned replacement', clips.h264, rotationReplaceChecks(clips)],
      ['scopes and media info', clips.h264, toolsChecks(clips)],
    ];
    for (const [name, clip, checks] of cases) {
      console.log(name);
      problems.push(...(await runCase(browser, clip, clip.file, checks)).map((n) => `${name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web tools inspection: ${problems.length} failed` : 'web tools inspection: all passed');
  return problems.length ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web tools inspection: ${e && e.stack || e}`); process.exitCode = 1; });
