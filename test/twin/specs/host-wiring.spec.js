'use strict';
// The real extension host and the real page talk end to end: what src/ sends arrives, what the page sends is acted on.
const fs = require('fs');
const path = require('path');

const CLIP = 'test/media/cases/long_20s.mp4';
const FOLDER_CLIP = 'test/media/cases/neigh/n1.mp4'; // n1..n3: a folder of three
const { openVolume } = require('./boot-and-playback.spec');
const CAPABILITIES = ['thumbnails', 'inspector', 'subtitles', 'transcode'];

module.exports.tests = [
  {
    name: 'the host sends the opened clip and the page shows it',
    ui: ['svelte', 'legacy'],
    clip: CLIP,
    async run(t) {
      const first = t.panel.posted[0];
      t.assert(first && first.type === 'sessionState', `the host's first message is ${first && first.type}, not sessionState`);
      const [clip] = first.clips;
      t.assert(first.clips.length === 1 && clip.label === 'long_20s.mp4', `sessionState clips: ${JSON.stringify(first.clips)}`);
      t.near(clip.duration, 20, 0.05, 'probed duration');
      t.assert(clip.width === 320 && clip.height === 180 && clip.fps === 30 && clip.hasAudio, `probed clip: ${JSON.stringify(clip)}`);
      t.assert(t.sent().indexOf('ready') >= 0, 'the page never said ready');
      // The built-in decoder reads the file through the host (src/read-block.js), never a URL to it.
      await t.waitFor(() => t.sent().includes('readBlock'), { message: 'a readBlock from the page' });
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'block' && m.data instanceof Uint8Array && m.data.length > 0),
        { message: 'a block of the file from the host' });
      t.near((await t.clock()).dur, 20, 0.05, 'duration in the bar');
    },
  },
  {
    name: 'Mute goes to the host and the next panel opens muted',
    clip: CLIP,
    async run(t) {
      await openVolume(t);
      await t.page.getByRole('button', { name: /^(Mute|Enable sound)$/ }).click();
      await t.waitFor(() => t.panel.received.some((m) => m.type === 'playbackPrefs' && m.muted === true), { message: 'playbackPrefs { muted: true } at the host' });
      const other = await t.openAnother(CLIP);
      t.assert(other.panel.posted[0].type === 'sessionState', 'the second panel got no session');
      await openVolume(other);
      await other.waitFor(async () => (await other.page.getByRole('button', { name: 'Unmute', exact: true }).count()) === 1,
        { message: 'the second panel showing Unmute' });
    },
  },
  {
    name: 'the Settings dialog opens, sets On end and closes',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      t.assert(await dialog.isVisible(), 'the Player settings dialog did not open');
      const loop = dialog.getByRole('radio', { name: 'Loop' });
      await loop.click();
      await t.waitFor(async () => (await loop.getAttribute('aria-checked')) === 'true', { message: 'Loop checked' });
      await t.waitFor(() => {
        const prefs = t.panel.state && t.panel.state.session && t.panel.state.session['vpe.session.prefs'];
        return prefs && prefs.onEnd === 'loop';
      }, { message: "onEnd: 'loop' saved in the webview state" });
      await dialog.getByRole('button', { name: 'Close' }).click();
      await t.waitFor(async () => !(await dialog.isVisible()), { message: 'the dialog closing' });
    },
  },
  {
    name: 'On end: Loop survives a webview reload',
    clip: CLIP,
    async run(t) {
      const { page } = t;
      await t.button('Settings').click();
      const dialog = page.getByRole('dialog', { name: 'Player settings' });
      await dialog.getByRole('radio', { name: 'Loop' }).click();
      await t.waitFor(() => {
        const s = t.panel.state;
        return s && s.onEnd === 'loop';
      }, { message: "onEnd: 'loop' kept in the webview state" });
      const readies = t.sent().filter((x) => x === 'ready').length;
      await page.reload();
      await t.waitFor(() => t.sent().filter((x) => x === 'ready').length > readies, { message: 'the reloaded page saying ready' });
      await t.opened();
      await t.button('Settings').click();
      const again = page.getByRole('dialog', { name: 'Player settings' });
      await t.waitFor(async () => (await again.getByRole('radio', { name: 'Loop' }).getAttribute('aria-checked')) === 'true', { message: 'Loop still checked after the reload' });
    },
  },
  {
    name: 'the position survives a webview reload through getState and setState',
    clip: CLIP,
    async run(t) {
      const seek = t.page.getByRole('slider', { name: 'Seek' });
      const box = await seek.boundingBox();
      await seek.click({ position: { x: box.width / 2, y: box.height / 2 } });
      await t.waitFor(() => t.panel.state && Math.abs(t.panel.state.time - 10) < 1, { message: 'the position in the webview state' });
      await t.waitFor(() => t.panel.received.some((m) => m.type === 'pos' && Math.abs(m.t - 10) < 1), { message: 'the position at the host' });
      const readies = t.sent().filter((x) => x === 'ready').length;
      await t.page.reload();
      await t.waitFor(() => t.sent().filter((x) => x === 'ready').length > readies, { message: 'the reloaded page saying ready' });
      await t.opened();
      await t.waitFor(async () => Math.abs((await t.clock()).now - 10) < 1, { message: 'the reloaded page back at about 10 s' });
    },
  },
  {
    name: 'the host lists the folder for the rail',
    ui: ['svelte', 'legacy'],
    clip: FOLDER_CLIP,
    async run(t) {
      const rail = await t.waitFor(() => t.panel.posted.find((m) => m.type === 'rail' && m.op === 'pos'), { message: 'a rail position from the host' });
      t.assert(rail.index === 0 && rail.count === 3, `rail position: ${JSON.stringify(rail)}`);
    },
  },
  {
    name: 'Next video in folder asks VS Code to open the neighbour',
    ui: ['legacy'],
    clip: FOLDER_CLIP,
    async run(t) {
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'rail'), { message: 'the rail' });
      await t.button('Next video in folder').click();
      const { vscode } = t.server.ext;
      const opened = await t.waitFor(() => (vscode.executed || []).find((c) => c[0] === 'vscode.openWith'), { message: 'vscode.openWith' });
      t.assert(path.basename(opened[1].fsPath) === 'n2.mp4', `opened ${opened[1].fsPath}`);
    },
  },
  {
    name: 'engine adapter capabilities match the parity ledger',
    clip: CLIP,
    async run(t) {
      const caps = await t.page.evaluate((names) => {
        const app = window.vpeUnified;
        const engine = app && app.playerSession && app.playerSession.engine;
        const Adapter = window.VpeSession && window.VpeSession.PageMediaEngineAdapter;
        if (!engine || !Adapter) return { error: `engine ${!!engine}, PageMediaEngineAdapter ${!!Adapter}` };
        return { isAdapter: engine instanceof Adapter, missing: names.filter((n) => engine[n] === null || engine[n] === undefined) };
      }, CAPABILITIES);
      t.assert(!caps.error, `the page's media engine is not reachable: ${caps.error}`);
      t.assert(caps.isAdapter, "the page's media engine is not the PageMediaEngineAdapter");
      t.assert(!caps.missing.length, `null in PageMediaEngineAdapter: ${caps.missing.join(', ')}`);
    },
  },
  {
    name: 'the Svelte player runs alone: #vpe-svelte is mounted and no legacy controller or markup is under it',
    clip: CLIP,
    async run(t) {
      const page = await t.page.evaluate(() => ({
        root: !!document.querySelector('#vpe-svelte > *'),
        legacy: ['bar', 'stage', 'sheet', 'ctxmenu', 'overlay'].filter((id) => document.getElementById(id)),
        ctxMenu: !!(window.vpeUnified && window.vpeUnified.ui && window.vpeUnified.ui.ctxMenu),
      }));
      t.assert(page.root, '#vpe-svelte has nothing mounted in it');
      t.assert(!page.legacy.length, `legacy markup in the page: #${page.legacy.join(', #')}`);
      t.assert(!page.ctxMenu, 'the page view is the legacy controller');
    },
  },
  {
    name: "the engine adapter's transcode capability reads the host's Live transcode and sets its resolution",
    clip: CLIP,
    timeout: 40000,
    settings: { 'videoPreviewEnhanced.transcode': 'always' },
    async run(t) {
      const read = () => t.page.evaluate(() => {
        const s = window.vpeUnified && window.vpeUnified.playerSession;
        const engine = s && s.engine;
        const clipId = engine && engine.clips()[0] && engine.clips()[0].id;
        return clipId ? { clipId, status: engine.transcode.status(clipId) } : null;
      });
      const got = await t.waitFor(async () => { const r = await read(); return r && r.status ? r : null; },
        { timeout: 20000, message: 'a transcode status from PageMediaEngineAdapter.transcode' });
      t.assert(got.status.active === true && got.status.height === 180 && got.status.lossy === false, `transcode status: ${JSON.stringify(got.status)}`);
      await t.page.evaluate((id) => window.vpeUnified.playerSession.engine.transcode.setResolution(id, 144), got.clipId);
      await t.waitFor(() => t.panel.received.some((m) => m.type === 'transcodeResolution' && m.height === 144), { message: 'transcodeResolution 144 at the host' });
    },
  },
  {
    name: 'theater fullscreen enters and exits end to end: the host keeps the settings it changed and restores them',
    clip: CLIP,
    timeout: 30000,
    async run(t) {
      const { page } = t;
      const hostGot = (pred) => t.panel.received.some((m) => m && pred(m));
      await t.button('Fullscreen').click();
      const enter = page.getByRole('button', { name: 'Enter fullscreen', exact: true });
      await t.waitFor(() => enter.isVisible(), { message: 'the theater confirmation notice' });
      await enter.click();
      await t.waitFor(() => t.panel.posted.some((m) => m.type === 'fullscreen' && m.active === true), { message: 'the host entering fullscreen' });
      t.assert(t.server.settings['videoPreviewEnhanced.fullscreen.saved'], 'the host never kept its settings snapshot');
      const exit = page.getByRole('button', { name: 'Exit fullscreen', exact: true });
      await t.waitFor(() => exit.first().isVisible(), { message: 'the Exit fullscreen button' });
      await exit.first().click();
      await t.waitFor(() => hostGot((m) => m.type === 'fullscreen') && t.panel.posted.some((m) => m.type === 'fullscreen' && m.active === false),
        { message: 'the host leaving fullscreen' });
      await t.waitFor(() => !t.server.settings['videoPreviewEnhanced.fullscreen.saved'], { message: 'the snapshot cleared once restored' });
      await t.waitFor(() => t.button('Fullscreen').isVisible(), { message: 'the Fullscreen button back' });
    },
  },
];
