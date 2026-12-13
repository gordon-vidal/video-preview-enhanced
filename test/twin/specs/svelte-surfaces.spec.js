'use strict';
// The Svelte player's own surfaces over the real host: menus, the sidebar's Tools and Folder, tracks, Live transcode.
const path = require('path');

const CLIP = 'test/media/cases/long_20s.mp4'; // 20 s, 320x180, 30 fps, H.264 + AAC
const TRACKS = 'test/media/cases/tracks_multi.mkv'; // H.264, audio eng / ger / jpn, subtitles eng (SRT) / ger (ASS)
const FOLDER_CLIP = 'test/media/cases/neigh/n1.mp4'; // n1..n3: a folder of three

/** Wakes the stage chrome (a pointer move over the video), as a user reaching for it does. */
async function wake(t) {
  const box = await t.page.locator('main[aria-label="Video"]').boundingBox();
  await t.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await t.page.mouse.move(box.x + box.width * 0.9, box.y + box.height / 2);
}

/** Opens the Tools & Folder sidebar from the stage's right-click menu. */
async function openSidebar(t) {
  await t.page.locator('main[aria-label="Video"]').click({ button: 'right' });
  await t.page.getByRole('menu', { name: 'Player context menu' }).getByRole('menuitem', { name: 'Show Tools & Folder' }).click();
  const rail = t.page.locator('aside[data-folder-rail]');
  await t.waitFor(() => rail.isVisible(), { message: 'the sidebar opening' });
  return rail;
}

const hostGot = (t, pred) => t.panel.received.some((m) => m && pred(m));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const barShown = (t) => t.page.locator('[data-bar-host]').evaluate((el) => getComputedStyle(el).opacity !== '0');

