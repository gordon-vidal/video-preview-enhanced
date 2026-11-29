'use strict';

const fs = require('node:fs');
const path = require('node:path');
const lib = require('../lib');

module.exports = {
  name: 'theater',
  async run(vs, h) {
    const { out, run } = lib.recorder();
    await run('restores-on-close', async (ok) => {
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
      const waitFor = async (expected) => {
        const end = Date.now() + 10000;
        do {
          const actual = read();
          if (keys.every((key) => actual[key] === expected[key])) return true;
          await h.sleep(100);
        } while (Date.now() < end);
        return false;
      };

      const player = await lib.open(vs, h, path.join(h.MEDIA, 'h264_8_1080p.mp4'));
      player.key('f');
      let confirmed = false;
      const end = Date.now() + 8000;
      do {
        const result = await player.ask('click', { sel: '#notice:not([hidden]) #noticeAction', text: 'Enter fullscreen' });
        confirmed = result.found;
        if (!confirmed) await h.sleep(100);
      } while (!confirmed && Date.now() < end);
      ok(confirmed, 'F shows the fullscreen confirmation');
      ok(await waitFor(overrides), 'Theater writes all seven user settings');
      vs.send({ command: 'workbench.action.closeActiveEditor' });
      ok(await waitFor(original), 'Closing the player restores all seven user settings');
    });
    return out;
  },
};
