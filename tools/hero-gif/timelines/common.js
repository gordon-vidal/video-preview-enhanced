'use strict';
/** Steps through the real player's own surfaces, used where a beat needs a state (a Compare, a layout) set up between two shots. */

/** Opens the Tools & Folder sidebar from the stage's right-click menu. */
async function openRail(r) {
  await r.vp.locator('main[aria-label="Video"]').click({ button: 'right' });
  await r.vp.getByRole('menu', { name: 'Player context menu' }).getByRole('menuitem', { name: 'Show Tools & Folder' }).click();
  const rail = r.vp.locator('aside[data-folder-rail]');
  await rail.waitFor();
  return rail;
}

async function closeRail(r, rail) {
  await rail.getByRole('button', { name: 'Close folder' }).click();
  await rail.waitFor({ state: 'hidden' });
}

/** Adds each file of the player's folder to a Compare, as the sidebar's "Compare with" buttons do. */
async function compareWith(r, rail, names) {
  await rail.getByRole('tab', { name: 'Folder' }).click();
  for (const n of names) {
    await rail.getByRole('button', { name: 'Compare with ' + n, exact: true }).click();
    await r.btn('Compare options').waitFor();
    await r.page.waitForTimeout(900);
  }
}

async function compareLayout(r, rail, layout) {
  await rail.getByRole('tab', { name: 'Tools' }).click();
  const group = rail.getByRole('radiogroup', { name: 'Compare layout' });
  if (!(await group.count())) await rail.getByRole('button', { name: /^Compare/ }).first().click();
  await group.getByRole('radio', { name: layout }).click();
}

async function seekTo(r, frac) {
  const b = await r.box(r.vp.getByRole('slider', { name: 'Seek' }));
  await r.page.mouse.click(b.x + b.w * frac, b.y + b.h / 2);
  await r.page.mouse.move(b.x + b.w * 0.5, b.y - 200);
  await r.vp.locator('body').evaluate(() => document.activeElement && document.activeElement.blur());
}

/** Waits until the clock passes `sec`. */
async function clockPast(r, sec, timeout = 10000) {
  const t0 = Date.now();
  for (;;) {
    const m = /^\s*(?:\w\s)?(\d+):(\d+(?:\.\d+)?)/.exec(await r.vp.locator('[data-timecode]').innerText());
    if (m && Number(m[1]) * 60 + Number(m[2]) >= sec) return;
    if (Date.now() - t0 > timeout) throw new Error('the clock never reached ' + sec);
    await r.page.waitForTimeout(80);
  }
}

module.exports = { openRail, closeRail, compareWith, compareLayout, seekTo, clockPast };
