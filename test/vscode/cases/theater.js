'use strict';

const fs = require('node:fs');
const path = require('node:path');
const lib = require('../lib');

module.exports = {
  name: 'theater',
  async run(vs, h) {
    const { out, run } = lib.recorder();
    const settingsFile = path.join(vs.user, 'User', 'settings.json');
    const read = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    const overrides = {
      'breadcrumbs.enabled': false,
      'window.commandCenter': false,
      'workbench.layoutControl.enabled': false,
      'workbench.editor.showTabs': 'none',
      'workbench.editor.editorActionsLocation': 'hidden',
      'workbench.activityBar.location': 'hidden',
      'workbench.statusBar.visible': false,
    };
    const keys = Object.keys(overrides);
    const original = read();
    const waitFor = async (expected, saved = false) => {
      const end = Date.now() + 10000;
      do {
        try {
          const actual = read();
          if (Object.hasOwn(actual, 'videoPreviewEnhanced.fullscreen.saved') === saved
              && keys.every((key) => actual[key] === expected[key])) return true;
        } catch {}
        await h.sleep(100);
      } while (Date.now() < end);
      return false;
    };

    const file = path.join(h.MEDIA, 'h264_8_1080p.mp4');
    const enter = async (player) => {
      player.key('f');
      const state = await player.waitState((s) => s.fullscreen || s.notice.includes('Theater hides'), {
        what: 'fullscreen or confirmation after F',
      });
      if (!state.fullscreen) {
        player.act({ action: 'click', sel: '#notice:not([hidden]) #noticeAction' });
        await player.waitState((s) => s.fullscreen, { what: 'entering Theater' });
      }
      return !state.fullscreen;
    };
    await run('restores-on-close', async (ok) => {
      const player = await lib.open(vs, h, file);
      ok(await enter(player), 'F shows the fullscreen confirmation');
      ok(await waitFor(overrides, true), 'Theater writes all seven user settings and saves the originals');
      vs.send({ command: 'workbench.action.closeActiveEditor' });
      ok(await waitFor(original), 'Closing the player restores all seven user settings and clears the saved setting');
    });
    await run('compare-switch', async (ok) => {
      const player = await lib.open(vs, h, file);
      await enter(player);

      const second = path.join(h.MEDIA, 'cases', 'rotated.mp4');
      const compare = new lib.Player(vs, h, file);
      compare.name = 'Compare';
      compare.act = (action) => vs.send({ compare: true, ...action });
      compare.state = async () => {
        const id = ++compare.seq;
        const from = vs.mark();
        compare.act({ action: 'ui', id });
        const line = await vs.waitLog(new RegExp(`webview: compare ui \\{"id":${id},`), { from, timeout: 10000 });
        return JSON.parse(line.slice(line.indexOf('{"id":')));
      };
      const from = vs.mark();
      vs.send({ compareFiles: [file, second] });
      await vs.waitLog(/viewer opened \(2 videos\)/, { from, timeout: 30000, what: 'standalone Compare' });
      await compare.waitState((s) => s.fullscreen, { what: 'Theater transfers from the video tab to Compare' });
      ok(await waitFor(overrides, true), 'the switch to Compare keeps user settings overridden');

      compare.key('f');
      await compare.waitState((s) => !s.fullscreen, { what: 'F exits Theater in Compare' });
      ok(await waitFor(original), 'F in Compare restores user settings and clears the saved setting');
      await enter(compare);
      ok(await waitFor(overrides, true), 'F in Compare enters Theater');
      compare.key('Escape');
      await compare.waitState((s) => !s.fullscreen, { what: 'Esc exits Theater in Compare' });
      ok(await waitFor(original), 'Esc in Compare restores user settings and clears the saved setting');
    });
    return out;
  },
};
