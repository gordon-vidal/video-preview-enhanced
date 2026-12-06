'use strict';
// The desktop view (media/player-ui.js mountDesktop, a PageViewMount) mounted as the page root mounts it (media/page/):
// each mount gets a fresh scope, the session and the platform. A ShellHost gives a test unmount and remount on one page.
const { ShellHost, DesktopInputAdapter, signal } = require('../../../media/dist/webview-ui');

const STILL = Object.freeze({ time: 0, frame: 0, duration: 0, frames: 0, fps: 0, playing: false, bufferedEnd: 0 });

/** Surfaces without a decoder: no canvas, a clock at rest, no pixels. */
const noSurfaces = () => ({ canvasOf: () => null, clock: signal(STILL), readPixels: async () => null });

/**
 * @param {{ mountDesktop: Function }} PUI media/player-ui.js
 * @param {any} env create()'s inputs plus `doc`, `session` and `platform` (and `surfaces`, `inputAdapter`); `plan`
 *   defaults to the session (a PageSession is its own plan)
 * @param {any} [root] default: the body
 */
function mountDesktopView(PUI, env, root) {
  const { doc, session, platform, inputAdapter, surfaces = noSurfaces(), plan = session, ...legacy } = env;
  const view = new ShellHost({
    mount(at, context) {
      const handle = PUI.mountDesktop({ ...legacy, plan, inputAdapter: context.input })({
        root: at, session: context.session, platform, surfaces, scope: context.scope,
      });
      context.scope.onDispose(() => handle.dispose());
      return { api: handle.api };
    },
  }, { timers: env.win || doc.defaultView || globalThis, session, createInput: () => inputAdapter || new DesktopInputAdapter() });
  view.mount(root || doc.body);
  return view;
}

module.exports = { mountDesktopView, noSurfaces };
