'use strict';
const fs = require('fs');
const path = require('path');
const { Recorder } = require('./recorder');
const { ensureMedia, CACHE, ROOT } = require('./assets');
const { geometry } = require('./window');
const { openRail, closeRail, seekTo, clockPast } = require('../timelines/common');
const hero = require('../timelines/hero');
const remote = require('../timelines/remote');

const SHOTS = path.join(CACHE, 'shots');
const PREVIEW = path.join(__dirname, '..', 'out');
const OUT = path.join(ROOT, 'media', 'marketing');
const LINK = 'vscode://gordon-vidal.video-preview-enhanced/open?frame=142&amp;file=/work/render.mp4';
const TERM = '<div class="h"><span>TERMINAL</span></div>' +
  '<div><span class="p">$</span> python render.py</div>' +
  '<div><span class="g">&#x2714;</span> Wrote render.mp4. Flicker starts at frame 142:</div>' +
  '<div>  <a id="deeplink">' + LINK + '</a></div>';

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const settle = (r, ms = 900) => r.page.waitForTimeout(ms);

/** One still of the real player in the drawn window, saved under the cache; `crop` is in stage pixels (null: the whole window). */
async function snap(name, scene, act, crop = null, type = 'jpeg') {
  fs.mkdirSync(SHOTS, { recursive: true });
  const r = await Recorder.open(scene);
  r.out = CACHE;
  const file = path.join(SHOTS, name + (type === 'png' ? '.png' : '.jpg'));
  try {
    await act(r);
    await r.page.screenshot({ path: file, type, ...(type === 'jpeg' ? { quality: 94 } : {}), ...(crop ? { clip: { x: crop.x, y: crop.y, width: crop.w, height: crop.h } } : {}) });
    if (r.problems.length) console.warn(name + ': page errors:', r.problems.slice(0, 3));
  } finally {
    await r.close();
  }
  return { file, aspect: crop ? crop.w / crop.h : 1000 / 640 };
}

const toggle = async (r, rail, name) => { await rail.getByRole('switch', { name }).click(); };
const heroScene = (m, file, side = true) => ({ file: m.file(m.hero, file), stage: { ...hero.stage, side: side ? hero.stage.side : null } });
const plain = { side: null, title: 'tears_of_steel.mkv - tears-of-steel', status: ['1920 × 800', '24 fps'] };

const actScopes = (frac) => async (r) => {
  const rail = await openRail(r);
  await rail.getByRole('tab', { name: 'Tools' }).click();
  await toggle(r, rail, 'Scopes');
  await closeRail(r, rail);
  await seekTo(r, frac);
  await settle(r, 1500);
};
const actXray = (frac) => async (r) => {
  const rail = await openRail(r);
  await rail.getByRole('tab', { name: 'Tools' }).click();
  await r.page.waitForTimeout(500);
  await toggle(r, rail, 'Codec X-ray');
  await closeRail(r, rail);
  await seekTo(r, frac);
  await settle(r, 2500);
};
const actSubs = async (r) => {
  await r.btn('Subtitles').click();
  await r.vp.getByRole('radio', { name: /English/ }).click();
  await r.page.keyboard.press('Escape');
  await seekTo(r, 0.1);
  await settle(r, 1500);
};

/** Full-window pictures the hero GIF cuts to. */
async function quickShots(m) {
  await snap('scopes', heroScene(m, 'tears_of_steel.mkv'), actScopes(0.5));
  await snap('xray', heroScene(m, 'tears_of_steel.mkv'), actXray(0.4));
  await snap('subtitles', { file: m.file(m.subtitled, 'tears_of_steel.mkv'), stage: { ...hero.stage, side: { ...hero.stage.side, } } }, actSubs);
  await snap('remote', { file: remote.file(m), env: remote.env, settings: remote.settings, stage: remote.stage }, async (r) => {
    await r.press(r.btn('Play'));
    await settle(r, 3500);
  });
}

