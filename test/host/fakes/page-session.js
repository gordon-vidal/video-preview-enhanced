'use strict';
// The page session a test's composition root builds, as media/player-unified.js does: the VS Code host adapter over
// the test's fake host port, the sound through the fake engine, the timers of the fake window.
const Session = require('../../../media/dist/session-core');

/** @param {{ host: any, engine: any, win?: any }} o */
function createPageSession({ host, engine, win }) {
  return new Session.PageSession({
    host: new Session.VsCodeHostAdapter({ port: host, ready: 'page', capabilities: { maxVideos: Session.MAX_VIDEOS_LIMIT } }),
    audio: Session.pageAudioOf(engine),
    scheduler: Session.pageSchedulerOf(win || globalThis),
  });
}

module.exports = { createPageSession };
