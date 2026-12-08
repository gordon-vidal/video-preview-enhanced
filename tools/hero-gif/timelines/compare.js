'use strict';
const path = require('path');
const { openRail, closeRail, compareWith, compareLayout, clockPast } = require('./common');

const stage = { side: null, title: 'tears_of_steel.mkv - tears-of-steel', status: ['1920 × 800', '24 fps'] };
const OTHERS = ['tos_150k.mp4', 'tos_grade_b.mp4', 'tos_take2.mkv'];

/** @param {import('../lib/recorder').Recorder} r */
async function run(r) {
  const video = r.vp.locator('main[aria-label="Video"]');
  const tile = (letter) => r.vp.locator(`[data-tile][data-letter="${letter}"]`);
  const tileMenu = async (letter, item) => {
    await r.glide(async () => r.at(tile(letter), 0.5, 0.55), 500);
    await r.page.mouse.click(r.mouse.x, r.mouse.y, { button: 'right' });
    const menu = r.vp.getByRole('menu', { name: /^Tile [A-Z] menu$/ });
    await menu.waitFor();
    await r.hold(350);
    const row = menu.getByRole('menuitem', { name: item });
    await r.glide(async () => r.at(row, 0.4, 0.5), 400);
    await r.click({ hold: 80, after: 80 });
  };

  await r.cut(async () => {
    const rail = await openRail(r);
    await compareWith(r, rail, OTHERS);
    await closeRail(r, rail);
  });
  r.page.mouse.move(1100, 400);
  await r.page.waitForTimeout(300);

  r.start(path.join(r.out, 'compare-frames'));
  await r.caption('Compare up to 16 videos', 'one timeline, frame-locked');
  r.mouse = { x: 760, y: 330 };
  await r.press(r.btn('Play'));
  await r.hold(1900);

  await r.caption('Spotlight any video', 'right-click a tile, Spotlight');
  r.focus(1.3);
  await tileMenu('B', /^Spotlight B$/);
  r.focus(1);
  await r.hold(1000);

  if (await r.btn('Pause').count()) await r.press(r.btn('Pause'));
  await r.cut(async () => {
    const back = r.vp.getByRole('button', { name: /^Back to grid/ });
    if (await back.count()) await back.first().evaluate((e) => e.click());
    await r.page.waitForTimeout(400);
    for (let i = 0; i < 2; i++) await r.vp.getByRole('button', { name: 'Remove C from compare', exact: true }).first().evaluate((e) => e.click());
    await r.btn('Compare options').waitFor({ state: 'attached' });
    const rail = await openRail(r);
    await compareLayout(r, rail, 'Split');
    await closeRail(r, rail);
    await r.page.waitForTimeout(500);
  });
  await r.caption('Wipe between two', 'drag the divider');
  const knob = () => r.at(r.vp.locator('[data-split-knob]'));
  await r.glide(knob, 400);
  await r.down();
  const b = await r.box(video);
  await r.glide({ x: b.x + b.w * 0.3, y: r.mouse.y }, 600);
  await r.glide({ x: b.x + b.w * 0.62, y: r.mouse.y }, 600);
  await r.up();
  await r.hold(300);

  await r.caption('Zoom in together', 'Ctrl + scroll');
  await r.glide({ x: b.x + b.w * 0.55, y: b.y + b.h * 0.45 }, 350);
  await r.page.keyboard.down('Control');
  for (let i = 0; i < 4; i++) {
    await r.page.mouse.wheel(0, -120);
    await r.hold(220);
  }
  await r.page.keyboard.up('Control');
  await r.hold(500);

  await r.caption('Step frame by frame, in sync', '( , / . )');
  await r.press(r.vp.locator('[data-timecode]'));
  await r.press(r.vp.locator('[data-timecode]'));
  const next = await r.at(r.btn('Next frame'));
  r.focus(1.2, { x: 500, y: 580 });
  await r.glide(next, 400);
  for (let i = 0; i < 3; i++) {
    await r.chip('.', { x: next.x, y: next.y - 30 });
    await r.mark(r.vp.locator('[data-timecode]'), 350);
    await r.click({ hold: 70, after: 230 });
  }
  r.focus(1);
  await r.hold(700);
  return null;
}

module.exports = { stage, run, name: 'compare', file: (media) => path.join(media.hero, 'tears_of_steel.mkv'), clockPast };