module.exports.tests = [
  {
    name: 'the stage right-click menu lists the player actions and runs them',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.locator('main[aria-label="Video"]').click({ button: 'right' });
      const menu = page.getByRole('menu', { name: 'Player context menu' });
      await t.waitFor(() => menu.isVisible(), { message: 'the context menu' });
      // A row's accessible name ends with its key ("Play Space").
      for (const name of ['Play', 'Loop playback', 'Copy frame', 'Save frame as PNG…', 'Copy timestamp', 'Set A mark', 'Set B mark', 'Player settings', 'Keyboard shortcuts']) {
        const row = menu.getByRole('menuitem', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)`) });
        t.assert(await row.count() === 1, `the context menu has no "${name}"`);
      }
      await menu.getByRole('menuitem', { name: /^Loop playback/ }).click();
      await t.waitFor(async () => !(await menu.isVisible()), { message: 'the menu closing after a pick' });
      await t.waitFor(() => {
        const prefs = t.panel.state && t.panel.state.session && t.panel.state.session['vpe.session.prefs'];
        return prefs && prefs.onEnd === 'loop';
      }, { message: "onEnd: 'loop' in the webview state" });
      await page.locator('main[aria-label="Video"]').click({ button: 'right' });
      t.assert(await menu.getByRole('menuitem', { name: /^Loop: On/ }).count() === 1, 'the menu does not show Loop: On');
      await page.locator('main[aria-label="Video"]').click({ position: { x: 5, y: 5 } });
      await t.waitFor(async () => !(await menu.isVisible()), { message: 'a click outside closing the menu' });
    },
  },
  {
    name: 'Copy timestamp from the right-click menu reaches the host clipboard',
    clip: CLIP,
    async run(t) {
      await t.button('Next frame').click();
      await t.waitFor(async () => (await t.clock()).now > 0, { message: 'a step forward' });
      await t.page.locator('main[aria-label="Video"]').click({ button: 'right' });
      await t.page.getByRole('menuitem', { name: 'Copy timestamp' }).click();
      const { vscode } = t.server.ext;
      const text = await t.waitFor(() => {
        const m = t.panel.received.find((x) => x && (x.type === 'copyText' || x.type === 'copyTime'));
        return m ? (m.text || m.type) : (vscode.env && vscode.env.clipboard && vscode.env.clipboard._text) || null;
      }, { message: 'a copied timestamp' });
      t.assert(text, `copied ${JSON.stringify(text)}`);
    },
  },
  {
    name: 'A and B marks from the seek bar menu make an A–B range and Clear removes it',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const seek = page.getByRole('slider', { name: 'Seek' });
      const box = await seek.boundingBox();
      await seek.click({ position: { x: box.width * 0.25, y: box.height / 2 } });
      await t.waitFor(async () => (await t.clock()).now > 3, { message: 'a seek to about 5 s' });
      await seek.click({ button: 'right', position: { x: box.width * 0.25, y: box.height / 2 } });
      await page.getByRole('menuitem', { name: /^Set A mark \(/ }).click();
      await seek.click({ position: { x: box.width * 0.75, y: box.height / 2 } });
      await t.waitFor(async () => (await t.clock()).now > 12, { message: 'a seek to about 15 s' });
      await seek.click({ button: 'right', position: { x: box.width * 0.75, y: box.height / 2 } });
      await page.getByRole('menuitem', { name: /^Set B mark \(/ }).click();
      const chip = t.button('A–B Range options');
      await t.waitFor(async () => (await chip.count()) === 1 && /A–B/.test(await chip.innerText()), { message: 'the A–B chip in the bar' });
      t.assert(await page.getByRole('slider', { name: 'A mark (drag to move)' }).count() === 1, 'no A mark handle on the seek bar');
      t.assert(await page.getByRole('slider', { name: 'B mark (drag to move)' }).count() === 1, 'no B mark handle on the seek bar');
      await seek.click({ button: 'right', position: { x: box.width * 0.5, y: box.height / 2 } });
      await page.getByRole('menuitem', { name: 'Clear A–B range' }).click();
      await t.waitFor(async () => (await chip.count()) === 0, { message: 'the A–B chip going away' });
    },
  },
  {
    name: 'an A–B range loops playback between its marks',
    clip: CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      const seek = page.getByRole('slider', { name: 'Seek' });
      const box = await seek.boundingBox();
      await seek.click({ position: { x: box.width * 0.2, y: box.height / 2 } });
      await t.waitFor(async () => (await t.clock()).now > 3, { message: 'a seek to about 4 s' });
      const a = (await t.clock()).now;
      await page.keyboard.press('a');
      await seek.click({ position: { x: box.width * 0.3, y: box.height / 2 } });
      await t.waitFor(async () => (await t.clock()).now > a + 1, { message: 'a seek to about 6 s' });
      const b = (await t.clock()).now;
      await page.keyboard.press('b');
      await t.waitFor(async () => (await t.button('A–B Range options').count()) === 1, { message: 'the A–B chip' });
      await t.button('Play').click();
      // Plays past B? It must wrap back to A instead: see a time below B after having been near it.
      let sawNearB = false;
      await t.waitFor(async () => {
        const now = (await t.clock()).now;
        if (now > b - 0.6) sawNearB = true;
        t.assert(now < b + 0.5, `playback ran past B (${b.toFixed(2)} s) to ${now.toFixed(2)} s`);
        return sawNearB && now < a + 0.8 ? now : null;
      }, { timeout: 12000, interval: 40, message: `playback wrapping from B (${b.toFixed(2)} s) back to A (${a.toFixed(2)} s)` });
      await t.button('Pause').click();
    },
  },
  {
    name: 'the time display cycles time, timecode and frame number',
    clip: CLIP,
    async run(t) {
      const display = t.button('Time display (click to cycle format)');
      const texts = [await display.innerText()];
      for (let i = 0; i < 3; i++) {
        await display.click();
        await t.waitFor(async () => (await display.innerText()) !== texts[texts.length - 1], { message: `format ${i + 1}` });
        texts.push(await display.innerText());
      }
      t.assert(/^\d+:\d\d\.\d+/.test(texts[0].trim()), `time: ${texts[0]}`);
      t.assert(/\d\d:\d\d:\d\d[:;]\d\d/.test(texts[1]), `timecode: ${texts[1]}`);
      t.assert(/^f0 \/ 600$/.test(texts[2].trim()), `frame number: ${texts[2]}`);
      t.assert(texts[3] === texts[0], `a third click returns to time: ${texts[3]} vs ${texts[0]}`);
    },
  },
  {
    name: 'the step size badge changes what Next frame steps',
    clip: CLIP,
    async run(t) {
      const badge = t.page.locator('[data-step-badge]').first();
      await badge.click({ force: true });
      const label = await badge.getAttribute('aria-label');
      t.assert(/5 frames/.test(label), `step size after one click: ${label}`);
      await t.page.getByRole('button', { name: 'Forward 5 frames' }).click();
      await t.waitFor(async () => (await t.clock()).now > 0, { message: 'a step forward' });
      t.near((await t.clock()).now, 5 / 30, 0.011, 'five frames forward');
    },
  },
  {
    name: 'Fullscreen asks the host, which asks to confirm theater mode; Enter fullscreen starts it',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Fullscreen').click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'fullscreen'), { message: 'a fullscreen request at the host' });
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'fullscreenConfirm' && m.pending === true), { message: "the host's fullscreenConfirm" });
      const enter = page.getByRole('button', { name: 'Enter fullscreen', exact: true });
      await t.waitFor(() => enter.isVisible(), { message: 'the theater confirmation notice' });
      await enter.click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'fullscreenAnswer' && m.answer === 'remember'), { message: 'the answer at the host' });
      await t.waitFor(async () => !(await enter.isVisible()), { message: 'the notice closing' });
      // The host saves the workbench settings it is about to change (src/ts/fullscreen-controller.ts). The twin's mock
      // configuration does not keep updates, so the host stops there: the Exit fullscreen state is not reachable here.
      const { vscode } = t.server.ext;
      await t.waitFor(() => vscode._updates.some(([key, value]) => key === 'videoPreviewEnhanced.fullscreen.saved' && value),
        { message: 'the host saving the settings theater mode overrides' });
    },
  },
  {
    name: 'the keyboard shortcuts overlay opens with ? and closes',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.locator('main[aria-label="Video"]').click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
      const dialog = page.getByRole('dialog', { name: /shortcuts/i });
      await t.waitFor(() => dialog.isVisible(), { message: 'the shortcuts overlay' });
      t.assert(/Space/.test(await dialog.innerText()), 'the overlay lists no Space key');
      await dialog.getByRole('button', { name: 'Close' }).click();
      await t.waitFor(async () => !(await dialog.isVisible()), { message: 'the overlay closing' });
    },
  },
  {
    name: 'Quick Actions opens with / and runs a host action',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.locator('main[aria-label="Video"]').click();
      await page.keyboard.press('/');
      const search = page.getByRole('combobox', { name: 'Search player actions' }).or(page.getByRole('textbox', { name: 'Search player actions' }));
      await t.waitFor(() => search.isVisible(), { message: 'the Quick Actions search' });
      await search.fill('copy link');
      await page.keyboard.press('Enter');
      await t.waitFor(() => hostGot(t, (m) => m.type === 'copyLink'), { message: 'copyLink at the host' });
    },
  },
  {
    name: 'Media info in the sidebar shows the probed facts of the clip',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.locator('main[aria-label="Video"]').click();
      await page.keyboard.press('i');
      const info = page.locator('section[aria-label="Media info"]');
      await t.waitFor(() => info.isVisible(), { message: 'the Media info card' });
      await t.waitFor(async () => /H\.?264|avc/i.test(await info.innerText()), { message: 'the video codec in Media info' });
      const text = await info.innerText();
      t.assert(/long_20s\.mp4/.test(text), `Media info title: ${text}`);
      t.assert(/320\s*[×x]\s*180/.test(text), `Media info has no 320×180: ${text}`);
      t.assert(/H\.?264|avc/i.test(text), `Media info has no codec: ${text}`);

      await page.evaluate(() => {
        window.__iKeys = [];
        window.addEventListener('keydown', (e) => {
          if (e.key === 'i') window.__iKeys.push({ repeat: e.repeat, prevented: e.defaultPrevented });
        });
      });
      await page.keyboard.down('i');
      for (let n = 0; n < 3; n++) await page.keyboard.down('i');
      await page.keyboard.up('i');
      const keys = await page.evaluate(() => window.__iKeys);
      t.assert(keys.length === 4 && keys.slice(1).every((k) => k.repeat), `held I: ${JSON.stringify(keys)}`);
      t.assert(keys[0].prevented, 'the fresh press of a held I is the player\'s');
      t.assert(keys.slice(1).every((k) => !k.prevented), `held I repeats pass through: ${JSON.stringify(keys)}`);
      await t.waitFor(async () => !(await info.isVisible()), { message: 'a held I closes Media info once' });
    },
  },
  {
    name: 'Scopes from the sidebar Inspect section draw over the picture',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Tools' }).click();
      const scopes = rail.getByRole('switch', { name: 'Scopes' });
      await scopes.click();
      await t.waitFor(async () => (await scopes.getAttribute('aria-checked')) === 'true', { message: 'the Scopes switch on' });
      const card = page.locator('[aria-label="Scopes"]').filter({ has: page.locator('canvas') });
      await t.waitFor(async () => (await card.count()) > 0 && card.first().isVisible(), { message: 'a scopes card with a canvas on the stage' });
      await scopes.click();
      await t.waitFor(async () => (await card.count()) === 0 || !(await card.first().isVisible()), { message: 'the scopes going away' });
    },
  },
  {
    name: 'Stats from the sidebar shows the decoder stats',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Tools' }).click();
      await rail.getByRole('switch', { name: 'Stats' }).click();
      const stats = page.locator('[aria-label="Stats"]').filter({ hasNotText: /^$/ });
      await t.waitFor(async () => (await stats.count()) > 0 && /\d/.test(await stats.first().innerText()), { message: 'the stats card with numbers' });
    },
  },
  {
    name: 'the folder sidebar lists the folder and Next video in folder opens the neighbour',
    clip: FOLDER_CLIP,
    async run(t) {
      const { page } = t;
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail listing' });
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Folder' }).click();
      const files = rail.getByRole('listbox', { name: 'Files' }).or(rail.locator('[aria-label="Files"]'));
      await t.waitFor(async () => /n1\.mp4[\s\S]*n2\.mp4[\s\S]*n3\.mp4/.test(await files.innerText()), { message: 'n1, n2 and n3 in the list' });
      await rail.getByRole('button', { name: 'Next video in folder' }).click();
      const { vscode } = t.server.ext;
      const opened = await t.waitFor(() => (vscode.executed || []).find((c) => c[0] === 'vscode.openWith'), { message: 'vscode.openWith' });
      t.assert(path.basename(opened[1].fsPath) === 'n2.mp4', `opened ${opened[1].fsPath}`);
      await rail.getByRole('button', { name: 'Close folder' }).click();
      await t.waitFor(async () => !(await rail.isVisible()), { message: 'the sidebar closing' });
      void page;
    },
  },
  {
    name: 'Add to Compare from the folder sidebar opens a two-video Compare and Exit compare leaves it',
    clip: FOLDER_CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail listing' });
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Folder' }).click();
      await rail.getByRole('button', { name: 'Compare with n2.mp4', exact: true }).click();
      const chip = t.button('Compare options');
      await t.waitFor(async () => (await chip.count()) === 1, { timeout: 10000, message: 'the Compare chip in the bar' });
      await t.waitFor(async () => (await t.clock()).dur > 0, { message: 'the Compare clock' });
      await page.locator('main[aria-label="Video"]').click({ button: 'right', position: { x: 60, y: 60 } });
      const menu = page.getByRole('menu', { name: /^Tile [A-Z] menu$/ });
      await t.waitFor(() => menu.isVisible(), { message: 'a tile menu' });
      await menu.getByRole('menuitem', { name: 'Exit compare' }).click();
      await t.waitFor(async () => (await chip.count()) === 0, { timeout: 10000, message: 'leaving Compare' });
    },
  },
  {
    name: 'Audio track and Subtitles popovers list the streams and switch them',
    clip: TRACKS,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      await t.button('Audio track').click();
      const radios = page.getByRole('radio');
      await t.waitFor(async () => /Japanese/i.test((await radios.allInnerTexts()).join('|')), { message: 'three audio streams' });
      const german = page.getByRole('radio', { name: /German/i });
      await german.click();
      await t.waitFor(async () => (await german.getAttribute('aria-checked')) === 'true', { message: 'German checked' });
      await t.waitFor(async () => /DE/i.test(await t.button('Audio track').innerText()), { message: 'DE on the bar' });
      await page.keyboard.press('Escape');
      await t.button('Subtitles').click();
      const english = page.getByRole('radio', { name: /English/i });
      await t.waitFor(async () => (await english.count()) === 1, { message: 'the English subtitle stream' });
      await english.click();
      await t.waitFor(async () => (await english.getAttribute('aria-checked')) === 'true', { message: 'English subtitles checked' });
      await t.waitFor(async () => /EN/i.test(await t.button('Subtitles').innerText()), { message: 'EN on the CC button' });
      const later = page.getByRole('button', { name: 'Later subtitles' });
      await later.click();
      await t.waitFor(async () => /\+\s?0?\.1|\+100/.test(await later.locator('xpath=..').innerText()), { message: 'a subtitle delay of +0.1 s' });
    },
  },
  {
    name: 'Load subtitle file asks the host for a file',
    clip: TRACKS,
    async run(t) {
      await t.button('Subtitles').click();
      await t.page.getByRole('button', { name: 'Load subtitle file…' }).click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'loadSubs'), { message: 'loadSubs at the host' });
    },
  },
  {
    name: 'Live transcode settings reach the host: mode and max bitrate',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      await t.waitFor(() => dialog.isVisible(), { message: 'the settings dialog' });
      const live = dialog.getByRole('radiogroup', { name: 'Live transcode' }).or(dialog.getByRole('group', { name: 'Live transcode' }));
      await live.getByRole('radio', { name: /Always/ }).click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'transcodePref' && m.mode === 'always'), { message: "transcodePref { mode: 'always' } at the host" });
      const value = dialog.getByRole('spinbutton', { name: 'Max bitrate value' });
      await t.waitFor(() => value.isVisible(), { message: 'the Max bitrate row' });
      await value.fill('12');
      await value.press('Enter');
      await t.waitFor(() => hostGot(t, (m) => m.type === 'transcodePref' && m.maxBitrateMbps === 12), { message: 'transcodePref { maxBitrateMbps: 12 } at the host' });
      const auto = dialog.getByRole('button', { name: 'Auto', exact: true });
      await auto.click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'transcodePref' && m.maxBitrateMbps === 0), { message: 'transcodePref { maxBitrateMbps: 0 } (Auto) at the host' });
      await live.getByRole('radio', { name: /Off/ }).click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'transcodePref' && m.mode === 'off'), { message: "transcodePref { mode: 'off' } at the host" });
    },
  },
  {
    name: 'Save frame from the right-click menu sends a PNG of the frame to the host',
    clip: CLIP,
    async run(t) {
      await t.page.locator('main[aria-label="Video"]').click({ button: 'right' });
      await t.page.getByRole('menuitem', { name: /^Save frame as PNG…/ }).click();
      const m = await t.waitFor(() => t.panel.received.find((x) => x && x.type === 'saveFrame'), { message: 'saveFrame at the host' });
      const png = m.data;
      t.assert(png && png.length > 1000, `saveFrame carries ${png ? png.length : 0} bytes`);
      t.assert(png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47, 'saveFrame data is no PNG');
    },
  },
  {
    name: 'Copy frame from the right-click menu puts a PNG on the clipboard',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
      await page.locator('main[aria-label="Video"]').click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Copy frame/ }).click();
      const types = await t.waitFor(() => page.evaluate(async () => {
        try { const items = await navigator.clipboard.read(); return items.flatMap((i) => i.types).join(',') || null; } catch { return null; }
      }), { message: 'an image on the clipboard' });
      t.assert(/image\/png/.test(types), `clipboard holds ${types}`);
    },
  },
  {
    name: 'the pixel inspector reads the pixel under the pointer',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Tools' }).click();
      const sw = rail.getByRole('switch', { name: 'Pixel inspector' });
      await sw.click();
      await t.waitFor(async () => (await sw.getAttribute('aria-checked')) === 'true', { message: 'the Pixel inspector switch on' });
      const box = await page.locator('main[aria-label="Video"]').boundingBox();
      await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.4);
      await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.45);
      const readout = page.locator('[data-pixel-readout]');
      await t.waitFor(async () => (await readout.count()) > 0 && /\d/.test(await readout.first().innerText()), { message: 'a pixel readout with values' });
    },
  },
  {
    name: 'Codec X-ray shows the frame-size strip above the seek bar',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Tools' }).click();
      const sw = rail.getByRole('switch', { name: 'Codec X-ray' });
      await t.waitFor(async () => !(await sw.isDisabled()), { message: 'Codec X-ray available' });
      await sw.click();
      const strip = page.getByLabel(/^Codec X-ray: frame sizes/);
      await t.waitFor(() => strip.isVisible(), { message: 'the X-ray strip' });
    },
  },
  {
    name: 'subtitle size and background follow the CC popover',
    clip: TRACKS,
    async run(t) {
      const { page } = t;
      await t.button('Subtitles').click();
      const size = page.locator('[data-subtitle-size]');
      await t.waitFor(() => size.isVisible(), { message: 'the subtitle size readout' });
      const before = await size.innerText();
      await page.getByRole('button', { name: 'Larger subtitles' }).click();
      await t.waitFor(async () => (await size.innerText()) !== before, { message: 'the size changing' });
      t.assert(parseInt(await size.innerText(), 10) > parseInt(before, 10), `size ${before} -> ${await size.innerText()}`);
      const bg = page.getByRole('group', { name: 'Subtitle background' });
      const radios = bg.getByRole('radio');
      const n = await radios.count();
      t.assert(n >= 2, `subtitle background has ${n} choices`);
      const other = radios.nth(n - 1);
      await other.click();
      await t.waitFor(async () => (await other.getAttribute('data-state')) === 'on', { message: 'a new subtitle background' });
    },
  },
  {
    name: 'Picture size from Settings switches to Fill and the bar chip returns to Fit',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      const fill = dialog.getByRole('group', { name: 'Picture' }).getByRole('radio', { name: 'Fill' });
      await fill.click();
      await t.waitFor(async () => (await fill.getAttribute('data-state')) === 'on', { message: 'Fill chosen' });
      await dialog.getByRole('button', { name: 'Close' }).click();
      const chip = page.locator('[data-picture-chip]');
      await t.waitFor(async () => (await chip.count()) === 1, { message: 'the picture chip in the bar' });
      await chip.click();
      await t.waitFor(async () => (await chip.count()) === 0, { message: 'the chip going away at Fit' });
    },
  },
  {
    name: 'Compare tile menu: Spotlight, sync offsets and Remove',
    clip: FOLDER_CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail listing' });
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Folder' }).click();
      await rail.getByRole('button', { name: 'Compare with n2.mp4', exact: true }).click();
      await t.waitFor(async () => (await t.button('Compare options').count()) === 1, { timeout: 10000, message: 'Compare' });
      await rail.getByRole('button', { name: 'Close folder' }).click();
      const stage = page.locator('main[aria-label="Video"]');
      const box = await stage.boundingBox();
      const tileMenu = async (x) => {
        await stage.click({ button: 'right', position: { x, y: box.height / 2 } });
        const menu = page.getByRole('menu', { name: /^Tile [A-Z] menu$/ });
        await t.waitFor(() => menu.isVisible(), { message: 'a tile menu' });
        return menu;
      };
      let menu = await tileMenu(box.width * 0.25);
      await menu.getByRole('menuitem', { name: /^Spotlight A$/ }).click();
      await t.waitFor(async () => (await page.getByRole('button', { name: 'Back to grid A' }).count()) > 0, { message: 'A in the Spotlight' });
      menu = await tileMenu(box.width * 0.25);
      await menu.getByRole('menuitemcheckbox', { name: /Edit sync offsets/ }).click();
      const later = page.getByRole('button', { name: 'B later' });
      await t.waitFor(async () => (await later.count()) > 0, { message: 'the offset controls of B' });
      await later.first().click();
      await t.waitFor(async () => !/^\s*0/.test(await page.getByLabel(/^Offset of B: /).first().innerText()), { message: 'a nonzero offset of B' });
      await page.getByRole('button', { name: 'Reset offset of B' }).first().click();
      await t.waitFor(async () => (await page.getByRole('button', { name: 'Reset offset of B' }).first().isDisabled()), { message: 'the offset reset' });
      menu = await tileMenu(box.width * 0.25);
      await menu.getByRole('menuitem', { name: /^Remove [AB]$/ }).click();
      await t.waitFor(async () => (await t.button('Compare options').count()) === 0, { timeout: 10000, message: 'one video left' });
    },
  },
  {
    name: 'Compare tile bar holds the four actions and its (i) opens Media info on that tile',
    clip: FOLDER_CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail listing' });
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Folder' }).click();
      await rail.getByRole('button', { name: 'Compare with n2.mp4', exact: true }).click();
      await t.waitFor(async () => (await t.button('Compare options').count()) === 1, { timeout: 10000, message: 'Compare' });
      await rail.getByRole('button', { name: 'Close folder' }).click();
      const tileB = page.locator('[data-tile][data-letter="B"]');
      await t.waitFor(async () => (await tileB.count()) === 1, { message: 'tile B' });
      const actions = await tileB.locator('[data-tile-actions] button').evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label')));
      t.assert(JSON.stringify(actions) === JSON.stringify(['Make B primary', 'Sound from B', 'Spotlight B', 'Remove B from compare']), `tile B bar: ${actions}`);
      await tileB.hover();
      await page.getByRole('button', { name: 'Media info for B', exact: true }).click();
      const info = page.locator('section[aria-label="Media info"]');
      await t.waitFor(() => info.isVisible(), { message: 'the Media info card' });
      const tab = info.getByRole('tab', { name: 'B', exact: true });
      await t.waitFor(async () => (await tab.getAttribute('aria-selected')) === 'true', { message: 'tab B selected in Media info' });
      await t.waitFor(async () => /n2\.mp4/.test(await info.innerText()), { message: 'n2.mp4 in Media info' });
    },
  },
  {
    name: 'Export frames A–B from Quick Actions asks the host for the range export',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const seek = page.getByRole('slider', { name: 'Seek' });
      const box = await seek.boundingBox();
      await seek.click({ position: { x: box.width * 0.2, y: box.height / 2 } });
      await page.keyboard.press('a');
      await seek.click({ position: { x: box.width * 0.4, y: box.height / 2 } });
      await page.keyboard.press('b');
      await t.waitFor(async () => (await t.button('A–B Range options').count()) === 1, { message: 'the A–B chip' });
      await page.locator('main[aria-label="Video"]').click({ position: { x: 5, y: 5 } });
      await page.keyboard.press('/');
      const search = page.getByRole('combobox', { name: 'Search player actions' }).or(page.getByRole('textbox', { name: 'Search player actions' }));
      await search.fill('Export frames');
      await page.keyboard.press('Enter');
      const m = await t.waitFor(() => t.panel.received.find((x) => x && x.type === 'exportRange'), { message: 'exportRange at the host' });
      t.assert(m.range && m.range.b > m.range.a, `exportRange range ${JSON.stringify(m.range)}`);
    },
  },
  {
    name: 'Live transcode Always streams a transcode and the Quality page sets its resolution',
    clip: CLIP,
    timeout: 40000,
    settings: { 'videoPreviewEnhanced.transcode': 'always' },
    async run(t) {
      const { page } = t;
      const chip = page.locator('[data-quality-chip]');
      await t.waitFor(async () => (await chip.count()) === 1, { timeout: 20000, message: 'the Quality chip of a Live transcode' });
      const stream = t.panel.posted.find((m) => m.type === 'nd' && m.m && m.m.type === 'streams' && m.m.info && m.m.info.transcode);
      t.assert(stream, 'the host streamed no Live transcode (no nd streams message with transcode info)');
      t.assert(/180p/.test(await chip.innerText()), `the Quality chip reads ${await chip.innerText()}`);
      await chip.click();
      const radios = page.getByRole('radiogroup', { name: 'Transcode resolution' });
      await t.waitFor(() => radios.isVisible(), { message: 'the transcode resolution choices' });
      const r = radios.getByRole('radio', { name: /^144|^180|^240|^360/ }).first();
      await r.click();
      await t.waitFor(() => t.panel.received.some((m) => m && m.type === 'transcodeResolution' && m.height > 0), { message: 'transcodeResolution at the host' });
    },
  },
  {
    name: 'Use original in Settings leaves the Live transcode for this video',
    clip: CLIP,
    timeout: 40000,
    settings: { 'videoPreviewEnhanced.transcode': 'always' },
    async run(t) {
      const { page } = t;
      await t.waitFor(async () => (await page.locator('[data-quality-chip]').count()) === 1, { timeout: 20000, message: 'a Live transcode' });
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      await dialog.getByRole('button', { name: 'Use original', exact: true }).click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'originalTile' && m.clipId), { message: 'originalTile at the host' });
    },
  },
  {
    name: 'the theater notice Dismiss closes it and tells the host no',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Fullscreen').click();
      const notice = page.getByRole('region', { name: 'Notice' }).or(page.locator('[aria-label="Notice"]'));
      await t.waitFor(async () => /Theater/.test(await notice.first().innerText().catch(() => '')), { message: 'the theater notice' });
      await notice.first().getByRole('button', { name: 'Dismiss' }).click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'fullscreenAnswer' && m.answer === 'cancel'), { message: "fullscreenAnswer 'cancel' at the host" });
      await t.waitFor(async () => (await notice.count()) === 0 || !(await notice.first().isVisible()), { message: 'the notice closing' });
    },
  },
  {
    name: 'the sidebar moves to the left and floats over the video',
    clip: CLIP,
    async run(t) {
      const rail = await openSidebar(t);
      t.assert((await rail.getAttribute('data-rail-side')) === 'right', 'the sidebar does not start on the right');
      await rail.getByRole('button', { name: 'Move sidebar to the left' }).click();
      await t.waitFor(async () => (await rail.getAttribute('data-rail-side')) === 'left', { message: 'the sidebar on the left' });
      await rail.getByRole('button', { name: 'Float sidebar over video' }).click();
      await t.waitFor(async () => (await rail.getAttribute('data-overlay')) !== null, { message: 'the sidebar floating' });
      await rail.getByRole('button', { name: 'Dock sidebar' }).click();
      await t.waitFor(async () => (await rail.getAttribute('data-overlay')) === null, { message: 'the sidebar docked again' });
      await rail.getByRole('button', { name: 'Move sidebar to the right' }).click();
      await t.waitFor(async () => (await rail.getAttribute('data-rail-side')) === 'right', { message: 'the sidebar back on the right' });
    },
  },
  {
    name: 'Extension settings in Settings opens the VS Code settings',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Settings').click();
      await page.getByRole('dialog', { name: 'Player settings' }).getByRole('button', { name: 'Extension settings…' }).click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'openSettings'), { message: 'openSettings at the host' });
      const { vscode } = t.server.ext;
      await t.waitFor(() => (vscode.executed || []).some((c) => c[0] === 'workbench.action.openSettings'), { message: 'VS Code opening its settings' });
    },
  },
  {
    name: 'Esc closes the stage right-click menu',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.locator('main[aria-label="Video"]').click({ button: 'right' });
      const menu = page.getByRole('menu', { name: 'Player context menu' });
      await t.waitFor(() => menu.isVisible(), { message: 'the context menu' });
      await page.keyboard.press('Escape');
      await t.waitFor(async () => !(await menu.isVisible()), { message: 'Esc closing the context menu' });
    },
  },
  {
    name: 'the A–B Loop card in Tools sets marks, offers the exports and clears',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Tools' }).click();
      await rail.getByRole('button', { name: /A–B Loop/ }).click();
      const seek = page.getByRole('slider', { name: 'Seek' });
      const box = await seek.boundingBox();
      await seek.click({ position: { x: box.width * 0.2, y: box.height / 2 } });
      await rail.getByRole('button', { name: /^Set A mark/ }).click();
      await seek.click({ position: { x: box.width * 0.4, y: box.height / 2 } });
      await rail.getByRole('button', { name: /^Set B mark/ }).click();
      await t.waitFor(async () => (await t.button('A–B Range options').count()) === 1, { message: 'the A–B chip' });
      for (const name of ['Export frames A–B…', 'Export A–B clip…', 'Copy ffmpeg command for A–B']) {
        await t.waitFor(async () => (await rail.getByRole('button', { name, exact: true }).count()) === 1, { message: `the "${name}" row in the A–B card` });
      }
      await rail.getByRole('button', { name: 'Export frames A–B…', exact: true }).click();
      const m = await t.waitFor(() => t.panel.received.find((x) => x && x.type === 'exportRange'), { message: 'exportRange at the host' });
      t.assert(m.range && m.range.b > m.range.a, `exportRange range ${JSON.stringify(m.range)}`);
      await rail.getByRole('button', { name: 'Clear A–B range' }).click();
      await t.waitFor(async () => (await t.button('A–B Range options').count()) === 0, { message: 'the A–B chip going away' });
    },
  },
  {
    name: 'a video without subtitle tracks still offers Load subtitle file in the CC popover',
    clip: CLIP,
    async run(t) {
      await t.button('Subtitles').click();
      await t.waitFor(async () => (await t.page.locator('[data-no-subtitles]').count()) === 1, { message: 'the no-tracks line' });
      await t.page.getByRole('button', { name: 'Load subtitle file…' }).click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'loadSubs'), { message: 'loadSubs at the host' });
    },
  },
  {
    name: 'double-clicking the single video toggles fullscreen',
    clip: CLIP,
    async run(t) {
      const stage = t.page.locator('main[aria-label="Video"]');
      const box = await stage.boundingBox();
      await stage.dblclick({ position: { x: box.width / 2, y: box.height / 2 } });
      await t.waitFor(() => hostGot(t, (m) => m.type === 'fullscreen'), { message: 'a fullscreen request at the host' });
    },
  },
  {
    name: 'Settings zooms the picture in and out and Reset returns to 100 %',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      const level = dialog.locator('[data-zoom-level]');
      t.assert((await level.innerText()).trim() === '100%', `the zoom starts at ${await level.innerText()}`);
      await dialog.getByRole('button', { name: 'Zoom in' }).click();
      await t.waitFor(async () => parseInt(await level.innerText(), 10) > 100, { message: 'a zoom above 100 %' });
      await dialog.getByRole('button', { name: 'Zoom out' }).click();
      await dialog.getByRole('button', { name: 'Zoom in' }).click();
      await dialog.getByRole('button', { name: 'Reset', exact: true }).click();
      await t.waitFor(async () => (await level.innerText()).trim() === '100%', { message: 'Reset back to 100 %' });
    },
  },
  {
    name: 'Settings switches the player bar between docked and floating',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const host = page.locator('[data-bar-host]');
      t.assert((await host.getAttribute('data-bar-mode')) === 'dock', 'the bar does not start docked');
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      await dialog.getByRole('group', { name: 'Player bar' }).getByRole('radio', { name: 'Float' }).click();
      await t.waitFor(async () => (await host.getAttribute('data-bar-mode')) === 'float', { message: 'the floating bar' });
      await dialog.getByRole('group', { name: 'Player bar' }).getByRole('radio', { name: 'Dock' }).click();
      await t.waitFor(async () => (await host.getAttribute('data-bar-mode')) === 'dock', { message: 'the docked bar again' });
    },
  },
  {
    name: 'Compare: Add videos from the Tools card starts Add mode and a picked video enters Compare',
    clip: FOLDER_CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Tools' }).click();
      await rail.getByRole('button', { name: /^Start Compare/ }).click();
      await t.waitFor(async () => (await rail.getByRole('button', { name: /^Adding to Compare/ }).count()) === 1, { message: 'Add mode on' });
      await t.waitFor(() => hostGot(t, (m) => m.type === 'capture' && m.on === true), { message: 'capture on at the host' });
      await rail.getByRole('tab', { name: 'Folder' }).click();
      await rail.getByRole('button', { name: 'Compare with n2.mp4', exact: true }).click();
      await t.waitFor(async () => (await t.button('Compare options').count()) === 1, { timeout: 10000, message: 'Compare' });
      await rail.getByRole('tab', { name: 'Tools' }).click();
      await rail.getByRole('button', { name: /^Compare/ }).first().click();
      await t.waitFor(async () => (await rail.getByRole('button', { name: /^Add videos|^Adding videos/ }).count()) === 1, { message: 'Add videos in the Compare card' });
    },
  },
  {
    name: 'Compare layout and Swap sides from the Tools card',
    clip: FOLDER_CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail listing' });
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Folder' }).click();
      await rail.getByRole('button', { name: 'Compare with n2.mp4', exact: true }).click();
      await t.waitFor(async () => (await t.button('Compare options').count()) === 1, { timeout: 10000, message: 'Compare' });
      await rail.getByRole('tab', { name: 'Tools' }).click();
      await rail.getByRole('button', { name: /^Compare/ }).first().click();
      const layout = rail.getByRole('radiogroup', { name: 'Compare layout' });
      const stage = page.locator('[data-stage]');
      await layout.getByRole('radio', { name: 'Split' }).click();
      await t.waitFor(async () => (await stage.getAttribute('data-stage')) === 'split', { message: 'Split layout' });
      const order = async () => (await page.locator('[data-tile]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tile')))).join(',');
      const before = await order();
      await rail.getByRole('button', { name: /^Swap sides/ }).click();
      await t.waitFor(async () => (await order()) !== before, { message: `Swap sides changing the order (${before})` });
      await layout.getByRole('radio', { name: 'Grid' }).click();
      await t.waitFor(async () => (await stage.getAttribute('data-stage')) === 'grid', { message: 'Grid layout' });
    },
  },
  {
    name: 'Compare tile menu: Make primary and Sound from choose the clock and the heard tile',
    clip: FOLDER_CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail listing' });
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Folder' }).click();
      await rail.getByRole('button', { name: 'Compare with n2.mp4', exact: true }).click();
      await t.waitFor(async () => (await t.button('Compare options').count()) === 1, { timeout: 10000, message: 'Compare' });
      await rail.getByRole('button', { name: 'Close folder' }).click();
      const stage = page.locator('main[aria-label="Video"]');
      const box = await stage.boundingBox();
      const tileMenu = async (x) => {
        await stage.click({ button: 'right', position: { x, y: box.height / 2 } });
        const menu = page.getByRole('menu', { name: /^Tile [A-Z] menu$/ });
        await t.waitFor(() => menu.isVisible(), { message: 'a tile menu' });
        return menu;
      };
      let menu = await tileMenu(box.width * 0.75);
      await menu.getByRole('menuitemcheckbox', { name: /Sound from B/ }).click();
      menu = await tileMenu(box.width * 0.75);
      t.assert((await menu.getByRole('menuitemcheckbox', { name: /Sound from B/ }).getAttribute('aria-checked')) === 'true', 'the sound is not on B');
      await page.keyboard.press('Escape');
      menu = await tileMenu(box.width * 0.75);
      await menu.getByRole('menuitemcheckbox', { name: /^Make B primary/ }).click();
      menu = await tileMenu(box.width * 0.25);
      await t.waitFor(async () => (await menu.getByRole('menuitemcheckbox', { name: / is primary/ }).count()) === 1, { message: 'the primary in the first tile' });
      await page.keyboard.press('Escape');
      menu = await tileMenu(box.width * 0.75);
      await t.waitFor(async () => (await menu.getByRole('menuitemcheckbox', { name: /^Make . primary/ }).count()) === 1, { message: 'the second tile no longer primary' });
    },
  },
  {
    name: 'Hovering the seek bar paints a real picture into the preview',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const seek = page.getByRole('slider', { name: 'Seek' });
      const box = await seek.boundingBox();
      await t.waitFor(async () => { const pic = await t.picture(); return pic && pic.lit > 0.3; }, { message: 'the first picture on the stage' });
      await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
      const thumb = page.locator('canvas[data-seek-thumbnail]');
      await t.waitFor(async () => (await thumb.count()) === 1, { message: 'the hover preview canvas' });
      const lit = await t.waitFor(async () => {
        const r = await thumb.evaluate((c) => {
          if (!c.hasAttribute('data-painted') || !c.width || !c.height) return null;
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let on = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 60 && d[i + 3] > 0) on++;
          return on / (d.length / 4);
        });
        return r !== null && r > 0.05 ? r : null;
      }, { message: 'non-black pixels in the hover preview' });
      t.assert(lit > 0.05, `the hover preview is black (lit ${lit})`);
    },
  },
  {
    name: 'A file that cannot open says so in the lifecycle card instead of staying on Loading',
    clip: 'test/media/cases/trunc_moov.mp4',
    timeout: 30000,
    async run(t) {
      const card = t.page.locator('[data-lifecycle="error"]');
      await t.waitFor(async () => (await card.count()) === 1, { timeout: 20000, message: 'the error card' });
      const text = await card.innerText();
      t.assert(/could not be opened|damaged|incomplete|decoder/i.test(text), `the error card says ${JSON.stringify(text)}`);
      t.assert((await t.page.locator('[data-lifecycle="loading"]').count()) === 0, 'the loading ring is still up under the error');
    },
  },
  {
    name: 'Play when opened in the settings panel is the extension setting, both ways',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.locator('main[aria-label="Video"]').click({ button: 'right' });
      await page.getByRole('menuitem', { name: /^Player settings/ }).click();
      const sw = page.getByRole('switch', { name: 'Play when opened' });
      await t.waitFor(async () => (await sw.count()) === 1, { message: 'the Play when opened switch' });
      t.assert((await sw.getAttribute('aria-checked')) === 'false', 'the switch does not follow the autoplay setting (off)');
      await sw.click();
      await t.waitFor(() => hostGot(t, (m) => m.type === 'pref' && m.key === 'autoplay' && m.value === true), { message: 'the autoplay pref at the host' });
      await t.waitFor(async () => (await sw.getAttribute('aria-checked')) === 'true', { message: 'the switch on' });
      const { vscode } = t.server.ext;
      const cfg = vscode.workspace.getConfiguration('videoPreviewEnhanced');
      await t.waitFor(() => cfg.get('autoplay') === true, { message: 'the setting saved by the host' });
    },
  },
  {
    name: 'Ctrl+G opens Go To; a frame number seeks there and Escape closes it',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.keyboard.press('Control+g');
      const input = page.locator('#goto input');
      await t.waitFor(() => input.isVisible(), { message: 'the Go To box' });
      await input.fill('31');
      await page.keyboard.press('Enter');
      await t.waitFor(async () => Math.abs((await t.clock()).now - 1) < 0.05, { message: 'a seek to frame 31 (1 s)' });
      t.assert(!(await input.isVisible()), 'the Go To box stayed open after Enter');
      await page.keyboard.press('Control+g');
      await t.waitFor(() => input.isVisible(), { message: 'the Go To box again' });
      await page.keyboard.press('Escape');
      await t.waitFor(async () => !(await input.isVisible()), { message: 'Escape closing the Go To box' });
    },
  },
  {
    name: 'Escape cancels the theater fullscreen confirmation',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Fullscreen').click();
      const enter = page.getByRole('button', { name: 'Enter fullscreen', exact: true });
      await t.waitFor(() => enter.isVisible(), { message: 'the theater confirmation notice' });
      await page.keyboard.press('Escape');
      await t.waitFor(async () => !(await enter.isVisible()), { message: 'Escape closing the confirmation' });
      await t.waitFor(() => hostGot(t, (m) => m.type === 'fullscreenAnswer' && m.answer === 'cancel'), { message: 'the cancel answer at the host' });
    },
  },
  {
    name: 'the wheel over the video follows the step badge (1f, 5f, 1 s); Shift+wheel seeks 1 s, also as the sideways deltaX Windows sends',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const box = await page.locator('main[aria-label="Video"]').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 100);
      await t.waitFor(async () => Math.abs((await t.clock()).now - 1 / 30) < 0.01, { message: 'one frame forward on the wheel' });
      await page.keyboard.down('Shift');
      await page.mouse.wheel(100, 0);
      await t.waitFor(async () => Math.abs((await t.clock()).now - (1 + 1 / 30)) < 0.01, { message: 'Shift+wheel (deltaX) 1 s forward' });
      await page.mouse.wheel(0, -100);
      await page.keyboard.up('Shift');
      await t.waitFor(async () => Math.abs((await t.clock()).now - 1 / 30) < 0.01, { message: 'Shift+wheel (deltaY) 1 s back' });
      const badge = page.locator('[data-step-badge]').first();
      await badge.click({ force: true });
      await t.waitFor(async () => (await badge.textContent()).trim() === '5f', { message: 'the badge showing 5f' });
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 100);
      await t.waitFor(async () => Math.abs((await t.clock()).now - 6 / 30) < 0.01, { message: 'five frames forward on the wheel at 5f' });
      await badge.click({ force: true });
      await t.waitFor(async () => (await badge.textContent()).trim() === '1s', { message: 'the badge showing 1s' });
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, 100);
      await t.waitFor(async () => Math.abs((await t.clock()).now - (1 + 6 / 30)) < 0.01, { message: 'one second forward on the wheel at 1s' });
    },
  },
  {
    name: 'the floating bar hides by itself while playing, also after a bar button was clicked and a key pressed',
    clip: CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      await dialog.getByRole('group', { name: 'Player bar' }).getByRole('radio', { name: 'Float' }).click();
      await page.keyboard.press('Escape');
      await t.waitFor(async () => !(await dialog.isVisible()), { message: 'the settings closing' });
      await t.button('Play').click();
      const box = await page.locator('main[aria-label="Video"]').boundingBox();
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.keyboard.press('ArrowRight');
      await t.waitFor(async () => (await t.clock()).now > 5, { message: 'playing, and → seeking ahead' });
      await t.waitFor(async () => !(await barShown(t)), { timeout: 5000, message: 'the floating bar hiding with no pointer move' });
      await page.mouse.move(box.x + 60, box.y + 60);
      await t.waitFor(() => barShown(t), { message: 'a pointer move waking the bar' });
    },
  },
  {
    name: 'the Folder tab ends with Previous, the place in the folder (1 / 3) and Next',
    clip: FOLDER_CLIP,
    async run(t) {
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail listing' });
      const rail = await openSidebar(t);
      await rail.getByRole('tab', { name: 'Folder' }).click();
      const nav = rail.locator('[data-folder-nav]');
      await t.waitFor(async () => (await nav.locator('[data-folder-position]').innerText()).trim() === '1 / 3', { message: '1 / 3 in the footer' });
      const navBox = await nav.boundingBox();
      const railBox = await rail.boundingBox();
      t.assert(railBox.y + railBox.height - (navBox.y + navBox.height) < 24, `the footer is not at the foot of the sidebar (${JSON.stringify({ navBox, railBox })})`);
      await nav.getByRole('button', { name: 'Next video in folder' }).click();
      const { vscode } = t.server.ext;
      const opened = await t.waitFor(() => (vscode.executed || []).find((c) => c[0] === 'vscode.openWith'), { message: 'vscode.openWith' });
      t.assert(path.basename(opened[1].fsPath) === 'n2.mp4', `opened ${opened[1].fsPath}`);
    },
  },
  {
    name: 'the host hears the tile size once the clip opens, and again after a resize',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      const sizes = () => t.panel.received.filter((m) => m && m.type === 'tileSize').map((m) => m.tile);
      const first = await t.waitFor(() => sizes()[0], { message: 'a tileSize message at the host' });
      t.assert(first.w > 0 && first.h > 0 && first.n === 1 && first.layout === 'single', `tileSize ${JSON.stringify(first)}`);
      const view = page.viewportSize();
      await page.setViewportSize({ width: Math.round(view.width * 0.6), height: view.height });
      try {
        await t.waitFor(() => sizes().some((s) => s.w < first.w), { message: 'a smaller tileSize after the resize' });
      } finally {
        await page.setViewportSize(view);
      }
    },
  },
  {
    name: '{ and } step to the previous and next keyframe with X-ray off',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await page.locator('main[aria-label="Video"]').click({ position: { x: 5, y: 5 } });
      await page.locator('main[aria-label="Video"]').click({ position: { x: 5, y: 5 } });
      await t.waitFor(async () => (await t.clock()).now === 0, { message: 'paused at the start' });
      t.assert(!hostGot(t, (m) => m.type === 'log' && /Codec X-ray on/.test(String(m.text))), 'X-ray is on');
      await page.keyboard.press('}');
      await t.waitFor(async () => Math.abs((await t.clock()).now - 1) < 0.01, { timeout: 10000, message: 'the keyframe at 1 s' });
      await page.keyboard.press('}');
      await t.waitFor(async () => Math.abs((await t.clock()).now - 2) < 0.01, { timeout: 10000, message: 'the keyframe at 2 s' });
      await page.keyboard.press('{');
      await t.waitFor(async () => Math.abs((await t.clock()).now - 1) < 0.01, { timeout: 10000, message: 'back to the keyframe at 1 s' });
    },
  },
  {
    name: 'the step badge cycles 1f, 5f, 1 s, 5 s, 10 s, shares the choice with the host and a new tab opens with it',
    clip: CLIP,
    async run(t) {
      const badge = (x) => x.page.locator('[data-step-badge]').first();
      await t.waitFor(async () => (await badge(t).count()) === 1, { message: 'the step badge' });
      for (const text of ['5f', '1s', '5s', '10s']) {
        await badge(t).click({ force: true });
        await t.waitFor(async () => (await badge(t).textContent()).trim() === text, { message: `the badge showing ${text}` });
      }
      await t.waitFor(() => hostGot(t, (m) => m.type === 'playbackPrefs' && m.stepSize === 10), { message: 'playbackPrefs { stepSize: 10 } at the host' });
      await t.button('Forward 10 seconds').click();
      await t.waitFor(async () => Math.abs((await t.clock()).now - 10) < 0.2, { message: 'a 10 s step forward' });
      const other = await t.openAnother(CLIP);
      await other.waitFor(async () => (await badge(other).count()) === 1 && (await badge(other).textContent()).trim() === '10s',
        { message: 'the second tab opening with the 10 s step' });
    },
  },
  {
    name: 'the layer 4 test probes read the Svelte controls: names, the open panel, no stand-ins',
    clip: CLIP,
    debug: true,
    async run(t) {
      let seq = 1000;
      const ask = async (action) => {
        const head = `${action} {"id":${++seq}`;
        t.panel.post({ type: 'debug', action, id: seq });
        const m = await t.waitFor(() => t.panel.received.find((x) => x && x.type === 'log' && String(x.msg).startsWith(head)), { message: `the ${action} probe` });
        return JSON.parse(m.msg.slice(action.length + 1));
      };
      const a = await ask('a11y');
      t.assert(a.missing.length === 0, `the a11y probe read stand-ins for ${a.missing}`);
      for (const k of ['play', 'prev', 'next', 'seek', 'time', 'cog', 'stage']) t.assert(a.controls[k] && a.controls[k]['aria-label'], `${k}: ${JSON.stringify(a.controls[k])}`);
      t.assert(a.live && a.live.role === 'status' && a.live.polite === 'polite', `live region ${JSON.stringify(a.live)}`);
      const s0 = await ask('state');
      t.assert(s0.missing.length === 0 && s0.panel === null, `state: missing ${s0.missing}, panel ${JSON.stringify(s0.panel)}`);
      await wake(t);
      await t.page.locator('[data-player-bar]').getByRole('button', { name: 'Settings', exact: true }).click();
      const s = await t.waitFor(async () => { const x = await ask('state'); return x.panel ? x : null; }, { message: 'the open panel in the state probe' });
      t.assert(s.panel.view === 'settings' && s.panel.label === 'Player settings' && s.bar.settingsPressed === 'true', `panel ${JSON.stringify(s.panel)}, bar ${JSON.stringify(s.bar)}`);
    },
  },
];
