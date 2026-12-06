'use strict';
// The page session a test's composition root builds, as media/page/ does: the VS Code host adapter over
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

/**
 * A plain SessionController (an ISessionController that is no PageSession) and, apart from it, the plan a desktop view
 * still needs: the session a view context may hold, with the desktop-only operations on the legacy inputs.
 * @param {{ host: any, engine: any, win?: any }} o
 */
function createPlainSession({ host, engine, win }) {
  const adapter = new Session.VsCodeHostAdapter({ port: host, ready: 'page', capabilities: { maxVideos: Session.MAX_VIDEOS_LIMIT } });
  const audio = Session.pageAudioOf(engine);
  let listener = null;
  const media = new Session.PageMediaEngineAdapter({
    unlockAudio: () => audio.unlockAudio(), setAudioRouting: (r) => audio.setAudioRouting(r), planChanged: () => listener?.(),
  });
  const session = new Session.SessionController({ engine: media, host: adapter, scheduler: Session.pageSchedulerOf(win || globalThis) });
  const plan = {
    receive: (m) => adapter.receive(m),
    watchPlan: (l) => { listener = l; return () => { if (listener === l) listener = null; }; },
    expect: (kind) => media.expect(kind),
    take: () => media.take(),
    notices: session.notices,
  };
  return { session, plan, dispose: () => { session.dispose(); adapter.dispose(); } };
}

module.exports = { createPageSession, createPlainSession };