/** Panels side by side with labels, in the type and colours of the GIF captions. */
async function composite(name, shots, out) {
  const PANEL_H = 420, GAP = 18, PAD = 22, LABEL = 58;
  const widths = shots.map((s) => Math.round(PANEL_H * s.aspect));
  const totalW = widths.reduce((a, b) => a + b, 0) + GAP * (shots.length - 1) + PAD * 2;
  const totalH = PAD * 2 + LABEL + PANEL_H;
  const html = '<!doctype html><html><head><meta charset="utf-8"><style>' +
    'html,body{margin:0;background:#11141b;font-family:"Segoe UI",system-ui,sans-serif;color:#fff}' +
    '.row{display:flex;gap:' + GAP + 'px;padding:' + PAD + 'px}.p{display:flex;flex-direction:column}' +
    '.l{height:' + LABEL + 'px;font:700 28px/1 "Segoe UI",system-ui,sans-serif;display:flex;align-items:center}' +
    '.l small{font-weight:600;font-size:21px;color:rgba(255,255,255,.65);margin-left:8px}' +
    'img{height:' + PANEL_H + 'px;border-radius:10px;border:1px solid #3a3a3a;display:block}' +
    '</style></head><body><div class="row">' +
    shots.map((s, i) => '<div class="p"><div class="l">' + s.label + '</div><img style="width:' + widths[i] + 'px" src="' + path.basename(s.file) + '"></div>').join('') +
    '</div></body></html>';
  const file = path.join(SHOTS, name + '.html');
  fs.writeFileSync(file, html);
  const { chromium } = require(path.join(ROOT, 'ui', 'node_modules', 'playwright'));
  const browser = await require('./recorder').launchBrowser();
  try {
    const ctx = await browser.newContext({ viewport: { width: totalW, height: totalH }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto('file:///' + file.replace(/\\/g, '/'));
    await page.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0));
    fs.mkdirSync(PREVIEW, { recursive: true });
    await page.screenshot({ path: out, type: 'jpeg', quality: 86 });
  } finally {
    await browser.close();
  }
  void chromium;
  console.log(`${name}: ${out} ${(fs.statSync(out).size / 1e3).toFixed(0)} kB`);
}

async function stepToFrame(r, target) {
  await seekTo(r, target / 600);
  await r.page.waitForTimeout(600);
  await r.vp.locator('[data-timecode]').evaluate((e) => e.click());
  await r.vp.locator('[data-timecode]').evaluate((e) => e.click());
  await r.vp.locator('main[aria-label="Video"]').focus().catch(() => {});
  for (let i = 0; i < 60; i++) {
    const m = /f(\d+)/.exec(await r.vp.locator('[data-timecode]').innerText());
    const f = m ? Number(m[1]) : target;
    if (f === target) return;
    await r.page.keyboard.press(f < target ? '.' : ',');
    await r.page.waitForTimeout(90);
  }
}

async function renderEveryday(m) {
  const g = geometry({ side: null });
  const gt = geometry({ side: null, term: TERM });
  const subs = await snap('everyday-subs', { file: m.file(m.subtitled, 'tears_of_steel.mkv'), stage: plain }, actSubs, g.editor);
  const rail = await snap('everyday-rail', { file: m.file(m.hero, 'tears_of_steel.mkv'), stage: plain }, async (r) => {
    const rl = await openRail(r);
    await rl.getByRole('tab', { name: 'Folder' }).click();
    await seekTo(r, 0.45);
    await settle(r, 1500);
  }, g.editor);
  const link = await snap('everyday-link', { file: m.file(m.work, 'render.mp4'), stage: { ...plain, title: 'render.mp4 - work', term: TERM } }, async (r) => {
    await stepToFrame(r, 142);
    const b = await r.box(r.page.locator('#deeplink'));
    r.mouse = { x: b.x + b.w * 0.55, y: b.y + b.h * 0.6 };
    await r.page.mouse.move(r.mouse.x, r.mouse.y);
    await r.page.evaluate((a) => window.__stage.frame(a), { mx: r.mouse.x, my: r.mouse.y, pressed: false, clip: { x: 0, y: 0, width: 1000, height: 640, scale: 1 } });
    await settle(r, 600);
  }, { x: g.editor.x, y: g.editor.y + 40, w: gt.editor.w, h: gt.editor.h - 40 + gt.term.h });
  await composite('everyday', [
    { label: 'Subtitles <small>SRT, WebVTT, ASS, embedded</small>', ...subs },
    { label: 'Folder sidebar <small>the next videos</small>', ...rail },
    { label: 'Links to an exact frame', ...link },
  ], path.join(OUT, 'everyday.jpg'));
}

async function renderProTools(m) {
  const g = geometry({ side: null });
  const scopes = await snap('tools-scopes', { file: m.file(m.hero, 'tears_of_steel.mkv'), stage: plain }, actScopes(0.5), g.editor);
  const xray = await snap('tools-xray', { file: m.file(m.hero, 'tears_of_steel.mkv'), stage: plain }, actXray(0.4), { ...g.editor, y: g.editor.y + g.editor.h * 0.3, h: g.editor.h * 0.7 });
  await composite('pro-tools', [
    { label: 'Scopes <small>waveform, parade and more</small>', ...scopes },
    { label: 'Codec X-ray <small>I, P, B frames, size and bitrate</small>', ...xray },
  ], path.join(OUT, 'pro-tools.jpg'));
}

module.exports = { quickShots, renderEveryday, renderProTools, SHOTS, sleep, clockPast };
