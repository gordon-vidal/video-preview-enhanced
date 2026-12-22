#!/usr/bin/env node
'use strict';
// Takes the site's pictures of the player: the landing page's (apps/web/src/player-preview*.webp) and the one links
// to the site show (og-preview.jpg, 1200x630). Each is the real player's frame in
// headless Chromium at twice the size, one capture per layout, paused on a frame of an openly licensed clip.
// The clip and its credit: apps/web/README.md, "Landing page".
//   npm run build && node tools/shoot-web-preview.js      (ffmpeg with libwebp on PATH)

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb, OUT, PLAYER } = require('./build-web');
const { createSiteServer } = require('./static-site');

const ROOT = path.join(__dirname, '..');
const CLIP = path.join(ROOT, 'test', 'media', 'h264_8_1080p.mp4');
const SHOTS = [
  { name: 'player-preview.webp', viewport: { width: 1440, height: 850 } },
  { name: 'player-preview-narrow.webp', viewport: { width: 390, height: 560 } },
  { name: 'og-preview.jpg', viewport: { width: 1440, height: 698 }, deviceScaleFactor: 1 },
];

const WEBP = ['-c:v', 'libwebp', '-quality', '86', '-compression_level', '6'];
const JPEG = ['-pix_fmt', 'yuvj444p', '-q:v', '2'];

async function main() {
  await buildWeb();
  const { chromium } = require(path.join(ROOT, 'ui', 'node_modules', 'playwright'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-preview-'));
  const server = createSiteServer(OUT);
  const browser = await chromium.launch({ headless: true });
  try {
    const clip = path.join(dir, 'tears-of-steel.mp4');
    fs.copyFileSync(CLIP, clip);
    await new Promise((done) => server.listen(0, '127.0.0.1', () => done(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    await Promise.all(SHOTS.map(async ({ name, viewport, deviceScaleFactor = 2 }) => {
      const page = await browser.newPage({ viewport, deviceScaleFactor });
      await page.goto(`http://localhost:${port}${PLAYER}`);
      await page.waitForFunction(() => document.documentElement.dataset.vpeWeb === 'ready');
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Open video…' }).click();
      await (await chooser).setFiles(clip);
      await page.waitForFunction(() => /0:02/.test(document.querySelector('[data-timecode]')?.textContent || ''));
      await page.locator('[data-detail-ruler]').getByText('Frames', { exact: true }).click();
      await page.keyboard.press('5');
      await page.waitForTimeout(500);
      for (let i = 0; i < 3; i++) {
        await page.getByRole('button', { name: 'Next frame', exact: true }).click();
        await page.waitForTimeout(200);
      }
      await page.mouse.move(0, 0);
      await page.locator('.vpe-web-frame').evaluate((/** @type {HTMLElement} */ frame) => {
        frame.style.border = '0';
        frame.style.borderRadius = '0';
      });
      await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement)?.blur());
      await page.waitForTimeout(2500);
      const png = path.join(dir, `${name}.png`);
      await page.locator('.vpe-web-frame').screenshot({ path: png });
      const to = path.join(ROOT, 'apps', 'web', 'src', name);
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', png, ...(name.endsWith('.jpg') ? JPEG : WEBP), to], { windowsHide: true, encoding: 'utf8' });
      if (r.error || r.status !== 0) throw new Error(`ffmpeg could not write ${name}: ${r.error ? r.error.message : r.stderr}`);
      const box = await page.locator('.vpe-web-frame').boundingBox();
      console.log(`${name}: ${box?.width}x${box?.height} CSS px, ${Math.round(fs.statSync(to).size / 1024)} KB`);
      await page.close();
    }));
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(`shoot-web-preview: ${e && e.stack ? e.stack : e}`);
  process.exitCode = 1;
});
