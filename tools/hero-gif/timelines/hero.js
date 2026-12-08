'use strict';
const path = require('path');
const { openRail, closeRail, compareWith, compareLayout, seekTo } = require('./common');

const SRC = 'tears_of_steel.mkv';
const ENC = 'tos_150k.mp4';
const FILES = [SRC, ENC, 'tos_grade_b.mp4', 'tos_take2.mkv'];
const FMTS = ['MKV', 'MOV', 'MXF', 'AVI', 'WebM', 'HEVC', 'ProRes', 'AV1', 'DNxHR'];
const MENU = ['Open to the Side', 'Open in New Window', '-', 'Start Compare', '-', 'Copy Path', 'Reveal in File Explorer'];
const QUICK = [['Scopes', 'scopes.jpg', ''], ['Codec X-ray', 'xray.jpg', ''], ['Subtitles', 'subtitles.jpg', ''], ['Remote-SSH', 'remote.jpg', 'Streams from the remote host']];

const stage = { side: { root: 'TEARS-OF-STEEL', dirs: ['grades'], files: FILES }, title: SRC + ' - tears-of-steel', status: ['1920 × 800', '24 fps'] };
const file = (f) => `#side .it[data-f="${f}"]`;

/** @param {import('../lib/recorder').Recorder} r */
async function run(r) {
  const P = (sel, fx, fy) => r.at(r.page.locator(sel), fx, fy);
  const seek = () => r.vp.getByRole('slider', { name: 'Seek' });
  await r.stage('editor', false);
  r.page.mouse.move(1100, 400);

  r.start(path.join(r.out, 'hero-frames'));
  await r.stage('captionHtml', '<div class="m">Any video, with sound</div><div class="pills">' + FMTS.map((n) => `<span>${n}</span>`).join('') + '</div>');
  await r.hold(500);
  r.focus(1.5);
  await r.glide(() => P(file(SRC), 0.4, 0.5), 500);
  await r.click({ hold: 70, after: 60 });
  await r.stage('select', SRC);
  await r.click({ hold: 70, after: 20 });
  await r.stage('editor', true);
  await r.press(r.btn('Play'));
  r.focus(1);
  await r.hold(1700);

  await r.caption('Instant seek <small>with previews</small>');
  r.focus(1.55);
  await r.glide(async () => r.at(seek(), 0.12, 0.5), 450);
  await r.glide(async () => r.at(seek(), 0.7, 0.5), 1500);
  await r.click();
  r.focus(1);
  await r.hold(600);

  await r.press(r.btn('Pause'));
  await r.press(r.vp.locator('[data-timecode]'));
  await r.press(r.vp.locator('[data-timecode]'));
  await r.caption('Frame-exact stepping <small>( , / . )</small>');
  const prev = await r.at(r.btn('Previous frame'));
  r.focus(1.7, { x: prev.x + 120, y: prev.y });
  await r.glide(prev, 350);
  for (const [name, key] of [['Previous frame', ','], ['Previous frame', ','], ['Next frame', '.'], ['Next frame', '.']]) {
    const b = r.btn(name);
    if (name === 'Next frame' && key === '.' && r.mouse.x < (await r.at(b)).x - 5) await r.glide(async () => r.at(b), 220);
    await r.chip(key, { ...(await r.at(b, 0.5, -1.0)) });
    await r.mark(r.vp.locator('[data-timecode]'), 350);
    await r.click({ hold: 70, after: 190 });
  }
  r.focus(1);

  await r.caption('Compare up to 16 videos', 'select, right-click, Start Compare');
  r.focus(1.6);
  await r.glide(async () => P(file(ENC), 0.4, 0.5), 450);
  await r.click({ hold: 60, after: 40 });
  await r.chip('Ctrl', await P(file(ENC), 0.4, -0.6));
  await r.stage('select', ENC);
  await r.page.evaluate((f) => document.querySelector(f).classList.add('sel'), file(SRC));
  await r.click({ hold: 60, after: 200 });
  await r.stage('menu', MENU, r.mouse.x + 4, r.mouse.y + 4);
  await r.hold(250);
  await r.glide(async () => { const m = await r.stage('menuRect', 2); return { x: m.x + m.w * 0.35, y: m.y + m.h / 2 }; }, 380);
  await r.stage('menuOn', 2);
  await r.click({ hold: 80, after: 40 });
  await r.stage('menu', null);

  await r.cut(async () => {
    const rail = await openRail(r);
    await compareWith(r, rail, [ENC]);
    await compareLayout(r, rail, 'Split');
    await closeRail(r, rail);
    await seekTo(r, 0.5);
    await r.page.waitForTimeout(900);
  });
  await r.caption('Compare up to 16 videos', 'side by side, grid or Split Wipe');
  r.focus(1.45);
  const knob = () => r.at(r.vp.locator('[data-split-knob]'));
  await r.glide(knob, 320);
  await r.down();
  const b = await r.box(r.vp.locator('main[aria-label="Video"]'));
  await r.glide({ x: b.x + b.w * 0.3, y: r.mouse.y }, 500);
  await r.glide({ x: b.x + b.w * 0.7, y: r.mouse.y }, 500);
  await r.up();
  await r.hold(200);
  r.focus(1);

  const T0 = performance.now();
  for (const [label, img, sub] of QUICK) {
    await r.stage('flash', 0.55);
    await r.caption(label, sub);
    await r.page.mouse.move(r.mouse.x, r.mouse.y);
    r.mouse = { x: 1060, y: 700 };
    await r.stage('shot', '/__hero/' + img);
    await r.run(550, async (k) => { await r.stage('flash', Math.max(0, 0.55 - k * 1.8)); });
  }
  await r.stage('shot', null);
  await r.stage('end', '<div class="t">…and much more</div><div class="u">Free · MIT · no telemetry</div>');
  await r.caption('');
  await r.stage('flash', 0.5);
  await r.run(900, async (k) => { await r.stage('flash', Math.max(0, 0.5 - k * 1.7)); });
  return performance.now() - T0;
}

module.exports = { stage, run, file: (media) => path.join(media.hero, SRC), name: 'hero' };
