'use strict';
// The Layer 4 journeys: only what Chromium cannot prove (activation, the custom editor, Electron's WebCodecs and WebGL2,
// the webview's CSP/URIs, trusted input on the visible UI). Each is a user: open a real file, act on visible controls
// by name or with real keys, see the result. No debug-probe driving verbs (test/host/journeys_cli_test.js enforces it).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../lib');

const sleep = lib.sleep;
const SVELTE_SEEK_INSET = 8;
const SVELTE_SEEK_BELOW = 14;
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);

/** The Svelte sidebar, opened as a user does: the pointer wakes the edge ribbon, which is then clicked. */
async function openSidebar(d, P, tab) {
  await d.stageClick(P, 0.97, 0.1);
  if ((await P.state()).playing) await d.tap(P, 'Pause');
  await d.tap(P, 'Open tools and folder sidebar');
  await d.tapText(P, '[role=tab]', tab);
}

/** A point on the picture to click, from the page's state captured before Compare renames it. */
async function stageSpot(d, P) {
  const [x, y, w, h] = P.stage || (await P.state()).stageRect;
  return [x + w * 0.5, y + h * 0.5];
}

/** @type {Array<{ name: string, uis: string[], settings?: object, run: (d: import('./driver').Driver) => Promise<void> }>} */
const JOURNEYS = [
  {
    name: 'open-and-play',
    uis: ['legacy', 'svelte'],
    async run(d) {
      const P = await d.open(lib.clip('s_h264.mp4'));
      const first = await P.state();
      assert.equal(first.playing, false, 'autoplay is off');
      assert.equal((await d.picture(P)).blank, false, 'the first frame is not blank');
      await d.tap(P, 'Play');
      const playing = await P.waitState((s) => s.playing && s.t > first.t + 0.15, { what: 'the clock advances after Play' });
      assert.ok(playing.shownCount > first.shownCount, 'new frames were shown');
      await d.tap(P, 'Pause');
      const paused = await P.waitState((s) => !s.playing, { what: 'Pause pauses' });
      await sleep(500);
      near((await P.state()).t, paused.t, 0.05, 'the clock stopped');
      await d.stageClick(P, 0.5, 0.2);
      await P.waitState((s) => s.playing !== paused.playing || s.t !== paused.t, { what: 'a real click on the picture toggles playback', timeout: 5000 });
      d.noPageErrors(P);
    },
  },
  {
    name: 'step-and-seek',
    uis: ['legacy', 'svelte'],
    async run(d) {
      const P = await d.open(lib.clip('s_h264.mp4'));
      const s0 = await P.state();
      assert.equal(s0.playing, false);
      await d.tap(P, 'Next frame');
      const s1 = await P.waitState((s) => s.frame === s0.frame + 1 && !s.playing, { what: 'Next frame steps one frame' });
      await d.tap(P, 'Next frame');
      await P.waitState((s) => s.frame === s0.frame + 2, { what: 'a second step' });
      await d.tap(P, 'Previous frame');
      const back = await P.waitState((s) => s.frame === s1.frame, { what: 'Previous frame steps back' });
      assert.ok(back.t < (await P.state()).t + 1e-6);
      await d.stageClick(P, 0.5, 0.2);
      if ((await P.state()).playing) await d.tap(P, 'Pause');
      const held = await P.waitState((s) => !s.playing, { what: 'paused after the focusing click' });
      await d.input.pressKey(d.vs, '.');
      await P.waitState((s) => s.frame === held.frame + 1, { what: 'the trusted "." key steps forward' });
      {
        const { seekRect, stageRect, n } = await P.state();
        // The Svelte bar sits under the stage, its track inset by the bar's 8 px padding; the classic one reports its own rect.
        const [x, y, w, h] = d.ui === 'legacy' ? seekRect : [stageRect[0] + SVELTE_SEEK_INSET, stageRect[1] + stageRect[3] + SVELTE_SEEK_BELOW, stageRect[2] - 2 * SVELTE_SEEK_INSET, 0];
        await d.input.clickWebview(d.vs, x + w * 0.75, y + h / 2);
        const sought = await P.waitState((s) => Math.abs(s.frame - n * 0.75) <= Math.max(3, n * (d.ui === 'legacy' ? 0.05 : 0.1)), { what: 'a click on the seek bar lands near 75%' });
        assert.ok(sought.frame > s1.frame + 2, 'the seek moved the picture');
        assert.equal((await d.picture(P)).blank, false);
      }
      d.noPageErrors(P);
    },
  },
  {
    name: 'speed-and-volume',
    uis: ['legacy', 'svelte'],
    async run(d) {
      const P = await d.open(lib.clip('audio_longer.mp4'));
      assert.equal((await P.state()).rate, 1);
      if (d.ui === 'svelte') {
        await d.tap(P, 'Playback speed');
        await d.tapText(P, 'button[aria-pressed]', '2×');
      } else {
        await d.tap(P, 'Speed', { prefix: true });
        await d.tap(P, 'Speed 2×');
      }
      await P.waitState((s) => s.rate === 2, { what: 'the speed control sets 2×' });
      if (d.ui === 'svelte') await d.tryTap(P, 'Volume');
      await d.tap(P, 'Mute');
      await d.tap(P, 'Unmute');
      await d.tap(P, 'Mute');
      await d.tap(P, 'Unmute');
      d.noPageErrors(P);
    },
  },
  {
    name: 'settings-panel',
    uis: ['legacy', 'svelte'],
    async run(d) {
      const P = await d.open(lib.clip('s_h264.mp4'));
      assert.notEqual((await P.state()).onEnd, 'loop');
      await d.tap(P, 'Settings');
      if (d.ui === 'svelte') await d.tapText(P, '[role=radio]', 'Loop');
      else {
        await d.tapText(P, 'button.row', 'Autoplay');
        await d.tapText(P, '[role=radio]', 'Loop');
      }
      await P.waitState((s) => s.onEnd === 'loop', { what: 'On end becomes Loop' });
      await d.tap(P, 'Settings');
      const closed = await d.tapText(P, '[role=radio]', 'Loop');
      assert.equal(closed.found, false, 'Settings closed: its controls are no longer visible');
      d.noPageErrors(P);
    },
  },
  {
    name: 'subtitles-panel',
    uis: ['legacy', 'svelte'],
    async run(d) {
      const P = await d.open(lib.clip('s_h264.mp4'));
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-journey-sub-'));
      try {
        const srt = path.join(dir, 'test.srt');
        fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:30,000\nJourney subtitle\n');
        d.vs.send({ name: P.name, pickSubtitles: [srt] });
        if (d.ui === 'svelte') {
          await d.tap(P, 'Subtitles');
          await d.tapText(P, 'button', 'Load subtitle file…');
          await lib.waitProbe(async () => {
            await d.tryTap(P, 'Subtitles');
            return d.tapText(P, '[role=radio]', 'test');
          }, (r) => r.found, 'the loaded track in the Subtitles popover', 20000);
        } else {
          d.vs.send({ command: 'videoPreviewEnhanced.loadSubtitles' });
          await P.waitState((s) => !s.bar.ccHidden, { what: 'the subtitle button appears' });
          await d.tap(P, 'Subtitles', { prefix: true });
          const panel = await P.waitState((s) => s.tracksMenu && !s.tracksMenu.hidden, { what: 'the subtitle menu opens' });
          assert.ok(panel.tracksMenu.items.length > 0, 'the menu lists tracks');
          await d.tapText(P, '[role=radio], button.row:not(.head)', 'test');
        }
        await P.waitState((s) => s.subsText.includes('Journey subtitle'), { what: 'the cue is drawn over the picture' });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      d.noPageErrors(P);
    },
  },
  {
    name: 'compare-multiview',
    uis: ['legacy', 'svelte'],
    async run(d) {
      const a = lib.clip('s_h264.mp4');
      const b = lib.clip('rotated.mp4');
      const P = await d.open(a);
      if (d.ui === 'svelte') {
        await openSidebar(d, P, 'Tools');
        P.stage = (await P.state()).stageRect;
        await d.tapText(P, 'button', 'Start Compare');
      } else await d.tap(P, 'Compare');
      await d.h.openClip(d.vs, b);
      const at = (pred, what) => lib.waitProbe(() => lib.compareState(d.vs), (s) => s && pred(s), what, 60000);
      const ready = await at((s) => s.tiles.length === 2 && s.tiles.every((t) => t.frame !== null), 'two tiles with a picture');
      // The Compare page is renamed after its tiles, so the Svelte journey uses real keys and a real click on the picture.
      if (d.ui === 'svelte') await d.input.clickWebview(d.vs, ...await stageSpot(d, P)); else d.tapCompare('Play');
      await at((s) => s.tiles.every((t, i) => t.frame > ready.tiles[i].frame), 'both tiles advance');
      if (d.ui === 'svelte') await d.input.pressSpace(d.vs); else d.tapCompare('Pause');
      const held = await at((s) => s.tiles.every((t) => t.frame !== null && !t.playing), 'paused');
      if (d.ui === 'svelte') await d.input.pressKey(d.vs, '.'); else d.tapCompare('Next frame');
      const stepped = await at((s) => s.tiles[0].frame === s.tiles[1].frame && s.tiles[0].frame > held.tiles[0].frame, 'the tiles step in lockstep');
      assert.ok(stepped.tiles.length === 2);
    },
  },
  {
    name: 'folder-rail',
    uis: ['legacy', 'svelte'],
    settings: { 'videoPreviewEnhanced.autoplay': false },
    async run(d) {
      lib.media.ensure(['neigh/n1.mp4', 'neigh/n2.mp4', 'neigh/n3.mp4']);
      const P = await d.open(lib.clip('neigh/n2.mp4'));
      if (d.ui === 'svelte') {
        await openSidebar(d, P, 'Folder');
      } else {
        const cap = await P.waitState((s) => s.rail?.cap && !s.rail.cap.hidden, { what: 'the folder capsule' });
        assert.equal(cap.rail.cap.text, '2/3');
        await d.tap(P, 'Folder rail', { prefix: true });
        const open = await P.waitState((s) => (s.rail.rows || []).length >= 4, { what: 'the rail lists the folder' });
        assert.deepEqual(open.rail.rows.map((r) => r.name), ['..', 'n1.mp4', 'n2.mp4', 'n3.mp4']);
      }
      await d.tap(P, 'Next video in folder');
      await lib.waitProbe(() => lib.hostState(d.vs), (s) => s.tabs.some((t) => t.active && t.label === 'n3.mp4'), 'the next video opens');
      const next = new lib.Player(d.vs, d.h, lib.clip('neigh/n3.mp4'));
      await next.waitFirstFrame();
      d.noPageErrors(next);
    },
  },
  {
    name: 'inspect-and-fullscreen',
    uis: ['legacy', 'svelte'],
    async run(d) {
      const P = await d.open(lib.clip('s_h264.mp4'));
      if (d.ui === 'svelte') {
        await openSidebar(d, P, 'Tools');
        await d.tapText(P, 'button', 'Media info');
        const fact = await lib.waitProbe(() => d.tapText(P, '[data-media-info] dt', 'Video'), (r) => r.found, 'Media info listing facts', 20000);
        assert.ok(fact.found);
        await d.tap(P, 'Close folder');
        await d.tap(P, 'Fullscreen');
        await lib.waitProbe(() => d.tapText(P, 'button', 'Enter fullscreen'), (r) => r.found, 'the Theater confirmation', 20000);
        await P.waitState((s) => s.fullscreen, { what: 'Theater is on' });
      } else {
        await d.tap(P, 'About this video');
        const info = await P.waitState((s) => s.infoShown && s.panel?.facts.length > 0, { what: 'Media info lists facts' });
        assert.ok(info.panel.facts.some(([k]) => /codec|video|resolution|size/i.test(k)), `facts: ${JSON.stringify(info.panel.facts)}`);
        await d.tap(P, 'About this video');
        await P.waitState((s) => !s.infoShown, { what: 'Media info closes' });
        await d.tap(P, 'Fullscreen');
        const fs1 = await P.waitState((s) => s.fullscreen || /Theater/.test(s.notice), { what: 'fullscreen, or the Theater confirmation' });
        if (!fs1.fullscreen) {
          await d.tapText(P, 'button', 'Enter fullscreen');
          await P.waitState((s) => s.fullscreen, { what: 'Theater is on' });
        }
      }
      await d.input.pressKey(d.vs, 'Escape');
      await d.tap(P, 'Fullscreen').catch(() => {});
      d.noPageErrors(P);
    },
  },
];

module.exports = { JOURNEYS };
