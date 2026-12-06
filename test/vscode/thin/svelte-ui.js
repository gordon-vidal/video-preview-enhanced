'use strict';
// The Svelte 5 player over the page (VPE_UI=svelte, media/page/SvelteShell.ts): it mounts in the real webview, shows
// the decoder's picture, and its bar drives playback through the session.
const assert = require('node:assert/strict');
const { check, generated } = require('../thin-actions');

const SHOWN = '#vpe-svelte [data-player-shell]:has(main canvas)';
const BAR = '[data-player-bar]';

module.exports = [
  check('svelte-play-pause', generated('s_h264.mp4'), async (P) => {
    await P.waitFirstFrame();
    const before = await P.state();
    assert.equal(before.playing, false);
    const play = await P.ask('click', { sel: `${SHOWN} ${BAR} button[aria-label="Play"]` });
    assert.ok(play.found, "the Svelte bar has Play, and the Svelte stage shows the decoder's canvas");
    await P.waitState((s) => s.playing && s.t > before.t + 0.15, { what: 'Play in the Svelte bar plays' });
    assert.ok((await P.ask('click', { sel: `${BAR} button[aria-label="Pause"]` })).found, 'Play turned into Pause');
    await P.waitState((s) => !s.playing, { what: 'Pause in the Svelte bar pauses' });
  }, { env: { VPE_UI: 'svelte' } }),
];
