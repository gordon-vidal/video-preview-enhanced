'use strict';
// A real clip, opened by the real extension host, decoded in the page and driven only through its visible controls.
const CLIP = 'test/media/cases/long_20s.mp4'; // 20 s, 320x180, 30 fps, H.264 + AAC
const FRAME = 1 / 30;

const settle = (ms) => new Promise((r) => setTimeout(r, ms));

/** A wide bar shows Mute and the level inline; a narrow one keeps them in the Volume popover. */
async function openVolume(t) {
  if (await t.button('Volume').count()) await t.button('Volume').click();
}

module.exports.openVolume = openVolume;
module.exports.tests = [
  {
    name: 'mounts the Svelte player over a real decoded picture',
    clip: CLIP,
    async run(t) {
      t.assert(await t.page.locator('body.vpe-svelte').count() === 1, 'body.vpe-svelte is missing');
      t.assert(await t.page.locator('#vpe-svelte [data-player-bar]').isVisible(), 'the Svelte player bar is not visible');
      const { dur } = await t.clock();
      t.near(dur, 20, 0.05, 'duration in the bar');
      const pic = await t.waitFor(async () => {
        const p = await t.picture();
        return p && p.stdev > 8 && p.lit > 0.2 ? p : null;
      }, { timeout: 8000, message: 'a non-blank decoded picture' });
      t.assert(pic.width > 0, 'no picture');
    },
  },
  {
    name: 'Play advances the clock and Pause stops it',
    ui: ['svelte', 'legacy'],
    clip: CLIP,
    async run(t) {
      t.near((await t.clock()).now, 0, 0.001, 'opens paused at 0');
      await t.button('Play').click();
      await t.waitFor(async () => (await t.clock()).now > 0.5, { timeout: 6000, message: 'the clock passing 0.5 s' });
      await t.button('Pause').click();
      await t.waitFor(async () => (await t.button('Play').count()) === 1, { message: 'the Play button again' });
      // A frame the decoder already had in flight may still land after the button flips: settle before the baseline.
      let a = (await t.clock()).now;
      for (let i = 0; i < 20; i++) {
        await settle(150);
        const now = (await t.clock()).now;
        if (now === a) break;
        a = now;
      }
      await settle(600);
      const b = (await t.clock()).now;
      t.near(b, a, 0.001, 'clock while paused');
    },
  },
  {
    name: 'Next frame and Previous frame step one frame',
    ui: ['svelte', 'legacy'],
    clip: CLIP,
    async run(t) {
      await t.button('Next frame').click();
      await t.waitFor(async () => (await t.clock()).now > 0, { message: 'a step forward' });
      t.near((await t.clock()).now, FRAME, 0.011, 'one frame forward');
      await t.button('Next frame').click();
      await t.waitFor(async () => (await t.clock()).now > 1.5 * FRAME, { message: 'a second step forward' });
      t.near((await t.clock()).now, 2 * FRAME, 0.011, 'two frames forward');
      await t.button('Previous frame').click();
      await t.waitFor(async () => (await t.clock()).now < 1.5 * FRAME, { message: 'a step back' });
      t.near((await t.clock()).now, FRAME, 0.011, 'one frame back');
    },
  },
  {
    name: 'a click on the seek bar jumps there',
    clip: CLIP,
    async run(t) {
      const seek = t.page.getByRole('slider', { name: 'Seek' });
      const box = await seek.boundingBox();
      t.assert(box && box.width > 100, `the seek bar is too small: ${JSON.stringify(box)}`);
      await seek.click({ position: { x: box.width / 2, y: box.height / 2 } });
      await t.waitFor(async () => (await t.clock()).now > 5, { message: 'the clock jumping toward the middle' });
      t.near((await t.clock()).now, 10, 1, 'position after a click at half the bar');
      const now = Number(await seek.getAttribute('aria-valuenow'));
      t.assert(Number.isFinite(now) && now > 0, `the seek slider reports aria-valuenow ${now}`);
    },
  },
  {
    name: 'Volume popover mutes and sets the level',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await openVolume(t);
      const mute = page.getByRole('button', { name: /^(Mute|Enable sound)$/ });
      await mute.click();
      await t.waitFor(async () => (await page.getByRole('button', { name: 'Unmute', exact: true }).count()) === 1, { message: 'the Unmute button' });
      const level = page.getByRole('slider', { name: 'Volume level' });
      await level.focus();
      await page.keyboard.press('Home');
      await t.waitFor(async () => (await level.getAttribute('aria-valuenow')) === '0', { message: 'volume level 0' });
      await page.keyboard.press('End');
      await t.waitFor(async () => (await level.getAttribute('aria-valuenow')) === '100', { message: 'volume level 100' });
    },
  },
  {
    name: 'Speed menu sets the playback rate',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Playback speed').click();
      await page.getByRole('button', { name: '2×', exact: true }).click();
      await t.waitFor(async () => /2×/.test(await t.button('Playback speed').innerText()), { message: 'the bar showing 2×' });
      await t.button('Play').click();
      await t.waitFor(async () => (await t.clock()).now > 0.3, { timeout: 8000, message: 'playback started' });
      const c0 = (await t.clock()).now;
      const w0 = Date.now();
      await t.waitFor(async () => (await t.clock()).now >= c0 + 2, { timeout: 8000, message: 'the clock advancing 2 s' });
      const c1 = (await t.clock()).now;
      const wallSeconds = (Date.now() - w0) / 1000;
      const rate = (c1 - c0) / wallSeconds;
      t.assert(rate > 1.4, `2× playback advanced ${rate.toFixed(2)} s of video per wall second`);
      await t.button('Pause').click();
    },
  },
];
